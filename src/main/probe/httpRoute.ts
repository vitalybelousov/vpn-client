import type tls from 'node:tls'
import type { ConnectTiming } from '../../shared/types.ts'
import type { RouteAccess } from '../core/coreProcess.ts'
import type { ProbeOutcome, ProbeRoute } from './route.ts'
import { HttpResponseReader } from './httpReader.ts'
import { openTunnel, RouteError, type Endpoint } from './tunnel.ts'

export interface RouteOptions {
  timeoutMs: number
  connectTimeoutMs: number
}

/** HTTPS keep-alive: одно TLS-соединение, запросы строго по одному. */
export class HttpRoute implements ProbeRoute {
  #access: RouteAccess
  #endpoint: Endpoint
  #opts: RouteOptions
  #socket: tls.TLSSocket | null = null
  #busy = false
  #request: string

  constructor(access: RouteAccess, endpoint: Endpoint, opts: RouteOptions) {
    this.#access = access
    this.#endpoint = endpoint
    this.#opts = opts
    const { url } = endpoint
    this.#request =
      `GET ${url.pathname}${url.search} HTTP/1.1\r\n` +
      `Host: ${url.host}\r\n` +
      'User-Agent: Tonnel/0.1\r\n' +
      'Accept: */*\r\n' +
      'Accept-Encoding: identity\r\n' +
      'Cache-Control: no-cache, no-store\r\n' +
      'Pragma: no-cache\r\n' +
      'Connection: keep-alive\r\n\r\n'
  }

  get ready() {
    return this.#socket !== null && !this.#socket.destroyed && this.#socket.writable && !this.#busy
  }

  async connect(signal: AbortSignal): Promise<ConnectTiming> {
    this.close()
    const t0 = performance.now()
    const socket = await openTunnel(this.#access, this.#endpoint, this.#opts.connectTimeoutMs, signal)
    const connectMs = performance.now() - t0
    socket.on('error', () => {})
    socket.on('close', () => {
      if (this.#socket === socket) this.#socket = null
    })
    // Сервер закрыл свою половину (keep-alive истёк): соединение больше не годится.
    socket.on('end', () => {
      if (this.#socket === socket && !this.#busy) this.close()
    })
    this.#socket = socket
    const warm = await this.probe(signal)
    if (warm.cancelled) throw new RouteError('aborted', 'Отменено')
    if (warm.status === 'endpoint') {
      this.close()
      const e = new RouteError('endpoint', warm.detail ?? 'Неожиданный ответ тестовой точки')
      throw Object.assign(e, { code: warm.code })
    }
    if (warm.status !== 'ok') {
      this.close()
      throw new RouteError(warm.status === 'timeout' ? 'timeout' : 'connect', 'Прогревочный запрос не прошёл')
    }
    return { connectMs, warmupMs: warm.ms! }
  }

  probe(signal: AbortSignal): Promise<ProbeOutcome> {
    const socket = this.#socket
    if (!socket || !this.ready) return Promise.resolve({ status: 'error', ms: null, detail: 'Соединение закрыто' })
    if (signal.aborted) return Promise.resolve({ status: 'error', ms: null, cancelled: true })
    this.#busy = true
    return new Promise((resolve) => {
      const reader = new HttpResponseReader()
      const finish = (o: ProbeOutcome, reusable: boolean) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        socket.off('data', onData)
        socket.off('close', onClose)
        this.#busy = false
        // После тайм-аута опоздавший ответ нельзя отличить от следующего, поэтому канал закрываем.
        if (!reusable && this.#socket === socket) this.close()
        resolve(o)
      }
      const onAbort = () => finish({ status: 'error', ms: null, cancelled: true }, false)
      const onClose = () => finish({ status: 'error', ms: null, detail: 'Соединение оборвалось' }, false)
      const onData = (chunk: Buffer) => {
        const now = performance.now()
        const r = reader.push(chunk)
        if (r === 'more') return
        if (r === 'bad') return finish({ status: 'error', ms: null, detail: 'Некорректный ответ' }, false)
        const ok = r.status === 200 || r.status === 204
        finish(
          ok
            ? { status: 'ok', ms: now - t0, code: r.status }
            : { status: 'endpoint', ms: null, code: r.status, detail: `Тестовая точка ответила ${r.status}` },
          r.keepAlive,
        )
      }
      socket.on('data', onData)
      socket.once('close', onClose)
      signal.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => finish({ status: 'timeout', ms: null, detail: 'Тайм-аут' }, false), this.#opts.timeoutMs)
      const t0 = performance.now()
      socket.write(this.#request)
    })
  }

  close() {
    const s = this.#socket
    this.#socket = null
    s?.destroy()
  }
}
