import type { Protocol } from '../../shared/types.ts'
import { checkPort, checkServer, EntryError, sanitizeJson, SECURITY_LABEL, TRANSPORT_LABEL, transportFrom, type ParsedNode } from './node.ts'

type Raw = Record<string, unknown>
const isObj = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)

const PROTOCOLS: Record<string, Protocol> = { vless: 'vless', vmess: 'vmess', trojan: 'trojan', shadowsocks: 'shadowsocks', hysteria: 'hysteria2' }
const SERVICE = new Set(['freedom', 'blackhole', 'dns', 'loopback'])

export type JsonKind = 'xray' | 'sing-box' | 'unknown'

export function detectJson(data: unknown): JsonKind {
  const first = Array.isArray(data) ? data[0] : data
  if (!isObj(first) || !Array.isArray(first.outbounds)) return 'unknown'
  const o = first.outbounds.find(isObj)
  if (o && typeof o.protocol === 'string') return 'xray'
  if (o && typeof o.type === 'string') return 'sing-box'
  return 'unknown'
}

/**
 * Готовая конфигурация Xray: часть панелей отдаёт её вместо ссылок.
 * Берём единственный выход на сервер. Маршрутизация, входы и DNS из файла не применяются.
 */
export function parseXrayConfig(raw: unknown): ParsedNode {
  if (!isObj(raw) || !Array.isArray(raw.outbounds)) throw new EntryError('Повреждённая запись')
  const proxies = raw.outbounds.filter(isObj).filter((o) => !SERVICE.has(String(o.protocol)))
  if (proxies.length === 0) throw new EntryError('В конфигурации нет сервера')
  if (proxies.length > 1) throw new EntryError('Балансировщик или цепочка серверов: их нельзя проверить как один сервер')
  const src = proxies[0]!
  const protocol = PROTOCOLS[String(src.protocol)]
  if (!protocol) throw new EntryError('Протокол в конфигурации не поддерживается')
  const stream = isObj(src.streamSettings) ? src.streamSettings : {}
  if (src.proxySettings || (isObj(stream.sockopt) && stream.sockopt.dialerProxy)) throw new EntryError('Сервер работает через цепочку прокси, её нельзя проверить отдельно')
  const settings = isObj(src.settings) ? src.settings : {}
  const target = [settings.vnext, settings.servers].flatMap((v) => (Array.isArray(v) ? v : [])).find(isObj) ?? settings
  checkServer(target.address)
  checkPort(target.port)
  const removed = new Set<string>()
  const safeStream = sanitizeJson(stream, removed) as Raw
  removed.delete('sockopt')
  const securityText = String(stream.security ?? 'none')
  const security = securityText === 'tls' || securityText === 'reality' ? securityText : 'none'
  const method = String(stream.method ?? stream.network ?? 'raw')
  const name = typeof raw.remarks === 'string' ? raw.remarks.trim() : ''
  return {
    name,
    protocol,
    transport: protocol === 'hysteria2' ? 'QUIC' : TRANSPORT_LABEL[transportFrom(method)],
    security: SECURITY_LABEL[security],
    outbound: { protocol: String(src.protocol), settings: sanitizeJson(settings) as Raw, streamSettings: safeStream },
    link: null,
    warnings: removed.size ? [`Из конфигурации убраны поля, которые нельзя брать из подписки: ${[...removed].join(', ')}`] : [],
  }
}

export const serverOf = (n: ParsedNode): { host: string; port: number } => {
  const s = n.outbound.settings as Raw
  const t = ([s.vnext, s.servers].flatMap((v) => (Array.isArray(v) ? v : [])).find(isObj) ?? s) as Raw
  return { host: String(t.address ?? ''), port: Number(t.port ?? 0) }
}
