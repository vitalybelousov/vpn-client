import { createHash } from 'node:crypto'
import type { Protocol } from '../../shared/types.ts'
import type { Outbound } from '../core/coreProcess.ts'

/** Разобранный узел. Содержит секреты, живёт только в памяти главного процесса. */
export interface ParsedNode {
  name: string
  protocol: Protocol
  transport: string
  security: string
  outbound: Outbound
  /** Исходная ссылка без изменений. null, если узел пришёл не ссылкой. */
  link: string | null
  warnings: string[]
}

/** Запись нельзя использовать. Сообщение показывается пользователю и не содержит данных узла. */
export class EntryError extends Error {}

export type Transport = 'raw' | 'websocket' | 'httpupgrade' | 'grpc' | 'xhttp' | 'mkcp'

export interface StreamParams {
  transport: Transport
  path?: string
  host?: string
  headers?: Record<string, string>
  /** HTTP-маскировка поверх TCP. */
  httpHeader?: boolean
  serviceName?: string
  authority?: string
  multiMode?: boolean
  xhttpMode?: string
  xhttpExtra?: Record<string, unknown>
  security: 'none' | 'tls' | 'reality'
  sni?: string
  fingerprint?: string
  alpn?: string[]
  pinnedCert?: string
  verifyName?: string
  ech?: string
  publicKey?: string
  shortId?: string
  spiderX?: string
  mldsa65?: string
  finalmask?: Record<string, unknown>
}

export const TRANSPORT_LABEL: Record<Transport, string> = {
  raw: 'TCP',
  websocket: 'WebSocket',
  httpupgrade: 'HTTPUpgrade',
  grpc: 'gRPC',
  xhttp: 'XHTTP',
  mkcp: 'mKCP',
}

export function transportFrom(value: string | undefined): Transport {
  switch ((value ?? '').toLowerCase()) {
    case '':
    case 'tcp':
    case 'raw':
      return 'raw'
    case 'ws':
    case 'websocket':
      return 'websocket'
    case 'httpupgrade':
      return 'httpupgrade'
    case 'grpc':
    case 'gun':
      return 'grpc'
    case 'xhttp':
    case 'splithttp':
      return 'xhttp'
    case 'kcp':
    case 'mkcp':
      return 'mkcp'
    case 'h2':
    case 'http':
      throw new EntryError('Транспорт HTTP/2 убран из ядра Xray. Провайдеру стоит перейти на XHTTP')
    case 'quic':
      throw new EntryError('Транспорт QUIC убран из ядра Xray')
    default:
      throw new EntryError('Неизвестный транспорт')
  }
}

const clean = <T extends Record<string, unknown>>(o: T): T => {
  for (const k of Object.keys(o)) if (o[k] === undefined || o[k] === '') delete (o as Record<string, unknown>)[k]
  return o
}

export function buildStream(p: StreamParams): Record<string, unknown> {
  const s: Record<string, unknown> = { method: p.transport }
  switch (p.transport) {
    case 'raw':
      if (p.httpHeader) {
        s.rawSettings = {
          header: {
            type: 'http',
            request: clean({
              path: (p.path || '/').split(','),
              headers: p.host ? { Host: p.host.split(',') } : undefined,
            }),
          },
        }
      }
      break
    case 'websocket':
      s.wsSettings = clean({ path: p.path || '/', host: p.host, headers: p.headers })
      break
    case 'httpupgrade':
      s.httpupgradeSettings = clean({ path: p.path || '/', host: p.host, headers: p.headers })
      break
    case 'grpc':
      s.grpcSettings = clean({ serviceName: p.serviceName ?? '', authority: p.authority, multiMode: p.multiMode || undefined })
      break
    case 'xhttp':
      s.xhttpSettings = clean({ path: p.path || '/', host: p.host, mode: p.xhttpMode, headers: p.headers, extra: p.xhttpExtra })
      break
    case 'mkcp':
      s.kcpSettings = {}
      break
  }
  if (p.security === 'tls') {
    s.security = 'tls'
    s.tlsSettings = clean({
      serverName: p.sni,
      fingerprint: p.fingerprint,
      alpn: p.alpn?.length ? p.alpn : undefined,
      pinnedPeerCertSha256: p.pinnedCert,
      verifyPeerCertByName: p.verifyName,
      echConfigList: p.ech,
    })
  } else if (p.security === 'reality') {
    if (!p.publicKey) throw new EntryError('У Reality нет публичного ключа')
    s.security = 'reality'
    s.realitySettings = clean({
      serverName: p.sni,
      fingerprint: p.fingerprint || 'chrome',
      publicKey: p.publicKey,
      shortId: p.shortId,
      spiderX: p.spiderX,
      mldsa65Verify: p.mldsa65,
    })
  }
  if (p.finalmask) s.finalmask = p.finalmask
  return s
}

export const SECURITY_LABEL = { none: 'Без TLS', tls: 'TLS', reality: 'Reality' } as const

/** Ключи, через которые чужая конфигурация могла бы читать или писать файлы и менять сетевые интерфейсы. */
const BLOCKED = new Set(['masterKeyLog', 'certificateFile', 'keyFile', 'certificates', 'sockopt', 'dialerProxy', 'proxySettings', 'sendThrough', 'customSockopt', 'interface', 'mark', 'tproxy', 'allowInsecure'])

/** Копия JSON без запрещённых ключей. Возвращает имена убранных полей. */
export function sanitizeJson(value: unknown, removed: Set<string> = new Set(), depth = 0): unknown {
  if (depth > 12) throw new EntryError('Слишком глубокая вложенность параметров')
  if (Array.isArray(value)) return value.map((v) => sanitizeJson(v, removed, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__') continue
      if (BLOCKED.has(k)) {
        removed.add(k)
        continue
      }
      out[k] = sanitizeJson(v, removed, depth + 1)
    }
    return out
  }
  return value
}

export const INSECURE_WARNING = 'Провайдер просит не проверять сертификат. Приложение проверяет его всегда, поэтому сервер может не подключиться'

export function checkPort(value: unknown): number {
  const text = String(value ?? '').trim()
  const port = /^\d{1,5}$/.test(text) ? Number(text) : 0
  if (port < 1 || port > 65535) throw new EntryError('Некорректный порт')
  return port
}

export function checkServer(value: unknown): string {
  const host = String(value ?? '').trim().replace(/^\[|\]$/g, '')
  if (!host || /[\s/@#?]/.test(host)) throw new EntryError('Некорректный адрес сервера')
  return host
}

/** Провайдеры иногда передают текстом «узел» с нулевым адресом: это сообщение, а не сервер. */
export function isPlaceholder(host: string, port: number, allowLoopback: boolean): boolean {
  if (host === '0.0.0.0' || host === '::' || port === 1) return true
  return !allowLoopback && (host === 'localhost' || host === '::1' || host.startsWith('127.'))
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`
  }
  return JSON.stringify(v) ?? 'null'
}

/**
 * Отпечаток без маскировочных полей Reality. Некоторые панели выбирают их случайно при каждой загрузке,
 * и без этого один и тот же сервер каждый раз выглядел бы новым.
 */
export function kinOf(o: Outbound): string {
  const copy = structuredClone(o) as { streamSettings?: { realitySettings?: Record<string, unknown> } }
  const r = copy.streamSettings?.realitySettings
  for (const k of ['serverName', 'shortId', 'spiderX']) if (r) delete r[k]
  return fingerprintOf(copy as Outbound)
}

/** Отпечаток всех параметров подключения. Имя в него не входит. */
export const fingerprintOf = (o: Outbound) => createHash('sha256').update(canonical(o)).digest('hex')
