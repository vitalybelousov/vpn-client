import { HttpRoute } from '../probe/httpRoute.ts'
import { openTunnel, RouteError, type Endpoint } from '../probe/tunnel.ts'
import type { RouteAccess } from '../core/coreProcess.ts'
import type { Sample } from './advice.ts'

const TIMING = { timeoutMs: 2500, connectTimeoutMs: 3000 }

export interface CheckResult {
  ms: number | null
  /** Первая попытка не удалась, помогло только новое соединение. */
  retried: boolean
}

/** Следит за одним сервером по постоянному соединению: одна проверка — сотня байт, а не новое рукопожатие. */
export class Watch {
  #route: HttpRoute
  #signal: AbortSignal
  #busy: Promise<CheckResult> | null = null
  last: CheckResult | null = null
  /** Последние проверки: по ним видно, ровно ли сервер работает. */
  history: Sample[] = []

  constructor(access: RouteAccess, endpoint: Endpoint, signal: AbortSignal) {
    this.#route = new HttpRoute(access, endpoint, TIMING)
    this.#signal = signal
    signal.addEventListener('abort', () => this.#route.close(), { once: true })
  }

  check(): Promise<CheckResult> {
    const t = Date.now()
    return (this.#busy ??= this.#once().then((r) => {
      this.last = r
      this.history = [...this.history, { t, ms: r.ms, shaky: r.retried }].slice(-120)
      return r
    }).finally(() => (this.#busy = null)))
  }

  async #once(): Promise<CheckResult> {
    let retried = false
    if (this.#route.ready) {
      const p = await this.#route.probe(this.#signal)
      if (p.status === 'ok') return { ms: p.ms, retried }
      // Точка могла закрыть старое соединение сама. Это не сбой сервера, поэтому судим по новому.
      retried = p.status === 'timeout'
    }
    try {
      const t = await this.#route.connect(this.#signal)
      return { ms: t.warmupMs, retried }
    } catch {
      return { ms: null, retried: true }
    }
  }
}

/**
 * Есть ли интернет мимо VPN: достаточно одного ответившего адреса. Адреса заданы числами,
 * потому что имена в этот момент спросить не у кого: DNS системы ведёт в туннель.
 */
export async function reachable(access: RouteAccess, endpoints: Endpoint[], signal: AbortSignal): Promise<boolean> {
  const tries = endpoints.map(async (e) => {
    try {
      ;(await openTunnel(access, e, 2500, signal)).destroy()
    } catch (x) {
      // Ответил кто-то с другим сертификатом. Доверять ему нельзя, но связь точно есть.
      if (!(x instanceof RouteError && x.kind === 'endpoint-tls')) throw x
    }
  })
  return Promise.any(tries).then(() => true, () => false)
}

/** Короткий GET через сервер. Возвращает тело ответа или null. */
export async function fetchThrough(access: RouteAccess, endpoint: Endpoint, signal: AbortSignal): Promise<string | null> {
  try {
    const s = await openTunnel(access, endpoint, 6000, signal)
    return await new Promise((resolve) => {
      let text = ''
      const done = () => {
        clearTimeout(timer)
        s.destroy()
        resolve(/^HTTP\/1\.1 200/.test(text) ? text.slice(text.indexOf('\r\n\r\n') + 4) : null)
      }
      const timer = setTimeout(done, 5000)
      s.on('data', (b: Buffer) => {
        text += b.toString('latin1')
        if (text.length > 20_000) done()
      })
      s.on('error', done)
      s.on('close', done)
      s.write(`GET ${endpoint.url.pathname} HTTP/1.1\r\nHost: ${endpoint.url.host}\r\nUser-Agent: Tonnel/0.1\r\nConnection: close\r\n\r\n`)
    })
  } catch {
    return null
  }
}
