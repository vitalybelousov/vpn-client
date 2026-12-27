import { execFileSync } from 'node:child_process'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { Controller } from '../../src/main/controller.ts'
import { Guard } from '../../src/main/mac/guard.ts'
import { Hold } from '../../src/main/mac/hold.ts'
import { Store } from '../../src/main/store.ts'
import { downloadSubscription } from '../../src/main/import/download.ts'
import { ImportError } from '../../src/main/import/parse.ts'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DeviceRegistry } from '../../src/main/import/device.ts'
import { coreBinary } from '../lab/lab.ts'

const TOKEN = 'sekret-token-42'
const LIST = 'trojan://p@h.example:443#Один\ntrojan://q@h.example:443#Два'
let server: https.Server
let base = ''
let ca: string[]
let agent: string | undefined
let planStatus = 200
let planHeaders: Record<string, string> = {}
let planBody = LIST
/** Поведение панели с лимитом устройств: номер обязателен, места ограничены. */
const devices = new Map<string, string>()
let slots = 2
let seenIds: (string | undefined)[] = []

beforeAll(async () => {
  const cert = JSON.parse(execFileSync(coreBinary(), ['tls', 'cert', '-ca', '-domain=localhost', '-expire=24h', '-json']).toString()) as { certificate: string[]; key: string[] }
  ca = [cert.certificate.join('\n')]
  server = https.createServer({ cert: ca[0], key: cert.key.join('\n').replaceAll('RSA PRIVATE KEY', 'PRIVATE KEY') }, (req, res) => {
    agent = req.headers['user-agent']
    const path = req.url!.split('/')[1]!
    if (/^\d{3}$/.test(path)) return void res.writeHead(Number(path), path === '429' ? { 'Retry-After': '120' } : {}).end('x')
    switch (path) {
      case 'ok':
        return void res.writeHead(200, { 'Profile-Title': `base64:${Buffer.from('Мой VPN').toString('base64')}` }).end(Buffer.from(LIST).toString('base64'))
      case 'plan':
        return void res.writeHead(planStatus, planHeaders).end(planBody)
      case 'gzip':
        return void res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(gzipSync(LIST))
      case 'bomb':
        return void res.writeHead(200, { 'Content-Encoding': 'gzip' }).end(gzipSync(Buffer.alloc(3_000_000)))
      case 'html':
        return void res.end('<!doctype html><title>Вход</title>')
      case 'empty':
        return void res.end('')
      case 'redirect':
        return void res.writeHead(302, { Location: `/ok/${TOKEN}` }).end()
      case 'loop':
        return void res.writeHead(302, { Location: req.url! }).end()
      case 'insecure':
        return void res.writeHead(302, { Location: `http://localhost/${TOKEN}` }).end()
      case 'hwid':
        return void res.writeHead(200, { 'x-hwid-not-supported': 'true' }).end('vless://')
      case 'devices':
      case 'old-panel': {
        const id = req.headers['x-hwid'] as string | undefined
        seenIds.push(id)
        const quiet = path === 'old-panel'
        const base = quiet ? {} : { 'x-hwid-active': 'true' }
        if (!id || !/^[A-Za-z0-9=-]{10,64}$/.test(id)) return void res.writeHead(404, quiet ? {} : { ...base, 'x-hwid-not-supported': 'true' }).end()
        if (!devices.has(id) && devices.size >= slots) return void res.writeHead(404, { ...base, 'x-hwid-max-devices-reached': 'true', 'x-hwid-limit': 'true' }).end()
        devices.set(id, `${req.headers['x-device-model']}|${req.headers['x-device-os']}|${agent}`)
        // Последнее место: часть панелей ставит признак лимита и на удачный ответ.
        return void res.writeHead(200, { ...base, ...(devices.size >= slots ? { 'x-hwid-limit': 'true' } : {}) }).end(LIST)
      }
      case 'only-happ':
        return void res.writeHead(404, { 'x-hwid-active': 'true', 'x-hwid-not-supported': 'true' }).end()
      case 'hang':
        return
      case 'cut':
        res.writeHead(200, { 'Content-Length': '1000' })
        res.write('abc')
        return void setTimeout(() => req.socket.destroy(), 30)
    }
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `https://localhost:${(server.address() as AddressInfo).port}`
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})

const get = (path: string) => downloadSubscription(`${base}/${path}/${TOKEN}`, { ca, timeoutMs: 700, maxBytes: 1_000_000 })

test('подписка, gzip, название и перенаправление', async () => {
  expect((await get('ok')).title).toBe('Мой VPN')
  expect((await get('gzip')).body).toBe(LIST)
  expect((await get('redirect')).title).toBe('Мой VPN')
  expect(agent).toBe('Tonnel/0.1')
})

test.each<[string, RegExp]>([
  ['401', /отказал в доступе \(401\)/], ['403', /отказал в доступе \(403\)/], ['404', /не найдена/], ['429', /частоту/], ['502', /временно/], ['418', /неожиданным/],
  ['empty', /пустой/], ['bomb', /слишком большой/], ['loop', /перенаправлений/], ['insecure', /незащищённый/], ['hwid', /зарегистрированным устройствам/], ['hang', /вовремя/], ['cut', /оборвалась|повреждён|Не удалось/],
])('ошибка загрузки %s понятна и не раскрывает токен', async (path, re) => {
  const e = await get(path).then(() => null, (x) => x as ImportError)
  expect(e).toBeInstanceOf(ImportError)
  expect(e!.message).toMatch(re)
  expect(`${e!.message} ${e!.hint}`).not.toContain(TOKEN)
})

test('http, чужой сертификат и мусор вместо ссылки', async () => {
  await expect(downloadSubscription(`http://localhost/${TOKEN}`)).rejects.toThrow(/https/)
  await expect(downloadSubscription(`${base}/ok/${TOKEN}`)).rejects.toThrow(/Сертификат/)
  await expect(downloadSubscription('не ссылка')).rejects.toThrow(/ошибкой/)
})


const makeController = (dir: string, notes: string[] = []) =>
  new Controller({
    coreBinary: coreBinary(), coreSha256: null, version: '', testMode: true, guard: new Guard(dir), hold: new Hold(dir), device: new DeviceRegistry(path.join(dir, 'device.json'), '1.2'),
    store: new Store(dir, { available: () => false, encrypt: () => Buffer.alloc(0), decrypt: () => '' }), onState: () => {}, notify: (t) => void notes.push(t),
    test: { ca, probeUrl: 'https://localhost/', whoamiUrl: 'https://localhost/', internetUrl: 'https://localhost/' },
  })

test('лимит устройств: регистрация только с согласия, под своим именем, одно место на все запуски', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pslab-'))
  const file = path.join(dir, 'device.json')
  devices.clear()
  seenIds = []
  slots = 1
  const url = `${base}/devices/${TOKEN}`

  const c = makeController(dir)
  expect(await c.registerDevice()).toMatchObject({ ok: false })
  // Без согласия номер не создаётся и не отправляется.
  expect(await c.importText(url)).toMatchObject({ ok: false, offerDevice: true, error: expect.stringMatching(/зарегистрированным/) })
  expect(seenIds).toEqual([undefined])
  expect(() => readFileSync(file)).toThrow()

  // Признак лимита вместе с удачным ответом не мешает загрузке.
  expect((await c.registerDevice()).ok).toBe(true)
  expect(c.state().servers).toHaveLength(2)
  expect([...devices.values()][0]).toMatch(/^Tonnel\|(Linux|macOS|Windows)\|Tonnel\/0\.1$/)
  expect((await c.refresh()).ok).toBe(true)

  // Новый запуск приложения узнаёт подписку и места не занимает.
  const again = makeController(dir)
  expect((await again.importText(url)).ok).toBe(true)
  expect(devices.size).toBe(1)

  const id = [...devices.keys()][0]!
  expect(JSON.stringify(again.state())).not.toContain(id)
  expect(readFileSync(file, 'utf8')).not.toContain(TOKEN)
  // Другой подписке номер сам не уходит.
  seenIds = []
  expect(await again.importText(`${base}/devices/drugaya`)).toMatchObject({ offerDevice: true })
  expect(seenIds).toEqual([undefined])
  rmSync(dir, { recursive: true })
})

test('лимит устройств: мест нет, старая панель с голым 404, провайдер пускает только Happ', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pslab-'))
  const c = makeController(dir)
  devices.clear()
  devices.set('chuzhoe-ustroystvo', 'Happ')
  slots = 1
  await c.importText(`${base}/devices/${TOKEN}`)
  const full = await c.registerDevice()
  expect(full).toMatchObject({ ok: false, error: expect.stringMatching(/закончились места/) })
  expect(full).not.toHaveProperty('offerDevice')
  expect(devices.size).toBe(1)

  slots = 5
  expect(await c.importText(`${base}/old-panel/${TOKEN}`)).toMatchObject({ ok: false, offerDevice: true, error: expect.stringMatching(/404/) })
  expect((await c.registerDevice()).ok).toBe(true)

  expect(await c.importText(`${base}/only-happ/${TOKEN}`)).toMatchObject({ offerDevice: true })
  const refused = await c.registerDevice()
  expect(refused).toMatchObject({ ok: false, error: expect.stringMatching(/не принял это приложение/) })
  expect(refused).not.toHaveProperty('offerDevice')
  expect(agent).toBe('Tonnel/0.1')
  rmSync(dir, { recursive: true })
})

test('остаток и срок: приходят с подпиской, обновляются раз в час, предупреждают один раз', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pslab-'))
  const notes: string[] = []
  const c = makeController(dir, notes)
  const HOUR = 3600_000, GB = 1024 ** 3
  const soon = Math.floor(Date.now() / 1000) + 5 * 86400
  const info = (used: number, expire: number) => `upload=0; download=${used * GB}; total=${100 * GB}; expire=${expire}`
  planHeaders = { 'Subscription-Userinfo': info(40, soon + 86400 * 30), 'Profile-Web-Page-Url': `https://lk.example/${TOKEN}` }
  expect((await c.importText(`${base}/plan/${TOKEN}`)).ok).toBe(true)
  expect(c.state().source).toMatchObject({ plan: { used: 40 * GB, total: 100 * GB, refill: null }, link: 'site' })
  // Ссылка провайдера бывает личной, поэтому ни в окно, ни в отчёт она не попадает.
  expect(JSON.stringify(c.state()) + c.report()).not.toContain(TOKEN)
  expect(c.providerLink).toBe(`https://lk.example/${TOKEN}`)
  expect(notes).toEqual([])

  planHeaders = { 'Subscription-Userinfo': info(95, soon) }
  await c.tick(Date.now() + HOUR / 2)
  expect(c.state().source!.plan!.used).toBe(40 * GB)
  await c.tick(Date.now() + HOUR + 1000)
  expect(c.state().source).toMatchObject({ plan: { used: 95 * GB }, link: null })
  expect(notes).toEqual([expect.stringMatching(/^Подписка закончится через 5 дней, /), 'Осталось меньше 10% трафика: 5 ГБ из 100 ГБ'])
  expect((await c.refresh()).ok).toBe(true)
  expect(notes).toHaveLength(2)

  // Разовая неудача по расписанию список и цифры не портит и человека не тревожит, а ручная видна.
  planStatus = 502
  await c.tick(Date.now() + 2 * HOUR)
  expect(c.state().source).toMatchObject({ plan: { used: 95 * GB }, error: null })
  expect((await c.refresh()).ok).toBe(false)
  expect(c.state().source!.error).toMatch(/временно/)
  planStatus = 200
  rmSync(dir, { recursive: true })
})

test('сервер со случайной маскировкой остаётся тем же, а новый ключ делает его новым', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pslab-'))
  const c = makeController(dir)
  const link = (id: string, sid: string, sni: string) => `vless://${id}@de1.example.net:443?encryption=none&type=tcp&security=reality&sni=${sni}&fp=chrome&pbk=6b3MATWXnjGLOrM5hkEoYqrsEnaT7lkXG66Rd2xU20w&sid=${sid}#Один`
  const A = 'b831381d-6324-4d53-ad4f-8cda48b30811', B = 'b831381d-6324-4d53-ad4f-8cda48b30812'
  const load = async (body: string) => {
    planBody = body
    expect((await c.importText(`${base}/plan/${TOKEN}`)).ok).toBe(true)
    return c.state().servers.map((s) => s.id)
  }
  const [first] = await load(link(A, 'aa', 'a.example'))
  expect(await load(link(A, 'bb', 'b.example'))).toEqual([first])
  expect(await load(link(B, 'bb', 'b.example'))).not.toContain(first)
  // Два варианта одного сервера спутать легко, поэтому по одной похожести их не связываем.
  const two = await load(`${link(A, 'aa', 'a.example')}\n${link(A, 'bb', 'b.example')}`)
  expect(new Set(two).size).toBe(2)
  expect(new Set([...two, ...(await load(`${link(A, 'cc', 'c.example')}\n${link(A, 'dd', 'd.example')}`))]).size).toBe(4)
  planBody = LIST
  rmSync(dir, { recursive: true })
})
