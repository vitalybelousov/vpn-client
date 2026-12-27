import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { domainToASCII } from 'node:url'
import { expect, test } from 'vitest'
import { listApps, processesOf, resolveApp } from '../../src/main/mac/apps.ts'
import { asciiJson } from '../../src/main/mac/tun.ts'
import { Store } from '../../src/main/store.ts'
import { buildTunConfig, buildTunnelConfig, DIRECT_ID, NO_PROCESSES } from '../../src/main/vpn/config.ts'
import { compileSites, groupSites, parseAddress } from '../../src/main/vpn/split.ts'
import { nothingChosen, splitSummary, type Split } from '../../src/shared/split.ts'
import { coreBinary } from '../lab/lab.ts'

const ids = { rest: 'b831381d-6324-4d53-ad4f-8cda48b30811', vpn: 'b831381d-6324-4d53-ad4f-8cda48b30812', direct: 'b831381d-6324-4d53-ad4f-8cda48b30813', guard: 'b831381d-6324-4d53-ad4f-8cda48b30814' }

test('адрес понимается в том виде, в каком его вставляют', () => {
  for (const [raw, want] of [
    ['site.example', 'site.example'], ['https://www.Site.example/путь?a=1#b', 'site.example'], ['*.site.example', 'site.example'], ['.site.example', 'site.example'], ['site.example:8443', 'site.example'], ['site.example.', 'site.example'],
    ['пример.рф', 'пример.рф'], ['https://xn--e1afmkfd.xn--p1ai/', 'пример.рф'], ['.ru', '.ru'], ['www.ru', 'www.ru'],
    ['198.51.100.7', '198.51.100.7'], ['198.51.100.0/24', '198.51.100.0/24'], ['198.51.100.7/32', '198.51.100.7'], ['https://198.51.100.7:8443/x', '198.51.100.7'], ['2001:DB8::1', '2001:db8::1'],
  ] as const) expect(parseAddress(raw), raw).toBe(want)
  for (const raw of ['site', 'localhost', 'my.local', 'два слова', 'a..b', '1.2.3.4/40', '-x.example', '"};', 'site.example,']) expect(() => parseAddress(raw), raw).toThrow(/не похоже/)
  for (const raw of ['192.168.1.5', '10.0.0.0/8', '127.0.0.1', 'http://192.168.0.1/']) expect(() => parseAddress(raw), raw).toThrow(/Домашняя сеть/)
  expect(() => parseAddress('0.0.0.0/0')).toThrow(/большая подсеть/)
})

test('точный адрес важнее общего, свои адреса важнее списка российских', () => {
  const list = compileSites([{ address: 'site.example', route: 'direct' }, { address: 'mail.site.example', route: 'vpn' }, { address: '198.51.100.0/24', route: 'vpn' }, { address: '198.51.100.7', route: 'direct' }, { address: 'нужный.рф', route: 'vpn' }], true)
  expect(groupSites(list).map((g) => [g.route, g.match.length > 5 ? 'российские' : g.match.join()])).toEqual([
    ['vpn', 'domain:mail.site.example'], ['direct', 'domain:site.example'], ['vpn', `domain:${domainToASCII('нужный.рф')}`], ['direct', '198.51.100.7'], ['vpn', '198.51.100.0/24'], ['direct', 'российские'],
  ])
})

const build = (o: { tun: boolean; rest?: 'vpn' | 'direct'; sites?: Parameters<typeof compileSites>[0] }) => {
  const entries = [{ id: 'a', outbound: { protocol: 'freedom', settings: {} } }, { id: DIRECT_ID, outbound: { protocol: 'freedom', settings: {} } }].map((e, i) => ({ ...e, tag: i + 1, access: { id: e.id, host: '127.0.0.1' as const, port: 30000 + i, user: 'u', pass: 'p' } }))
  return buildTunnelConfig(entries, { activeId: 'a', ports: o.tun ? { link: { port: 31000, ids } } : { http: 31000 }, iface: null, hosts: {}, upstreamDns: ['tcp://198.51.100.53'], localDns: ['192.168.1.1'], sites: compileSites(o.sites ?? [], false), rest: o.rest ?? 'vpn' }) as any
}

test('адрес важнее программы, программа важнее общего правила', () => {
  const cfg = build({ tun: true, rest: 'direct', sites: [{ address: 'site.example', route: 'vpn' }] })
  const shared = cfg.routing.rules.filter((r: any) => r.inboundTag[0] === 'main' && r.network === 'tcp,udp' && r.user?.[0] !== 'guard').map((r: any) => [r.domain?.[0] ?? r.user?.[0] ?? 'остальное', r.outboundTag])
  expect(shared).toEqual([['domain:site.example', 'out-1'], ['vpn', 'out-1'], ['direct', 'out-2'], ['остальное', 'out-2']])
  // То, что идёт через VPN, по-прежнему не выпускает QUIC и IPv6 мимо него.
  expect(cfg.routing.rules.filter((r: any) => r.outboundTag === 'block' && r.user?.[0] !== 'guard').map((r: any) => r.domain?.[0] ?? r.user?.[0])).toEqual(['domain:site.example', 'domain:site.example', 'vpn', 'vpn'])
  expect(cfg.dns.servers).toEqual([{ address: 'tcp://198.51.100.53', domains: ['domain:site.example'], skipFallback: true, tag: 'dns-remote' }, { address: 'tcp://198.51.100.53', tag: 'dns-remote' }])
  expect(JSON.stringify(build({ tun: false }).routing)).not.toMatch(/"user"/)
})

test('часть с правами администратора: программы узнаются по папке, прямого выхода у неё нет, ядро её принимает', () => {
  const apps = { vpn: processesOf({ path: '/Applications/Safari.app' }), direct: processesOf({ path: '/Applications/Мой «Клиент»\\ \'x\'.app' }) }
  const cfg = buildTunConfig('utun300', { port: 1234, ids }, false, { ...NO_PROCESSES, ...apps }) as any
  expect(cfg.outbounds.map((o: any) => [o.tag, o.protocol])).toEqual([['rest', 'vless'], ['vpn', 'vless'], ['direct', 'vless'], ['guard', 'vless']])
  expect(cfg.routing.rules.map((r: any) => r.outboundTag)).toEqual(['vpn', 'direct'])
  expect(cfg.routing.rules[0].process).toContain('com.apple.WebKit.Networking')
  const text = asciiJson(cfg)
  expect(text).toMatch(/^[\x20-\x7e]*$/)
  expect(JSON.parse(text)).toEqual(cfg)
  expect(execFileSync(coreBinary(), ['run', '-test', '-config', 'stdin:', '-format', 'json'], { input: JSON.stringify({ ...cfg, inbounds: [] }) }).toString()).toMatch(/Configuration OK/)
  expect((buildTunConfig('utun300', { port: 1234, ids }, false) as any).routing).toBeUndefined()
  expect(processesOf({ path: '/Applications/Steam.app' }, '/Users/я')).toEqual(['/Applications/Steam.app/', '/Users/я/Library/Application Support/Steam/'])
})

test('список программ: вложенные папки, ссылки раскрываются, чужие файлы и сам «Тоннель» не попадают', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'программы '))
  for (const p of ['Заметки.app/Contents', 'Набор/Внутри.app/Helper.app', 'Набор/глубже/Нет.app', '.Скрытая.app', 'Tonnel.app', 'просто папка']) mkdirSync(path.join(dir, p), { recursive: true })
  writeFileSync(path.join(dir, 'файл.app'), '')
  symlinkSync(path.join(dir, 'Заметки.app'), path.join(dir, 'Ссылка.app'))
  expect((await listApps([dir, path.join(dir, 'нет такой')], path.join(dir, 'Tonnel.app'))).map((a) => a.name)).toEqual(['Внутри', 'Заметки'])
  expect(await resolveApp(path.join(dir, 'Ссылка.app'))).toBe(path.join(dir, 'Заметки.app'))
  expect(await resolveApp(path.join(dir, 'файл.app'))).toBeNull()
})

test('негодные правила в файле настроек пропускаются, годные остаются', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'split-'))
  const store = new Store(dir, { available: () => true, encrypt: (t) => Buffer.from(t), decrypt: String })
  writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ mode: 'tun', split: { rest: 'direct', sites: [{ address: 'site.example', route: 'vpn' }, { address: 'x y', route: 'vpn' }, { address: 'b.example', route: '?' }, null], apps: [{ path: '/Applications/A.app', name: 'A', route: 'direct' }, { path: '../x', name: 'B', route: 'vpn' }] } }))
  const p = store.loadPrefs()
  expect(p.split).toEqual({ rest: 'direct', sites: [{ address: 'site.example', route: 'vpn' }], apps: [{ path: '/Applications/A.app', name: 'A', route: 'direct' }] })
  store.savePrefs(p)
  expect(store.loadPrefs()).toEqual(p)
})

test('строка на главном экране не обещает лишнего', () => {
  const app = (route: 'vpn' | 'direct') => ({ path: '/A.app', name: 'A', route })
  const s = (x: Partial<Split>): Split => ({ rest: 'vpn', apps: [], sites: [], ...x })
  expect(splitSummary(s({}), false, 'tun')).toBe('весь трафик')
  expect(splitSummary(s({}), true, 'proxy')).toBe('браузеры и программы, кроме российских сайтов')
  expect(splitSummary(s({ apps: [app('direct')] }), false, 'tun')).toBe('всё, кроме выбранного')
  expect(splitSummary(s({ apps: [app('direct')] }), false, 'proxy')).toBe('браузеры и программы')
  expect(splitSummary(s({ rest: 'direct', apps: [app('vpn')] }), false, 'tun')).toBe('только выбранное')
  // Программы в этом режиме не различаются, значит, через VPN не пойдёт ничего.
  expect(nothingChosen(s({ rest: 'direct', apps: [app('vpn')] }), 'proxy')).toBe(true)
})
