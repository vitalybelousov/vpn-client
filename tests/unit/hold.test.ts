import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { usesWebKit } from '../../src/main/mac/apps.ts'
import { Hold, parseBarrier } from '../../src/main/mac/hold.ts'
import { releaseScript, tunScript } from '../../src/main/mac/tun.ts'
import { Store } from '../../src/main/store.ts'
import { barrierRoutes, buildHoldConfig, buildTunConfig, buildTunnelConfig, DIRECT_ID, NO_PROCESSES } from '../../src/main/vpn/config.ts'
import { compileSites } from '../../src/main/vpn/split.ts'
import { guarded, nameList } from '../../src/shared/split.ts'
import { coreBinary } from '../lab/lab.ts'

const ids = { rest: 'b831381d-6324-4d53-ad4f-8cda48b30811', vpn: 'b831381d-6324-4d53-ad4f-8cda48b30812', direct: 'b831381d-6324-4d53-ad4f-8cda48b30813', guard: 'b831381d-6324-4d53-ad4f-8cda48b30814' }
const apps = { ...NO_PROCESSES, guard: ['/Applications/Claude.app/'], shared: ['com.apple.WebKit.Networking'] }

const span = (cidr: string): [bigint, bigint] => {
  const [ip, bits] = cidr.split('/') as [string, string]
  const v6 = ip.includes(':')
  const start = v6 ? BigInt(`0x${ip.split(':')[0]!.padStart(4, '0')}`) << 112n : ip.split('.').reduce((n, x) => n * 256n + BigInt(x), 0n)
  return [start, start + (1n << BigInt((v6 ? 128 : 32) - Number(bits)))]
}
const covered = (list: string[]) => list.map(span).sort((a, b) => (a[0] < b[0] ? -1 : 1)).reduce<[bigint, bigint][]>((out, s) => {
  const last = out.at(-1)
  if (last && last[1] === s[0]) last[1] = s[1]
  else out.push([...s])
  return out
}, [])

test('запасные маршруты закрывают те же адреса, что и туннель, но всегда уступают ему', () => {
  const routes = (buildTunConfig('utun300', { port: 1, ids }, true, apps) as any).inbounds[0].settings.autoSystemRoutingTable as string[]
  for (const v6 of [false, true]) {
    const tun = routes.filter((r) => r.includes(':') === v6)
    const spare = barrierRoutes(v6)
    // Без дыр и наложений, кроме самого начала: адрес 0.0.0.0 нужен macOS, чтобы найти обычную сетевую карту.
    expect(covered(tun)).toEqual(covered(spare))
    expect(covered(spare)).toEqual([[1n << (v6 ? 120n : 24n), 1n << (v6 ? 128n : 32n)]])
    for (const t of tun) {
      const [a, b] = span(t)
      const under = spare.find((s) => span(s)[0] <= a && b <= span(s)[1])!
      expect(Number(t.split('/')[1]), t).toBeGreaterThan(Number(under.split('/')[1]))
    }
  }
})

test('после сбоя закрыты защищённые программы и те, кого не удалось узнать, остальные идут напрямую', () => {
  const cfg = buildHoldConfig('utun300', false, apps) as any
  expect(cfg.outbounds.map((o: any) => [o.tag, o.protocol])).toEqual([['block', 'blackhole'], ['direct', 'freedom']])
  expect(cfg.routing.rules.map((r: any) => [r.process, r.outboundTag])).toEqual([[['/Applications/Claude.app/', 'com.apple.WebKit.Networking'], 'block'], [['/'], 'direct']])
  // Без VPN этой части не нужны ни вход во второе ядро, ни его ключи.
  expect(JSON.stringify(cfg)).not.toContain(ids.guard)
  const input = JSON.stringify(cfg)
  expect(execFileSync(coreBinary(), ['run', '-test', '-config', 'stdin:', '-format', 'json'], { input }).toString()).toMatch(/Configuration OK/)
})

test('пока VPN работает, защищённая и неузнанная программа идут через него, даже если сайт выбран «без VPN»', () => {
  const tun = buildTunConfig('utun300', { port: 1, ids }, false, apps) as any
  expect(tun.outbounds[0].tag).toBe('guard')
  expect(tun.routing.rules.map((r: any) => r.outboundTag)).toEqual(['guard', 'vpn', 'rest'])
  const entries = ['a', DIRECT_ID].map((id, i) => ({ id, outbound: { protocol: 'freedom', settings: {} }, tag: i + 1, access: { id, host: '127.0.0.1' as const, port: 30000 + i, user: 'u', pass: 'p' } }))
  const cfg = buildTunnelConfig(entries, { activeId: 'a', ports: { link: { port: 31000, ids } }, iface: null, hosts: {}, upstreamDns: [], localDns: [], sites: compileSites([{ address: 'site.example', route: 'direct' }], true), rest: 'direct' }) as any
  const at = (f: (r: any) => boolean) => cfg.routing.rules.findIndex(f)
  expect(at((r) => r.user?.[0] === 'guard' && r.outboundTag === 'out-1')).toBeGreaterThan(0)
  expect(at((r) => r.user?.[0] === 'guard' && r.outboundTag === 'out-1')).toBeLessThan(at((r) => !!r.domain))
})

test('скрипты понимают dash и bash; без защищённых программ маршруты в никуда не ставятся', () => {
  const o = { core: '/c', sha256: 'a'.repeat(64), config: '{}', name: 'utun300', stopFile: '/tmp/стоп', appPid: 42, dnsApply: ':', dnsRestore: ':' }
  const hold = { config: '{}', file: "/tmp/у 'дома'.hold" }
  const calls = (t: string) => t.split('\n').filter((l) => l.trim() === 'barrier_up').length
  for (const [x, ups] of [[{}, 0], [{ hold }, 2], [{ hold, takeover: true }, 3], [{ takeover: true }, 1]] as const) {
    const text = tunScript({ ...o, ...x })
    for (const sh of ['dash', 'bash']) execFileSync(sh, ['-n'], { input: text })
    expect(calls(text)).toBe(ups)
  }
  for (const sh of ['dash', 'bash']) execFileSync(sh, ['-n'], { input: releaseScript() })
})

test('запасные маршруты узнаются в ответе netstat', () => {
  const head = 'Routing tables\n\nInternet:\nDestination        Gateway            Flags               Netif Expire\ndefault            192.168.1.1        UGScg                 en0       \n'
  expect(parseBarrier(`${head}64.0/2             127.0.0.1          UGSB                  lo0       \n128.0/1            127.0.0.1          UGSB                  lo0       \n`)).toBe(true)
  expect(parseBarrier(head)).toBe(false)
  // Так направляет трафик чужой VPN.
  expect(parseBarrier(`${head}128.0/1            10.8.0.1           UGSc                utun4       \n`)).toBe(false)
})

test('запись о защите переживает мусор в файле', () => {
  const hold = new Hold(mkdtempSync(path.join(os.tmpdir(), 'hold ')))
  expect(hold.read()).toEqual({ tunnels: [], apps: [] })
  hold.write({ tunnels: ['utun300', '../x'], apps: ['Claude'] })
  expect(hold.read()).toEqual({ tunnels: ['utun300'], apps: ['Claude'] })
  writeFileSync(path.join(hold.dir, 'state.json'), '{')
  expect(hold.read()).toEqual({ tunnels: [], apps: [] })
})

test('программа, которая показывает сайты средствами macOS, узнаётся по списку библиотек', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'webkit '))
  const make = (name: string, file: string, body: Buffer) => {
    const p = path.join(dir, `${name}.app`, 'Contents', file)
    mkdirSync(path.dirname(p), { recursive: true })
    writeFileSync(p, body)
    return path.join(dir, `${name}.app`)
  }
  const link = Buffer.from('....../System/Library/Frameworks/WebKit.framework/Versions/A/WebKit')
  const fat = Buffer.alloc(300_000)
  fat.writeUInt32BE(0xcafebabe, 0); fat.writeUInt32BE(2, 4); fat.writeUInt32BE(16384, 16); fat.writeUInt32BE(200_000, 36)
  link.copy(fat, 200_100)
  expect(await usesWebKit(make('Обычная', 'MacOS/a', link))).toBe(true)
  expect(await usesWebKit(make('Двойная', 'MacOS/a', fat))).toBe(true)
  expect(await usesWebKit(make('Внутри', 'Frameworks/X.framework/X', link))).toBe(true)
  expect(await usesWebKit(make('Electron', 'Frameworks/Electron Framework.framework/Electron Framework', link))).toBe(false)
  expect(await usesWebKit(path.join(dir, 'нет.app'))).toBe(false)
})

test('отметка «Только через VPN» сохраняется и бывает только у программ, которые идут через VPN', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'guard-'))
  const store = new Store(dir, { available: () => true, encrypt: (t) => Buffer.from(t), decrypt: String })
  const app = (name: string, route: string, guard?: unknown) => ({ path: `/A/${name}.app`, name, route, guard })
  writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ mode: 'tun', split: { rest: 'vpn', sites: [], apps: [app('A', 'vpn', true), app('B', 'direct', true), app('C', 'vpn', 'да')] } }))
  const { split } = store.loadPrefs()
  expect(split.apps.map((a) => a.guard)).toEqual([true, undefined, undefined])
  expect(guarded(split).map((a) => a.name)).toEqual(['A'])
  expect([['A'], ['A', 'B'], ['A', 'B', 'C'], ['A', 'B', 'C', 'D']].map(nameList)).toEqual(['A', 'A и B', 'A, B и C', 'A, B и ещё 2'])
})
