import https from 'node:https'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { CoreProcess } from '../../src/main/core/coreProcess.ts'
import { parseLink } from '../../src/main/import/links.ts'
import { HttpRoute } from '../../src/main/probe/httpRoute.ts'
import { WssRoute } from '../../src/main/probe/wssRoute.ts'
import { openTunnel, parseEndpoint } from '../../src/main/probe/tunnel.ts'
import { coreBinary, Lab, type Kind } from '../lab/lab.ts'

const KINDS: Kind[] = ['ss', 'vless-tcp', 'vless-reality-vision', 'vless-reality-xhttp', 'vless-reality-grpc', 'vless-ws-tls', 'vless-httpupgrade-tls', 'vless-xhttp-tls', 'vmess-ws-tls', 'vmess-tcp', 'trojan-tls', 'hysteria2', 'hysteria2-obfs']
const OPTS = { timeoutMs: 1000, connectTimeoutMs: 5000 }

let lab: Lab
let core: CoreProcess
const signal = new AbortController().signal

beforeAll(async () => {
  lab = await Lab.create([
    { id: 'A', kind: 'vless-reality-vision', behaviour: 30 },
    { id: 'B', kind: 'trojan-tls', behaviour: 120 },
    ...KINDS.map((kind) => ({ id: kind, kind, behaviour: 10 })),
  ])
  core = new CoreProcess(coreBinary())
  await core.start(['A', 'B', ...KINDS].map((id) => ({ id, outbound: parseLink(lab.link(id)).outbound })))
})

afterAll(async () => {
  await core?.stop()
  await lab?.close()
})

/** Обычный прямой запрос к точке, минуя ядро. */
const directRequest = () =>
  new Promise<number>((resolve, reject) => {
    https.get(lab.httpsUrl, { ca: lab.ca, agent: false }, (r) => (r.resume(), resolve(r.statusCode!))).on('error', reject)
  })

test('два одновременных замера идут разными маршрутами, сломанный не выходит напрямую', async () => {
  const ep = parseEndpoint(lab.httpsUrl, 'https', [lab.ca])
  const a = new HttpRoute(core.route('A'), ep, OPTS)
  const b = new HttpRoute(core.route('B'), ep, OPTS)
  await Promise.all([a.connect(signal), b.connect(signal)])

  lab.requests = []
  const [pa, pb] = await Promise.all([
    (async () => [await a.probe(signal), await a.probe(signal), await a.probe(signal), await a.probe(signal)])(),
    (async () => [await b.probe(signal), await b.probe(signal)])(),
  ])
  expect(pa.every((p) => p.status === 'ok')).toBe(true)
  expect(pb.every((p) => p.status === 'ok')).toBe(true)
  // Точка сама подтверждает, через какой выход пришёл каждый запрос.
  expect(lab.requests.filter((r) => r.route === 'A')).toHaveLength(4)
  expect(lab.requests.filter((r) => r.route === 'B')).toHaveLength(2)
  // Запросы действительно пересекались по времени.
  const bStart = lab.requests.find((r) => r.route === 'B')!.at
  expect(lab.requests.some((r) => r.route === 'A' && r.at > bStart && r.at < bStart + 120)).toBe(true)
  for (const p of pa) expect(p.ms!).toBeGreaterThan(29)
  for (const p of pa) expect(p.ms!).toBeLessThan(110)
  for (const p of pb) expect(p.ms!).toBeGreaterThan(119)

  await lab.kill('A')
  lab.requests = []
  const [broken, alive] = await Promise.all([
    a.probe(signal).then(async (p) => ({ p, reconnect: await a.connect(signal).then(() => 'открылось', (e) => e.kind as string) })),
    b.probe(signal),
  ])
  expect(broken.p.status).toBe('error')
  expect(broken.p.ms).toBeNull()
  expect(broken.reconnect).toMatch(/connect|timeout/)
  expect(alive.status).toBe('ok')
  // Прямой интернет в этот момент работает, но замер им не воспользовался.
  expect(lab.direct).toBe(0)
  expect(await directRequest()).toBe(204)
  expect(lab.direct).toBe(1)
  expect(lab.requests.some((r) => r.route === 'A')).toBe(false)
  lab.direct = 0
  a.close()
  b.close()
})

test('без пароля прогона локальный вход не пускает', async () => {
  const ep = parseEndpoint(lab.httpsUrl, 'https', [lab.ca])
  const before = lab.requests.length
  await expect(openTunnel({ ...core.route('B'), pass: 'чужой' }, ep, 2000, signal)).rejects.toMatchObject({ kind: 'connect' })
  expect(lab.requests.length).toBe(before)
})

test('сертификат тестовой точки проверяется', async () => {
  const ep = parseEndpoint(lab.httpsUrl, 'https')
  await expect(openTunnel(core.route('B'), ep, 5000, signal)).rejects.toMatchObject({ kind: 'endpoint-tls' })
})

test.each(KINDS)('протокол %s: HTTPS и WSS через свой выход', async (kind) => {
  lab.requests = []
  const http = new HttpRoute(core.route(kind), parseEndpoint(lab.httpsUrl, 'https', [lab.ca]), OPTS)
  await http.connect(signal)
  expect((await http.probe(signal)).status).toBe('ok')
  http.close()
  const wss = new WssRoute(core.route(kind), parseEndpoint(lab.wssUrl, 'wss', [lab.ca]), OPTS)
  await wss.connect(signal)
  expect((await wss.probe(signal)).status).toBe('ok')
  wss.close()
  expect(lab.requests).toHaveLength(4)
  expect(new Set(lab.requests.map((r) => r.route))).toEqual(new Set([kind]))
  expect(lab.direct).toBe(0)
})

test('HTTPS переиспользует одно соединение, запросы не накладываются', async () => {
  lab.requests = []
  lab.overlap = 0
  const r = new HttpRoute(core.route('ss'), parseEndpoint(lab.httpsUrl, 'https', [lab.ca]), OPTS)
  await r.connect(signal)
  for (let i = 0; i < 20; i++) expect((await r.probe(signal)).status).toBe('ok')
  r.close()
  expect(lab.requests).toHaveLength(21)
  expect(new Set(lab.requests.map((x) => x.conn)).size).toBe(1)
  expect(lab.overlap).toBe(1)
})

test('WSS: опоздавший ответ не засчитывается следующей пробе', async () => {
  lab.setBehaviour('vless-tcp', (n) => (n % 2 ? 10 : 1400))
  const base = lab.count('vless-tcp')
  if (base % 2) lab.setBehaviour('vless-tcp', (n) => (n % 2 ? 1400 : 10))
  const r = new WssRoute(core.route('vless-tcp'), parseEndpoint(lab.wssUrl, 'wss', [lab.ca]), OPTS)
  await r.connect(signal)
  expect((await r.probe(signal)).status).toBe('timeout')
  expect(r.ready).toBe(true)
  const next = await r.probe(signal)
  expect(next.status).toBe('ok')
  expect(next.ms!).toBeLessThan(200)
  await new Promise((d) => setTimeout(d, 600))
  expect(r.latePongs).toBe(1)
  r.close()
})
