import net from 'node:net'
import tls from 'node:tls'
import type { RouteAccess } from '../core/coreProcess.ts'

export type RouteErrorKind = 'timeout' | 'connect' | 'endpoint' | 'endpoint-tls' | 'aborted'

export class RouteError extends Error {
  kind: RouteErrorKind
  constructor(kind: RouteErrorKind, message: string) {
    super(message)
    this.kind = kind
  }
}

export interface Endpoint {
  url: URL
  host: string
  port: number
  /** Корневые сертификаты для проверки тестовой точки. */
  ca?: string[]
}

export function parseEndpoint(raw: string, method: 'https' | 'wss', ca?: string[]): Endpoint {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new Error('Адрес тестовой точки записан с ошибкой')
  }
  const need = method === 'https' ? 'https:' : 'wss:'
  if (url.protocol !== need) throw new Error(`Адрес тестовой точки должен начинаться с ${need}//`)
  if (url.username || url.password) throw new Error('Логин и пароль в адресе тестовой точки не поддерживаются')
  url.hash = ''
  return { url, host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 443), ca }
}

/** Адрес для показа: без параметров запроса, в них может оказаться чужой токен. */
export const publicEndpoint = (url: URL) => `${url.protocol}//${url.host}${url.pathname}`

/**
 * TCP к личному входу ядра на loopback, CONNECT через сервер, затем TLS с тестовой точкой.
 * Прямого соединения с тестовой точкой здесь нет: при любой ошибке бросаем исключение.
 */
export function openTunnel(access: RouteAccess, endpoint: Endpoint, timeoutMs: number, signal: AbortSignal): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new RouteError('aborted', 'Отменено'))
    const raw = net.connect({ host: access.host, port: access.port })
    let secure: tls.TLSSocket | null = null
    let settled = false

    const finish = (err: RouteError | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (err) {
        secure?.destroy()
        raw.destroy()
        reject(err)
      } else {
        resolve(secure!)
      }
    }
    const onAbort = () => finish(new RouteError('aborted', 'Отменено'))
    const timer = setTimeout(() => finish(new RouteError('timeout', 'Нет ответа за отведённое время')), timeoutMs)
    signal.addEventListener('abort', onAbort, { once: true })

    raw.setNoDelay(true)
    raw.on('error', () => finish(new RouteError('connect', 'Соединение через сервер оборвалось')))
    raw.on('close', () => finish(new RouteError('connect', 'Соединение через сервер закрыто')))

    raw.once('connect', () => {
      const target = `${endpoint.host.includes(':') ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`
      const auth = Buffer.from(`${access.user}:${access.pass}`).toString('base64')
      raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`)
    })

    let head = Buffer.alloc(0)
    const onHead = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf('\r\n\r\n')
      if (end < 0) {
        if (head.length > 16384) finish(new RouteError('connect', 'Неожиданный ответ локального входа'))
        return
      }
      raw.off('data', onHead)
      raw.pause()
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head.toString('latin1', 0, end))?.[1])
      if (status !== 200) return finish(new RouteError('connect', 'Локальный вход отклонил запрос'))
      const extra = head.subarray(end + 4)
      if (extra.length) raw.unshift(extra)
      secure = tls.connect({
        socket: raw,
        servername: net.isIP(endpoint.host) ? undefined : endpoint.host,
        host: endpoint.host,
        ALPNProtocols: ['http/1.1'],
        rejectUnauthorized: true,
        ...(endpoint.ca ? { ca: endpoint.ca } : {}),
      })
      secure.once('secureConnect', () => finish(null))
      secure.on('error', (e: NodeJS.ErrnoException) => {
        const certificate = /CERT|SELF_SIGNED|ISSUER|ALTNAME|UNABLE_TO/i.test(e.code ?? '')
        finish(
          certificate
            ? new RouteError('endpoint-tls', 'Сертификат тестовой точки не прошёл проверку через этот сервер')
            : new RouteError('connect', 'Соединение через сервер оборвалось'),
        )
      })
      secure.on('close', () => finish(new RouteError('connect', 'Сервер закрыл соединение')))
    }
    raw.on('data', onHead)
  })
}
