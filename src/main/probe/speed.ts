import { randomBytes } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import type { RouteAccess } from '../core/coreProcess.ts'
import { openTunnel, RouteError, type Endpoint } from './tunnel.ts'

/** Больше этого один замер не потратит: лимит трафика у подписки настоящий. Вместе со служебными данными выходит до 100 МБ. */
export const DOWN_BUDGET = 70_000_000
export const UP_BUDGET = 24_000_000
const STREAMS = 4
/** На запросы заметно больше этого сервис иногда отвечает отказом. */
const MAX_CHUNK = 8_000_000

export interface SpeedLimits {
  downBudget: number
  upBudget: number
  downMs: number
  upMs: number
  /** Столько тишины терпим, прежде чем признать, что данные не идут. */
  stallMs: number
}
const LIMITS: SpeedLimits = { downBudget: DOWN_BUDGET, upBudget: UP_BUDGET, downMs: 8000, upMs: 6000, stallMs: 5000 }

/** limit — сервис просит подождать; silent — данные не идут. */
export class SpeedError extends Error {
  kind: 'limit' | 'silent' | 'aborted'
  constructor(kind: SpeedError['kind']) {
    super(kind)
    this.kind = kind
  }
}

export interface SpeedProgress {
  stage: 'down' | 'up'
  /** Мбит/с на этот момент. null, пока судить рано. */
  mbps: number | null
  /** Доля всего замера от 0 до 1. */
  progress: number
}

/** Кусок данных и промежуток, за который он прошёл. */
interface Span {
  from: number
  to: number
  bytes: number
}

/** Средняя скорость между двумя моментами. Кусок, попавший в промежуток частью, считается частью. */
export function rate(spans: Span[], from: number, to: number): number | null {
  if (to <= from) return null
  let bytes = 0
  for (const s of spans) {
    if (s.to <= s.from) bytes += s.to > from && s.to <= to ? s.bytes : 0
    else bytes += (s.bytes * Math.max(0, Math.min(to, s.to) - Math.max(from, s.from))) / (s.to - s.from)
  }
  return (bytes * 8) / 1000 / (to - from)
}

/** Соединение разгоняется не сразу, поэтому начало не считаем. */
const settled = (start: number, end: number) => start + Math.min(1500, (end - start) * 0.3)

/** Соединение с сервисом: через сервер, а если VPN выключен, то напрямую. */
function open(access: RouteAccess | null, endpoint: Endpoint, signal: AbortSignal): Promise<tls.TLSSocket> {
  if (access) return openTunnel(access, endpoint, 5000, signal)
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: endpoint.host, port: endpoint.port, servername: net.isIP(endpoint.host) ? undefined : endpoint.host, ALPNProtocols: ['http/1.1'], rejectUnauthorized: true, ...(endpoint.ca ? { ca: endpoint.ca } : {}) })
    const fail = () => {
      clearTimeout(timer)
      s.destroy()
      reject(new RouteError('connect', 'Соединение не открылось'))
    }
    const timer = setTimeout(fail, 5000)
    s.on('error', fail)
    s.once('secureConnect', () => {
      clearTimeout(timer)
      resolve(s)
    })
  })
}

/**
 * Замер скорости: сначала скачивание, потом отправка, в несколько соединений сразу.
 * Каждый этап заканчивается по времени или когда потрачена его доля трафика.
 */
export async function measureSpeed(o: {
  access: RouteAccess | null
  endpoint: Endpoint
  signal: AbortSignal
  onProgress(p: SpeedProgress): void
  limits?: Partial<SpeedLimits>
}): Promise<{ down: number; up: number | null }> {
  const l = { ...LIMITS, ...o.limits }
  const share = l.downMs / (l.downMs + l.upMs)
  const down = await stage('down', o, l.downBudget, l.downMs, l.stallMs, (p) => p * share)
  // Скачивание уже измерено. Неудача с отправкой его не отменяет.
  const up = await stage('up', o, l.upBudget, l.upMs, l.stallMs, (p) => share + p * (1 - share)).catch((e) => {
    if (e instanceof SpeedError && e.kind !== 'aborted') return null
    throw e
  })
  return { down, up }
}

async function stage(kind: 'down' | 'up', o: Parameters<typeof measureSpeed>[0], budget: number, ms: number, stallMs: number, overall: (p: number) => number): Promise<number> {
  if (o.signal.aborted) throw new SpeedError('aborted')
  const stop = new AbortController()
  const abort = () => stop.abort()
  o.signal.addEventListener('abort', abort, { once: true })
  const noise = kind === 'up' ? randomBytes(1 << 20) : null
  const spans: Span[] = []
  const start = performance.now()
  let began: number | null = null
  let alive = start
  let left = budget
  let refused = false
  /** Когда какое-то из соединений осталось без работы. Дальше скорость падает уже не из-за сети. */
  let drained: number | null = null
  /** Докуда дошёл каждый поток отправки: о последнем куске известно, только когда сервис ответил. */
  const reached: number[] = []

  const take = (size: number) => {
    const n = Math.floor(Math.min(size, left, MAX_CHUNK, Math.max(256_000, left / (2 * STREAMS))))
    left -= n
    return n
  }

  const worker = async (i: number) => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    ;(agent as unknown as { createConnection: (opt: unknown, cb: (e: Error | null, s?: net.Socket) => void) => void }).createConnection = (_opt, cb) => {
      open(o.access, o.endpoint, stop.signal).then((s) => {
        // Замер могли закончить, пока соединение открывалось.
        stop.signal.aborted ? (s.destroy(), cb(new SpeedError('aborted'))) : cb(null, s)
      }, cb)
    }
    let size = kind === 'down' ? 1_000_000 : 128_000
    try {
      while (!stop.signal.aborted) {
        const bytes = take(size)
        if (bytes <= 0) {
          drained ??= performance.now()
          return stop.abort()
        }
        const t = performance.now()
        await request(agent, bytes)
        const took = performance.now() - t
        if (kind === 'up') {
          spans.push({ from: t, to: t + took, bytes })
          reached[i] = t + took
        }
        // Большой кусок меньше страдает от задержки, но на медленной связи его не дождаться.
        if (took < 700) size *= 2
      }
    } catch (e) {
      // Соединение оборвалось само: остальные меряют дальше без него.
      if (!stop.signal.aborted) delete reached[i]
      throw e
    } finally {
      agent.destroy()
    }
  }

  const request = (agent: http.Agent, bytes: number) =>
    new Promise<void>((resolve, reject) => {
      const { url } = o.endpoint
      const req = http.request({
        agent, host: o.endpoint.host, port: o.endpoint.port, signal: stop.signal,
        method: kind === 'down' ? 'GET' : 'POST', path: `${url.pathname.replace(/\/$/, '')}/__${kind}?bytes=${bytes}`,
        headers: { Host: url.host, 'User-Agent': 'Tonnel/0.1', 'Accept-Encoding': 'identity', ...(kind === 'up' ? { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes } : {}) },
      })
      let last = performance.now()
      req.on('error', reject)
      // Не раньше, чем соединение открыто: рукопожатие к скорости не относится.
      req.on('socket', () => (began ??= performance.now()))
      req.on('response', (res) => {
        const ok = res.statusCode === 200 || res.statusCode === 204
        if (res.statusCode === 429 || res.statusCode === 403) refused = true
        if (!ok) {
          req.destroy()
          return reject(new Error('Отказ'))
        }
        last = performance.now()
        alive = last
        res.on('data', (b: Buffer) => {
          const now = performance.now()
          alive = now
          if (kind === 'down') spans.push({ from: last, to: now, bytes: b.length })
          last = now
        })
        res.on('error', reject)
        res.on('end', () => resolve())
      })
      if (!noise) return req.end()
      let sent = 0
      const push = () => {
        while (sent < bytes) {
          const part = noise.subarray(0, Math.min(noise.length, bytes - sent))
          sent += part.length
          if (!req.write(part)) return void req.once('drain', () => ((alive = performance.now()), push()))
        }
        req.end()
      }
      push()
    })

  /** Конец промежутка, про который всё известно. */
  const until = (now: number) => {
    if (kind === 'down') return Math.min(now, drained ?? now)
    const seen = reached.filter((t) => t !== undefined)
    return seen.length ? Math.min(...seen) : null
  }
  const current = (now: number) => {
    const end = until(now)
    return began === null || end === null || end - began < 300 ? null : rate(spans, settled(began, end), end)
  }

  let silent = false
  let cut = false
  const watch = setInterval(() => {
    const now = performance.now()
    // До первого ответа ждём дольше: сюда входит и открытие соединения.
    if (now - alive > stallMs) {
      silent = true
      return stop.abort()
    }
    const passed = began === null ? 0 : now - began
    if (passed >= ms) return stop.abort()
    o.onProgress({ stage: kind, mbps: current(now), progress: overall(Math.min(1, Math.max(passed / ms, began === null ? 0 : 1 - left / budget))) })
  }, 200)
  try {
    await Promise.allSettled(Array.from({ length: STREAMS }, (_, i) => worker(i)))
    cut = !stop.signal.aborted
  } finally {
    clearInterval(watch)
    stop.abort()
    o.signal.removeEventListener('abort', abort)
  }
  if (o.signal.aborted) throw new SpeedError('aborted')
  const last = spans.reduce((t, s) => Math.max(t, s.to), 0)
  const got = spans.reduce((n, s) => n + s.bytes, 0)
  // Соединения оборвались или сервис отказал на полпути: измеренного хватит, если его набралось достаточно.
  const enough = began !== null && last - began >= 1000 && got >= 1_000_000
  if (refused && !enough) throw new SpeedError('limit')
  if (silent || (cut && !enough)) throw new SpeedError('silent')
  const end = kind === 'up' ? (until(last) ?? last) : Math.min(last, drained ?? last)
  const result = began === null || end === null ? null : rate(spans, settled(began, end), end)
  if (!result) throw new SpeedError('silent')
  return result
}
