import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import type { RouteAccess } from '../../src/main/core/coreProcess.ts'
import { packUpdate, sha256 } from '../../src/main/update/format.ts'
import { Remote, type RemoteOptions } from '../../src/main/update/remote.ts'
import { Updater } from '../../src/main/update/updater.ts'
import { coreBinary } from '../lab/lab.ts'

const pair = generateKeyPairSync('ed25519')
const key = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const file = (version: string, k = pair.privateKey) => packUpdate({ version, notes: ['новое'], files: [{ path: 'a', mode: 0o644, sha256: sha256(Buffer.from('a')), size: 1 }] }, [Buffer.from('a')], k)
let server: https.Server
let proxy: net.Server
let ca: string[]
let url = ''
let dir = ''
let repo: Record<string, Buffer | string | number>
let hits: string[]
let tunnels = 0
let open = 0
let access: RouteAccess | null
let updater: Updater

beforeAll(async () => {
  const cert = JSON.parse(execFileSync(coreBinary(), ['tls', 'cert', '-ca', '-domain=localhost', '-expire=24h', '-json']).toString()) as { certificate: string[]; key: string[] }
  ca = [cert.certificate.join('\n')]
  server = https.createServer({ cert: ca[0], key: cert.key.join('\n').replaceAll('RSA PRIVATE KEY', 'PRIVATE KEY') }, (req, res) => {
    hits.push(req.url!)
    const r = repo[req.url!.slice('/repo/'.length)]
    if (typeof r === 'number') return void (r === 0 ? req.socket.destroy() : res.writeHead(r).end())
    if (r === undefined) return void res.writeHead(404).end()
    res.end(r)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  url = `https://localhost:${(server.address() as AddressInfo).port}/repo/`
  proxy = net.createServer((s) => {
    open++
    s.on('close', () => open--)
    s.on('error', () => {})
    s.once('data', (b) => {
      const port = Number(/^CONNECT localhost:(\d+)/.exec(b.toString())![1])
      expect(b.toString()).toContain(`Basic ${Buffer.from('u:p').toString('base64')}`)
      tunnels++
      const up = net.connect(port, '127.0.0.1', () => (s.write('HTTP/1.1 200 OK\r\n\r\n'), s.pipe(up, { end: false }).pipe(s, { end: false })))
      up.on('error', () => s.destroy())
    })
  })
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
})
afterAll(() => (server.close(), proxy.close()))
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'сеть '))
  repo = {}
  hits = []
  tunnels = 0
  access = null
  updater = new Updater({ dir, app: null, version: '0.1.2', key, fs, onChange() {} })
})
const remote = (o: Partial<RemoteOptions> = {}) => new Remote({ url, dir, version: '0.1.2', key, ca, fs, access: () => access, offered: () => updater.view()?.version ?? null, onFile: () => updater.scan(), ...o })
const through = () => (access = { host: '127.0.0.1', port: (proxy.address() as AddressInfo).port, user: 'u', pass: 'p' } as RouteAccess)

test('новая версия скачивается и сразу предлагается, второй раз не качается', async () => {
  repo = { 'latest.json': '{"version":"0.1.3"}', 'Tonnel-0.1.3.tonnelupdate': file('0.1.3') }
  const r = remote()
  expect(await r.check()).toBe('found')
  expect(updater.view()).toMatchObject({ version: '0.1.3', notes: ['новое'], error: null })
  expect(fs.readdirSync(dir)).toEqual(['Tonnel-0.1.3.tonnelupdate'])
  expect(await r.check()).toBe('found')
  expect(hits).toEqual(['/repo/latest.json', '/repo/Tonnel-0.1.3.tonnelupdate', '/repo/latest.json'])
  expect(tunnels).toBe(0)
  // Вышла ещё одна, пока прежняя не установлена.
  repo = { 'latest.json': '{"version":"0.1.4"}', 'Tonnel-0.1.4.tonnelupdate': file('0.1.4') }
  await r.check()
  expect(updater.view()).toMatchObject({ version: '0.1.4' })
})

test('с включённым VPN запрос идёт через сервер', async () => {
  repo = { 'latest.json': '{"version":"0.1.3"}', 'Tonnel-0.1.3.tonnelupdate': file('0.1.3') }
  through()
  expect(await remote().check()).toBe('found')
  expect(tunnels).toBe(2)
  // Соединения закрываем сами: сервер по ту сторону может держать их сколько угодно.
  await expect.poll(() => open).toBe(0)
})

test('та же и более старая версия ничего не скачивают', async () => {
  for (const v of ['0.1.2', '0.1.1', '0.0.9']) {
    repo = { 'latest.json': JSON.stringify({ version: v }) }
    expect(await remote().check()).toBe('latest')
  }
  expect(hits).toEqual(Array(3).fill('/repo/latest.json'))
})

test('подделка, чужое содержимое и сбои не оставляют файлов', async () => {
  const cases: [typeof repo, RegExp][] = [
    [{}, /пуст или недоступен/],
    [{ 'latest.json': 500 }, /кодом 500/],
    [{ 'latest.json': 0 }, /не ответил/],
    [{ 'latest.json': '<html>' }, /прочитать список/],
    [{ 'latest.json': '{"version":"../../0.1.3"}' }, /прочитать список/],
    [{ 'latest.json': 'null' }, /прочитать список/],
    [{ 'latest.json': Buffer.alloc(100_000, 32) }, /слишком большой/],
    [{ 'latest.json': '{"version":"0.1.3"}' }, /пуст или недоступен/],
    [{ 'latest.json': '{"version":"0.1.3"}', 'Tonnel-0.1.3.tonnelupdate': file('0.1.3', generateKeyPairSync('ed25519').privateKey) }, /Подпись/],
    [{ 'latest.json': '{"version":"0.1.3"}', 'Tonnel-0.1.3.tonnelupdate': file('0.1.3').subarray(0, 250) }, /не полностью/],
    [{ 'latest.json': '{"version":"9.0.0"}', 'Tonnel-9.0.0.tonnelupdate': file('0.1.3') }, /другая версия/],
  ]
  for (const [r, why] of cases) {
    repo = r
    await expect(remote().check()).rejects.toThrow(why)
  }
  await expect(remote({ ca: undefined }).check()).rejects.toThrow(/не ответил/)
  expect(fs.readdirSync(dir)).toEqual([])
  expect(updater.view()).toBeNull()
})

test('после неудачи без VPN проверка повторяется, как только он включился', async () => {
  repo = { 'latest.json': 0 }
  const r = remote()
  r.tick()
  await expect(r.check()).rejects.toThrow()
  hits = []
  r.tick()
  await new Promise((x) => setTimeout(x, 100))
  expect(hits).toEqual([])
  repo = { 'latest.json': '{"version":"0.1.3"}', 'Tonnel-0.1.3.tonnelupdate': file('0.1.3') }
  through()
  r.tick()
  await expect.poll(() => updater.view()?.version).toBe('0.1.3')
  hits = []
  r.tick()
  await new Promise((x) => setTimeout(x, 100))
  expect(hits).toEqual([])
})
