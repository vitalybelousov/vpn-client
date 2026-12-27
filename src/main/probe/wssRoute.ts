import { randomBytes } from 'node:crypto'
import WebSocket from 'ws'
import type { ConnectTiming } from '../../shared/types.ts'
import type { RouteAccess } from '../core/coreProcess.ts'
import type { RouteOptions } from './httpRoute.ts'
import type { ProbeOutcome, ProbeRoute } from './route.ts'
import { openTunnel, RouteError, type Endpoint } from './tunnel.ts'

/** Столько тайм-аутов подряд терпим на одном канале, прежде чем открыть новый. */
const MAX_SILENT = 3

/** Постоянный WSS-канал и короткие Ping/Pong. Ответ сопоставляется с пробой по случайному идентификатору. */
export class WssRoute implements ProbeRoute {
  #access: RouteAccess
  #endpoint: Endpoint
  #opts: RouteOptions
  #ws: WebSocket | null = null
  #pending: { id: string; done: (now: number) => void } | null = null
  #silent = 0
  /** Ответы, пришедшие после тайм-аута своей пробы. */
  latePongs = 0

  constructor(access: RouteAccess, endpoint: Endpoint, opts: RouteOptions) {
    this.#access = access
    this.#endpoint = endpoint
    this.#opts = opts
  }

  get ready() {
    return this.#ws?.readyState === WebSocket.OPEN && this.#pending === null
  }

  async connect(signal: AbortSignal): Promise<ConnectTiming> {
    this.close()
    const t0 = performance.now()
    const socket = await openTunnel(this.#access, this.#endpoint, this.#opts.connectTimeoutMs, signal)
    const left = Math.max(500, this.#opts.connectTimeoutMs - (performance.now() - t0))
    const ws = new WebSocket(this.#endpoint.url, {
      createConnection: () => socket,
      perMessageDeflate: false,
      handshakeTimeout: left,
      maxPayload: 64 * 1024,
      headers: { 'User-Agent': 'Tonnel/0.1' },
    } as WebSocket.ClientOptions)
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => fail(new RouteError('aborted', 'Отменено'))
      const fail = (e: RouteError) => {
        signal.removeEventListener('abort', onAbort)
        ws.on('error', () => {})
        ws.terminate()
        socket.destroy()
        reject(e)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      ws.once('open', () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      })
      ws.once('unexpected-response', (_req, res) => {
        res.resume()
        fail(Object.assign(new RouteError('endpoint', `Тестовая точка ответила ${res.statusCode}`), { code: res.statusCode }))
      })
      ws.once('error', () => fail(new RouteError('connect', 'WSS-канал не открылся')))
    })
    const connectMs = performance.now() - t0
    ws.on('error', () => {})
    ws.on('pong', (data) => {
      const now = performance.now()
      if (this.#pending && data.toString('latin1') === this.#pending.id) this.#pending.done(now)
      else this.latePongs++
    })
    ws.on('close', () => {
      if (this.#ws === ws) this.#ws = null
    })
    this.#ws = ws
    this.#silent = 0
    const warm = await this.probe(signal)
    if (warm.cancelled) throw new RouteError('aborted', 'Отменено')
    if (warm.status !== 'ok') {
      this.close()
      throw new RouteError(warm.status === 'timeout' ? 'timeout' : 'connect', 'Прогревочный Ping остался без ответа')
    }
    return { connectMs, warmupMs: warm.ms! }
  }

  probe(signal: AbortSignal): Promise<ProbeOutcome> {
    const ws = this.#ws
    if (!ws || !this.ready) return Promise.resolve({ status: 'error', ms: null, detail: 'Соединение закрыто' })
    if (signal.aborted) return Promise.resolve({ status: 'error', ms: null, cancelled: true })
    return new Promise((resolve) => {
      const id = randomBytes(8).toString('hex')
      const finish = (o: ProbeOutcome) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        ws.off('close', onClose)
        this.#pending = null
        resolve(o)
      }
      const onAbort = () => {
        finish({ status: 'error', ms: null, cancelled: true })
        this.close()
      }
      const onClose = () => finish({ status: 'error', ms: null, detail: 'Соединение оборвалось' })
      const timer = setTimeout(() => {
        finish({ status: 'timeout', ms: null, detail: 'Тайм-аут' })
        if (++this.#silent >= MAX_SILENT) this.close()
      }, this.#opts.timeoutMs)
      ws.once('close', onClose)
      signal.addEventListener('abort', onAbort, { once: true })
      const t0 = performance.now()
      this.#pending = {
        id,
        done: (now) => {
          this.#silent = 0
          finish({ status: 'ok', ms: now - t0 })
        },
      }
      ws.ping(Buffer.from(id, 'latin1'))
    })
  }

  close() {
    const ws = this.#ws
    this.#ws = null
    if (ws) {
      ws.on('error', () => {})
      ws.terminate()
    }
  }
}
