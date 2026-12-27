import { randomUUID } from 'node:crypto'
import { describe, expect, test } from 'vitest'
import { findRejectedRoutes } from '../../src/main/core/coreProcess.ts'
import { parseLink } from '../../src/main/import/links.ts'
import { ImportError, parseSource, unwrapHappLink } from '../../src/main/import/parse.ts'
import { coreBinary } from '../lab/lab.ts'

const ID = 'b831381d-6324-4d53-ad4f-8cda48b30811'
const PBK = '6b3MATWXnjGLOrM5hkEoYqrsEnaT7lkXG66Rd2xU20w'
const reality = `vless://${ID}@de1.example.net:443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.example.com&fp=firefox&pbk=${PBK}&sid=6ba85179e30d4fc2&spx=%2Fa%3Fb&type=tcp#${encodeURIComponent('🇩🇪 Франкфурт #1')}`
const b64 = (s: string) => Buffer.from(s).toString('base64')

describe('ссылки', () => {
  test('VLESS Reality Vision сохраняет все параметры и имя', () => {
    const n = parseLink(reality)
    expect(n.name).toBe('🇩🇪 Франкфурт #1')
    expect(n.link).toBe(reality)
    expect(n.outbound).toEqual({
      protocol: 'vless',
      settings: { address: 'de1.example.net', port: 443, id: ID, encryption: 'none', flow: 'xtls-rprx-vision' },
      streamSettings: {
        method: 'raw', security: 'reality',
        realitySettings: { serverName: 'www.example.com', fingerprint: 'firefox', publicKey: PBK, shortId: '6ba85179e30d4fc2', spiderX: '/a?b' },
      },
    })
    expect(n.warnings).toEqual([])
  })

  test('WebSocket, gRPC, XHTTP, TLS', () => {
    const ws = parseLink(`vless://${ID}@h.example:8443?type=ws&security=tls&path=%2Fp%3Fed%3D2560&host=cdn.example&sni=s.example&alpn=h2%2Chttp%2F1.1&fp=chrome&pcs=AA:BB#x`)
    expect(ws.outbound.streamSettings).toEqual({
      method: 'websocket', wsSettings: { path: '/p?ed=2560', host: 'cdn.example' }, security: 'tls',
      tlsSettings: { serverName: 's.example', fingerprint: 'chrome', alpn: ['h2', 'http/1.1'], pinnedPeerCertSha256: 'AABB' },
    })
    const grpc = parseLink(`vless://${ID}@h.example:443?type=grpc&serviceName=my.svc&mode=multi&authority=a.example&security=tls#g`)
    expect(grpc.outbound.streamSettings).toMatchObject({ method: 'grpc', grpcSettings: { serviceName: 'my.svc', multiMode: true, authority: 'a.example' } })
    const x = parseLink(`vless://${ID}@h.example:443?type=xhttp&path=%2Fx&host=c.example&mode=packet-up&extra=${encodeURIComponent('{"xPaddingBytes":"100-1000","xmux":{"maxConcurrency":"16-32"}}')}&security=reality&pbk=${PBK}&sni=a.b#x`)
    expect(x.outbound.streamSettings).toMatchObject({ method: 'xhttp', xhttpSettings: { path: '/x', host: 'c.example', mode: 'packet-up', extra: { xPaddingBytes: '100-1000', xmux: { maxConcurrency: '16-32' } } } })
  })

  test('опасные поля из extra и fm не доходят до ядра', () => {
    const extra = encodeURIComponent(JSON.stringify({ downloadSettings: { address: 'x', tlsSettings: { masterKeyLog: '/tmp/k', certificates: [{ certificateFile: '/etc/passwd' }] }, sockopt: { dialerProxy: 'a' } } }))
    const n = parseLink(`vless://${ID}@h.example:443?type=xhttp&extra=${extra}&security=tls#x`)
    const text = JSON.stringify(n.outbound)
    expect(text).not.toMatch(/masterKeyLog|certificateFile|passwd|dialerProxy/)
    expect(n.warnings.join()).toMatch(/masterKeyLog/)
  })

  test('VMess обоих видов, Trojan, Shadowsocks трёх видов, Hysteria2', () => {
    const vm = parseLink(`vmess://${b64(JSON.stringify({ v: '2', ps: 'Имя', add: '1.2.3.4', port: '443', id: ID, aid: '0', scy: 'auto', net: 'ws', type: 'none', host: 'h', path: '/w', tls: 'tls', sni: 's' }))}`)
    expect(vm).toMatchObject({ name: 'Имя', outbound: { settings: { address: '1.2.3.4', port: 443, id: ID, security: 'auto' }, streamSettings: { method: 'websocket', wsSettings: { path: '/w', host: 'h' }, tlsSettings: { serverName: 's' } } } })
    expect(parseLink(`vmess://${ID}@h.example:80?type=ws&path=%2F#v`).outbound.settings).toMatchObject({ id: ID, port: 80 })
    expect(parseLink('trojan://p%40ss@h.example:443?sni=a#t').outbound).toMatchObject({ settings: { password: 'p@ss' }, streamSettings: { security: 'tls' } })
    for (const l of [`ss://${Buffer.from('aes-256-gcm:pw').toString('base64url')}@[2001:db8::1]:8388#s`, `ss://${b64('aes-256-gcm:pw@[2001:db8::1]:8388')}#s`, 'ss://aes-256-gcm:pw@[2001:db8::1]:8388#s'])
      expect(parseLink(l).outbound.settings).toEqual({ address: '2001:db8::1', port: 8388, method: 'aes-256-gcm', password: 'pw' })
    const hy = parseLink('hy2://auth%3Ax@h.example:443,20000-30000/?obfs=salamander&obfs-password=o&sni=s&pinSHA256=AB:CD#h')
    expect(hy.outbound).toMatchObject({ protocol: 'hysteria', settings: { port: 443 }, streamSettings: { hysteriaSettings: { auth: 'auth:x' }, tlsSettings: { pinnedPeerCertSha256: 'abcd', serverName: 's' }, finalmask: { udp: [{ type: 'salamander' }], quicParams: { udpHop: { ports: '443,20000-30000' } } } } })
  })

  test('просьба не проверять сертификат видна как предупреждение', () => {
    expect(parseLink(`vless://${ID}@h.example:443?security=tls&allowInsecure=1#x`).warnings.join()).toMatch(/сертификат/)
    expect(JSON.stringify(parseLink(`vless://${ID}@h.example:443?security=tls&allowInsecure=1#x`).outbound)).not.toMatch(/nsecure/)
  })
})

describe('источники', () => {
  const list = [reality, `trojan://p@h.example:443#Т`].join('\n')
  test('текст, Base64 с переносами, Base64URL без padding', () => {
    const wrapped = b64(list).replace(/(.{60})/g, '$1\r\n')
    const url = Buffer.from(list).toString('base64url')
    for (const s of [list, '\uFEFF' + list, wrapped, url]) expect(parseSource(s).nodes.map((n) => n.name)).toEqual(['🇩🇪 Франкфурт #1', 'Т'])
  })

  test('YAML: берутся только proxies', () => {
    const y = `
port: 7890
external-controller: 0.0.0.0:9090
script: { code: evil }
proxy-providers: { a: { url: "https://evil" } }
rules: ["MATCH,DIRECT"]
proxies:
  - { name: "🇳🇱 A", type: vless, server: a.example, port: 443, uuid: ${ID}, tls: true, flow: xtls-rprx-vision, servername: s.example, client-fingerprint: chrome, network: tcp, reality-opts: { public-key: ${PBK}, short-id: 6ba85179e30d4fc2 }, interface-name: eth0 }
  - { name: ws, type: vmess, server: b.example, port: 80, uuid: ${ID}, alterId: 0, cipher: auto, network: ws, ws-opts: { path: /w, headers: { Host: h.example }, max-early-data: 2048 } }
  - { name: x, type: vless, server: x.example, port: 443, uuid: ${ID}, tls: true, network: xhttp, xhttp-opts: { path: /x, mode: auto, x-padding-bytes: 100-1000, no-grpc-header: true, reuse-settings: { max-concurrency: 16-32 } } }
  - { name: ss, type: ss, server: c.example, port: 1, cipher: aes-128-gcm, password: 123 }
  - { name: ss2, type: ss, server: c.example, port: 8388, cipher: aes-128-gcm, password: 123 }
  - { name: hy, type: hysteria2, server: d.example, port: 443, password: p, sni: s }
  - { name: chain, type: trojan, server: e.example, port: 443, password: p, dialer-proxy: ws }
  - { name: tuic, type: tuic, server: e.example, port: 443 }
  - 5
`
    const r = parseSource(y)
    expect(r.nodes.map((n) => n.name)).toEqual(['🇳🇱 A', 'ws', 'x', 'ss2', 'hy'])
    expect(r.skipped).toHaveLength(4)
    expect(r.nodes.every((n) => n.link === null)).toBe(true)
    expect(JSON.stringify(r.nodes)).not.toMatch(/evil|0\.0\.0\.0|eth0/)
    expect(r.nodes[0]!.outbound.streamSettings).toMatchObject({ security: 'reality', realitySettings: { publicKey: PBK, shortId: '6ba85179e30d4fc2', serverName: 's.example' } })
    expect(r.nodes[1]!.outbound.streamSettings).toMatchObject({ wsSettings: { path: '/w?ed=2048', host: 'h.example' } })
    expect(r.nodes[2]!.outbound.streamSettings).toMatchObject({ xhttpSettings: { extra: { xPaddingBytes: '100-1000', noGRPCHeader: true, xmux: { maxConcurrency: '16-32' } } } })
  })

  test('конфигурация Xray в JSON', () => {
    const cfg = (remarks: string, more: object[] = []) => ({ remarks, inbounds: [{ port: 1080 }], outbounds: [{ tag: 'proxy', protocol: 'vless', settings: { vnext: [{ address: 'j.example', port: 443, users: [{ id: ID, encryption: 'none' }] }] }, streamSettings: { network: 'ws', security: 'tls', wsSettings: { path: '/' }, sockopt: { mark: 1 } } }, ...more, { protocol: 'freedom' }] })
    const r = parseSource(JSON.stringify([cfg('Имя'), cfg('Две', [{ protocol: 'trojan', settings: {} }])]))
    expect(r.nodes.map((n) => [n.name, n.link])).toEqual([['Имя', null]])
    expect(r.skipped[0]!.reason).toMatch(/Балансировщик/)
    expect(JSON.stringify(r.nodes[0]!.outbound)).not.toMatch(/sockopt/)
  })

  test.each<[string, RegExp]>([
    ['happ://crypt5/abcdef', /Happ/],
    ['<!DOCTYPE html><html></html>', /веб-страница/],
    ['', /пуст/],
    ['{"foo":1}', /Неизвестный формат JSON/],
    ['{"outbounds":[{"type":"vless"}]}', /sing-box/],
    ['{"outbounds":', /повреждён/],
    ['просто текст', /нет ссылок/],
    ['proxy-providers:\n  a: { url: x }\nrules: []', /нет списка серверов/],
    [`vless://00000000-0000-0000-0000-000000000000@0.0.0.0:1?type=tcp#${encodeURIComponent('Приложение не поддерживается')}`, /Приложение не поддерживается/],
  ])('непригодный источник %#', (src, re) => {
    expect(() => parseSource(src)).toThrow(re)
    try {
      parseSource(src)
    } catch (e) {
      expect(e).toBeInstanceOf(ImportError)
    }
  })

  test('happ://add разворачивается, зашифрованная ссылка нет', () => {
    expect(unwrapHappLink('happ://add/https://p.example/sub/x')).toBe('https://p.example/sub/x')
    expect(unwrapHappLink('happ://crypt4/xyz')).toBeNull()
  })

  test('ошибки не раскрывают ссылку', () => {
    const secret = 'СЕКРЕТ-token-123'
    const r = parseSource([reality, `vless://${secret}@bad host:99999?x#`, `foo://${secret}`, `ss://${secret}`].join('\n'))
    expect(r.skipped).toHaveLength(3)
    expect(JSON.stringify(r.skipped)).not.toContain('token-123')
  })
})

test('подписка из 100 записей: дубли, одинаковые имена, кириллица, emoji, повреждённые', async () => {
  const lines: string[] = []
  const uuid = (i: number) => `b831381d-6324-4d53-ad4f-${String(i).padStart(12, '0')}`
  for (let i = 0; i < 80; i++) lines.push(`vless://${uuid(i)}@s${i % 10}.example.net:443?type=tcp&security=reality&pbk=${PBK}&sid=aa&sni=x.example#${encodeURIComponent(i % 4 ? `🇳🇱 Сервер ${i}` : '🇩🇪 Германия')}`)
  // Полные дубли с другими именами.
  for (let i = 0; i < 8; i++) lines.push(lines[i]!.replace(/#.*/, `#${encodeURIComponent(`Дубль ${i}`)}`))
  lines.push('vless://', 'vmess://!!!!', `vless://${uuid(1)}@h:0#порт`, 'trojan://@h:443#нет', 'ss://YWJj#x', 'мусор', 'tuic://a:b@h:443#t')
  // Разбираются нами, но не принимаются ядром.
  lines.push(`vless://${uuid(900)}@h.example:443?type=tcp&security=reality&pbk=короткий&sni=a#Плохой ключ`)
  lines.push(`vless://${uuid(901)}@h.example:443?type=tcp&flow=xtls-rprx-direct&security=tls#Старый flow`)
  lines.push(`vless://${uuid(902)}@h.example:443?type=ws&security=tls#Последний`, `trojan://${randomUUID()}@h.example:443#Trojan`, 'hysteria2://p@h.example:443#Hy2')
  expect(lines).toHaveLength(100)

  const r = parseSource(b64(lines.join('\n')))
  expect(r.total).toBe(100)
  expect(r.duplicates).toBe(8)
  expect(r.skipped).toHaveLength(7)
  expect(r.nodes).toHaveLength(85)
  expect(new Set(r.nodes.map((n) => n.id)).size).toBe(85)
  // Одно имя у двадцати разных серверов: все остались, порядок исходный.
  expect(r.nodes.filter((n) => n.name === '🇩🇪 Германия')).toHaveLength(20)
  expect(r.nodes[1]!.name).toBe('🇳🇱 Сервер 1')
  expect(r.nodes[0]!.altNames).toEqual(['Дубль 0'])

  const bad = await findRejectedRoutes(coreBinary(), r.nodes)
  expect([...bad.keys()].map((id) => r.nodes.find((n) => n.id === id)!.name).sort()).toEqual(['Плохой ключ', 'Старый flow'])
  for (const reason of bad.values()) expect(reason).not.toMatch(/example|b831381d/)
})
