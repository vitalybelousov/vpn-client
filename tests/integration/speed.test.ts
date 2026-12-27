import { execFileSync } from 'node:child_process'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, expect, test } from 'vitest'
import { CoreProcess } from '../../src/main/core/coreProcess.ts'
import { DOWN_BUDGET, measureSpeed, rate, UP_BUDGET, type SpeedLimits, type SpeedProgress } from '../../src/main/probe/speed.ts'
import { parseEndpoint } from '../../src/main/probe/tunnel.ts'
import { directOutbound } from '../../src/main/vpn/config.ts'
import { coreBinary } from '../lab/lab.ts'

// Подставной сервис замера: по желанию медленный, отказывающий или молчащий после первых килобайт.
let mode: 'ok' | 'slow' | 'limit' | 'choke' | 'reset' | 'no-upload' = 'ok'
let asked = { down: 0, up: 0, max: 0 }
let server: https.Server
let endpoint: ReturnType<typeof parseEndpoint>
const SLOW = 2_000_000 // байт в секунду на соединение

beforeAll(async () => {
  const made = JSON.parse(execFileSync(coreBinary(), ['tls', 'cert', '-ca', '-domain=localhost', '-name=localhost', '-expire=48h', '-json']).toString()) as { certificate: string[]; key: string[] }
  const cert = made.certificate.join('\n')
  server = https.createServer({ cert, key: made.key.join('\n').replaceAll('RSA PRIVATE KEY', 'PRIVATE KEY') }, async (req, res) => {
    const u = new URL(req.url!, 'https://x')
    const bytes = Number(u.searchParams.get('bytes'))
    const down = u.pathname === '/__down'
    asked[down ? 'down' : 'up'] += bytes
    asked.max = Math.max(asked.max, bytes)
    if (mode === 'limit' || (mode === 'no-upload' && !down)) return void res.writeHead(429).end()
    if (!down) {
      for await (const _ of req);
      return void res.end('ok')
    }
    res.writeHead(200, { 'Content-Length': bytes })
    if (mode === 'choke' || mode === 'reset') {
      res.write(Buffer.alloc(16_000))
      if (mode === 'reset') setTimeout(() => res.destroy(), 50)
      return
    }
    if (mode !== 'slow') return void res.end(Buffer.alloc(bytes))
    for (let sent = 0; sent < bytes && !res.destroyed; sent += SLOW / 20) {
      res.write(Buffer.alloc(Math.min(SLOW / 20, bytes - sent)))
      await new Promise((r) => setTimeout(r, 50))
    }
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  endpoint = { ...parseEndpoint(`https://localhost:${(server.address() as AddressInfo).port}/`, 'https'), ca: [cert] }
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})

const run = (m: typeof mode, limits: Partial<SpeedLimits> = {}, signal = new AbortController().signal, seen: SpeedProgress[] = []) => {
  mode = m
  asked = { down: 0, up: 0, max: 0 }
  return measureSpeed({ access: null, endpoint, signal, onProgress: (p) => seen.push(p), limits })
}

test('средняя скорость между двумя моментами', () => {
  expect(rate([{ from: 0, to: 1000, bytes: 1_000_000 }], 0, 1000)).toBe(8)
  expect(rate([{ from: 0, to: 1000, bytes: 1_000_000 }, { from: 1000, to: 2000, bytes: 3_000_000 }], 500, 1500)).toBe(16)
  expect(rate([], 5, 5)).toBeNull()
})

test('один замер не просит больше обещанного', async () => {
  const r = await run('ok')
  expect(r.down).toBeGreaterThan(0)
  expect(r.up).toBeGreaterThan(0)
  expect(asked.down).toBeLessThanOrEqual(DOWN_BUDGET)
  expect(asked.up).toBeLessThanOrEqual(UP_BUDGET)
  expect(DOWN_BUDGET + UP_BUDGET).toBeLessThan(100_000_000)
  expect(asked.max).toBeLessThanOrEqual(8_000_000)
})

test('скорость близка к настоящей, а ход замера не идёт назад', async () => {
  const seen: SpeedProgress[] = []
  const r = await run('slow', { downMs: 3000, upMs: 1000 }, undefined, seen)
  const real = (SLOW * 4 * 8) / 1e6
  expect(r.down).toBeGreaterThan(real * 0.75)
  expect(r.down).toBeLessThan(real * 1.15)
  expect(seen.length).toBeGreaterThan(5)
  expect(seen.every((p, i) => p.progress >= (seen[i - 1]?.progress ?? 0) && p.progress <= 1)).toBe(true)
})

test('через ядро замер идёт так же', async () => {
  const core = new CoreProcess(coreBinary())
  try {
    await core.start([{ id: 'a', outbound: directOutbound(null) }])
    mode = 'ok'
    const r = await measureSpeed({ access: core.route('a'), endpoint, signal: new AbortController().signal, onProgress: () => {} })
    expect(r.down).toBeGreaterThan(0)
    expect(r.up).toBeGreaterThan(0)
  } finally {
    await core.stop()
  }
})

test('отказ, обрыв и тишина после первых килобайт не выдаются за скорость', async () => {
  await expect(run('limit')).rejects.toMatchObject({ kind: 'limit' })
  await expect(run('reset')).rejects.toMatchObject({ kind: 'silent' })
  await expect(run('choke', { stallMs: 600 })).rejects.toMatchObject({ kind: 'silent' })
})

test('неудача с отправкой не отменяет скачивание', async () => {
  const r = await run('no-upload')
  expect(r.down).toBeGreaterThan(0)
  expect(r.up).toBeNull()
})

test('замер останавливается сразу', async () => {
  const stop = new AbortController()
  setTimeout(() => stop.abort(), 300)
  const t = Date.now()
  await expect(run('slow', {}, stop.signal)).rejects.toMatchObject({ kind: 'aborted' })
  expect(Date.now() - t).toBeLessThan(1500)
})
