import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import type { CoreEntry } from '../../src/main/core/coreProcess.ts'
import { parseLink } from '../../src/main/import/links.ts'
import { parseBypass, parseDns, parseInterface, parseProxy, parseServices } from '../../src/main/mac/network.ts'
import { q } from '../../src/main/mac/shell.ts'
import { tunScript } from '../../src/main/mac/tun.ts'
import { Store, type Secrets } from '../../src/main/store.ts'
import { bindOutbound, buildTunConfig, buildTunnelConfig, DIRECT_ID, directOutbound, hostNames, STATS_ID, statsOutbound, UPSTREAM_DNS } from '../../src/main/vpn/config.ts'
import { compileSites } from '../../src/main/vpn/split.ts'
import { coreBinary, Lab, type Kind } from '../lab/lab.ts'

const ids = { rest: 'b831381d-6324-4d53-ad4f-8cda48b30811', vpn: 'b831381d-6324-4d53-ad4f-8cda48b30812', direct: 'b831381d-6324-4d53-ad4f-8cda48b30813', guard: 'b831381d-6324-4d53-ad4f-8cda48b30814' }

test('ответы networksetup и route разбираются так, как их пишет macOS', () => {
  expect(parseServices('An asterisk (*) denotes that a network service is disabled.\nWi-Fi\n*Thunderbolt Bridge\niPhone USB\n')).toEqual(['Wi-Fi', 'iPhone USB'])
  expect(parseProxy('Enabled: No\nServer: \nPort: 0\nAuthenticated Proxy Enabled: 0\n')).toEqual({ enabled: false, server: '', port: 0 })
  expect(parseProxy('Enabled: Yes\nServer: 127.0.0.1\nPort: 10809\nAuthenticated Proxy Enabled: 0')).toEqual({ enabled: true, server: '127.0.0.1', port: 10809 })
  expect(parseDns("There aren't any DNS Servers set on Wi-Fi.\n")).toEqual([])
  expect(parseDns('192.168.1.1\nfe80::1%en0\n')).toEqual(['192.168.1.1', 'fe80::1%en0'])
  expect(parseBypass("There aren't any bypass domains set on Wi-Fi.")).toEqual([])
  expect(parseBypass('*.local\n169.254/16\n')).toEqual(['*.local', '169.254/16'])
  expect(parseInterface('   route to: default\ndestination: default\n       mask: default\n    gateway: 192.168.1.1\n  interface: en0\n      flags: <UP>')).toBe('en0')
  expect(parseInterface('route: writing to routing socket: not in table')).toBeNull()
})

test('кавычки в названии сети не превращаются в команду', () => {
  const nasty = `Сеть 'x'; touch /tmp/взлом $(id) \`id\` "y" \\`
  expect(execFileSync('/bin/sh', ['-c', `printf %s ${q(nasty)}`]).toString()).toBe(nasty)
})

test('скрипт с правами администратора понимают dash и bash, адреса серверов и ключи VPN в него не попадают', () => {
  const config = JSON.stringify(buildTunConfig('utun300', { port: 1234, ids }, true))
  const text = tunScript({ core: "/Applications/Мой 'Tonnel'.app/core", sha256: 'a'.repeat(64), config, name: 'utun300', stopFile: '/tmp/стоп', appPid: 42, dnsApply: ':', dnsRestore: ':' })
  for (const sh of ['dash', 'bash']) execFileSync(sh, ['-n'], { input: text })
  expect(config).toContain('::/0')
  // Фоновая часть обязана закрыть вывод через exec, иначе окно запуска macOS ждёт её вечно.
  expect(text).toMatch(/\( exec <\/dev\/null >\/dev\/null 2>&1; watch_app \) &/)
})

test('ядро принимает конфигурацию подключения для каждого протокола в обоих режимах', async () => {
  const kinds: Kind[] = ['ss', 'vless-tcp', 'vless-reality-vision', 'vless-reality-xhttp', 'vless-reality-grpc', 'vless-ws-tls', 'vless-httpupgrade-tls', 'vless-xhttp-tls', 'vmess-ws-tls', 'trojan-tls', 'hysteria2', 'hysteria2-obfs']
  const lab = await Lab.create(kinds.map((k) => ({ id: k, kind: k })))
  try {
    for (const iface of [null, 'lo']) {
      const list = [...kinds.map((k) => ({ id: k as string, outbound: bindOutbound(parseLink(lab.link(k)).outbound, iface) })), { id: DIRECT_ID, outbound: directOutbound(iface) }, { id: STATS_ID, outbound: statsOutbound() }]
      const entries = list.map((e, i): CoreEntry => ({ ...e, tag: i + 1, access: { id: e.id, host: '127.0.0.1', port: 30000 + i, user: 'u', pass: 'p' } }))
      const ports = iface ? { link: { port: 31000, ids } } : { http: 31000 }
      const cfg = buildTunnelConfig(entries, { activeId: 'trojan-tls', ports, iface, hosts: { 'a.example': ['192.0.2.1'] }, upstreamDns: UPSTREAM_DNS, localDns: ['192.168.1.1'], sites: compileSites([{ address: 'пример.test', route: 'vpn' }, { address: '198.51.100.0/24', route: 'direct' }, { address: '2001:db8::/32', route: 'vpn' }], true), rest: 'vpn' }) as any
      expect(execFileSync(coreBinary(), ['run', '-test', '-config', 'stdin:', '-format', 'json'], { input: JSON.stringify(cfg) }).toString()).toMatch(/Configuration OK/)
      // Прямой выход доступен только служебной проверке, домашней сети и выбранным сайтам. Остальное закрывает заглушка.
      expect(cfg.outbounds[0].protocol).toBe('blackhole')
      expect(cfg.routing.rules.at(-1)).toMatchObject({ outboundTag: 'out-10', network: 'tcp,udp' })
      for (const i of cfg.inbounds) expect(i.listen).toBe('127.0.0.1')
      expect(JSON.stringify(cfg)).not.toMatch(/"api"|HandlerService/)
      // Счётчики доступны только через вход с паролем, отдельного порта у них нет.
      expect(cfg.metrics).toEqual({ tag: 'out-14' })
      expect(cfg.outbounds.some((o: any) => o.tag === 'out-14')).toBe(false)
      expect(cfg.inbounds.filter((i: any) => !i.settings.accounts).map((i: any) => i.tag)).toEqual(['main'])
    }
  } finally {
    await lab.close()
  }
})

test('имена серверов собираются вместе с отдельным адресом загрузки XHTTP', () => {
  expect(hostNames({ protocol: 'vless', settings: { address: 'nl.example' }, streamSettings: { xhttpSettings: { extra: { downloadSettings: { address: 'cdn.example' } } } } })).toEqual(['nl.example', 'cdn.example'])
  expect(hostNames({ protocol: 'vless', settings: { address: '192.0.2.7' } })).toEqual([])
  expect(hostNames({ protocol: 'vless', settings: { address: '2001:db8::1' } })).toEqual([])
})

test('хранилище: без шифрования ключи не пишутся, повреждённый файл не роняет приложение', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'store-'))
  const s: Secrets = { url: 'https://секрет.example/x', name: 'n', kind: 'url', body: 'vless://ключ', updatedAt: 1, quality: {}, last: null }
  const xor = { available: () => true, encrypt: (t: string) => Buffer.from(Buffer.from(t).map((b) => b ^ 7)), decrypt: (d: Buffer) => Buffer.from(d.map((b) => b ^ 7)).toString() }
  const plain = new Store(dir, { ...xor, available: () => false })
  expect(plain.save(s)).toBe(false)
  expect(readdirSync(dir)).toEqual([])
  const store = new Store(dir, xor)
  expect(store.save(s)).toBe(true)
  expect(store.load()).toEqual(s)
  expect(readFileSync(path.join(dir, 'subscription.bin')).toString()).not.toContain('ключ')
  writeFileSync(path.join(dir, 'subscription.bin'), 'мусор')
  expect(store.load()).toBeNull()
  expect(store.locked).toBe(true)
  writeFileSync(path.join(dir, 'settings.json'), '{"mode":"xxx"')
  expect(store.loadPrefs()).toEqual({ mode: 'proxy', autoSwitch: true, russianDirect: false, split: { rest: 'vpn', apps: [], sites: [] } })
})
