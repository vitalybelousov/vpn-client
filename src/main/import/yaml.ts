import { parseDocument } from 'yaml'
import type { Protocol } from '../../shared/types.ts'
import {
  buildStream, checkPort, checkServer, EntryError, INSECURE_WARNING, sanitizeJson, SECURITY_LABEL, TRANSPORT_LABEL, transportFrom,
  type ParsedNode, type StreamParams,
} from './node.ts'
import { buildHysteria2, SS_METHODS } from './links.ts'

type Raw = Record<string, unknown>

const isObj = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown) => (v === undefined || v === null || typeof v === 'object' ? undefined : String(v))
const obj = (v: unknown): Raw => (isObj(v) ? v : {})
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : str(v) ? [str(v)!] : undefined)

/** Достаёт только массив proxies. Правила, порты, провайдеры и остальное содержимое файла не читаются. */
export function extractYamlProxies(text: string): unknown[] | null {
  const doc = parseDocument(text, { schema: 'core', uniqueKeys: false, logLevel: 'silent' })
  if (doc.errors.length && !/^proxies\s*:/m.test(text)) return null
  let data: unknown
  try {
    data = doc.toJS({ maxAliasCount: 200 })
  } catch {
    return null
  }
  return isObj(data) && Array.isArray(data.proxies) ? data.proxies : null
}

const camel = (k: string) => k.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase())
const XHTTP_BASE = new Set(['path', 'host', 'mode', 'headers', 'download-settings', 'reuse-settings'])

function xhttpExtra(x: Raw): Raw | undefined {
  if (x['download-settings']) throw new EntryError('XHTTP с отдельным каналом загрузки из YAML не поддерживается. Импортируйте этот сервер ссылкой')
  const extra: Raw = {}
  for (const [k, v] of Object.entries(x)) {
    if (XHTTP_BASE.has(k)) continue
    // В ядре Xray это поле называется иначе.
    extra[k === 'no-grpc-header' ? 'noGRPCHeader' : k === 'uplink-http-method' ? 'uplinkHTTPMethod' : camel(k)] = v
  }
  const reuse = obj(x['reuse-settings'])
  if (Object.keys(reuse).length) extra.xmux = Object.fromEntries(Object.entries(reuse).map(([k, v]) => [camel(k), v]))
  return Object.keys(extra).length ? (sanitizeJson(extra) as Raw) : undefined
}

function streamFromYaml(p: Raw, forceTls: boolean, warnings: string[]): StreamParams {
  const network = str(p.network)?.toLowerCase()
  const ws = obj(p['ws-opts'])
  const httpHeader = network === 'http'
  let transport = httpHeader ? ('raw' as const) : transportFrom(network)
  if (transport === 'websocket' && ws['v2ray-http-upgrade'] === true) transport = 'httpupgrade'
  const reality = obj(p['reality-opts'])
  const security = reality['public-key'] ? 'reality' : forceTls || p.tls === true ? 'tls' : 'none'
  if (p['skip-cert-verify'] === true && !p.fingerprint) warnings.push(INSECURE_WARNING)
  const out: StreamParams = {
    transport,
    security,
    sni: str(p.servername) ?? str(p.sni),
    fingerprint: str(p['client-fingerprint']),
    alpn: list(p.alpn),
    pinnedCert: str(p.fingerprint)?.replace(/:/g, '').toLowerCase(),
    verifyName: str(p['name-cert-verify']),
    publicKey: str(reality['public-key']),
    shortId: str(reality['short-id']),
    spiderX: str(reality['spider-x']),
  }
  const ech = obj(p['ech-opts'])
  if (ech.enable === true) {
    if (str(ech.config)) out.ech = str(ech.config)
    else throw new EntryError('ECH без ключа в YAML не поддерживается')
  }
  if (transport === 'websocket' || transport === 'httpupgrade') {
    const headers = { ...obj(ws.headers) }
    const hostKey = Object.keys(headers).find((k) => k.toLowerCase() === 'host')
    if (hostKey) {
      out.host = str(headers[hostKey])
      delete headers[hostKey]
    }
    if (Object.keys(headers).length) out.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, String(v)]))
    out.path = str(ws.path) ?? '/'
    const early = Number(ws['max-early-data'])
    if (early > 0 && !/[?&]ed=/.test(out.path)) out.path += `${out.path.includes('?') ? '&' : '?'}ed=${early}`
  } else if (transport === 'grpc') {
    const g = obj(p['grpc-opts'])
    out.serviceName = str(g['grpc-service-name'])
    out.authority = str(g.authority)
  } else if (transport === 'xhttp') {
    const x = obj(p['xhttp-opts'])
    out.path = str(x.path)
    out.host = str(x.host)
    out.xhttpMode = str(x.mode)
    if (isObj(x.headers)) out.headers = Object.fromEntries(Object.entries(x.headers).map(([k, v]) => [k, String(v)]))
    out.xhttpExtra = xhttpExtra(x)
  } else if (httpHeader) {
    const h = obj(p['http-opts'])
    out.httpHeader = true
    out.path = list(h.path)?.join(',')
    out.host = list(obj(h.headers).Host ?? obj(h.headers).host)?.join(',')
  } else if (transport === 'mkcp') {
    throw new EntryError('mKCP из YAML не поддерживается')
  }
  if (isObj(p.smux) && p.smux.enabled === true) warnings.push('Мультиплексирование smux не применяется: замер идёт обычным соединением')
  return out
}

const COMMON = new Set(['name', 'type', 'server', 'port', 'udp', 'tfo', 'mptcp', 'ip-version', 'uuid', 'password', 'cipher', 'alterId', 'flow', 'encryption', 'network', 'tls', 'sni', 'servername', 'client-fingerprint', 'fingerprint', 'name-cert-verify', 'alpn', 'skip-cert-verify', 'reality-opts', 'ech-opts', 'ws-opts', 'grpc-opts', 'xhttp-opts', 'http-opts', 'h2-opts', 'smux', 'packet-encoding', 'xudp', 'packet-addr', 'global-padding', 'authenticated-length', 'plugin', 'plugin-opts', 'udp-over-tcp', 'udp-over-tcp-version', 'ports', 'hop-interval', 'up', 'down', 'obfs', 'obfs-password', 'obfs-min-packet-size', 'obfs-max-packet-size', 'dialer-proxy', 'interface-name', 'routing-mark', 'auth', 'fast-open', 'bbr-profile', 'cwnd'])

export function parseYamlProxy(raw: unknown): ParsedNode {
  if (!isObj(raw)) throw new EntryError('Повреждённая запись')
  const p = raw
  const type = str(p.type)?.toLowerCase()
  if (p['dialer-proxy']) throw new EntryError('Сервер работает через цепочку прокси, её нельзя проверить отдельно')
  const warnings: string[] = []
  const unknown = Object.keys(p).filter((k) => !COMMON.has(k) && /^[\w-]{1,40}$/.test(k))
  if (unknown.length) warnings.push(`Поля YAML не использованы: ${unknown.join(', ')}`)
  const name = str(p.name)?.trim() ?? ''
  const make = (protocol: Protocol, settings: Raw, stream: StreamParams): ParsedNode => ({
    name,
    protocol,
    transport: TRANSPORT_LABEL[stream.transport],
    security: SECURITY_LABEL[stream.security],
    outbound: { protocol, settings, streamSettings: buildStream(stream) },
    // Узел из YAML не был ссылкой. Обратное преобразование теряет параметры, поэтому ссылки нет.
    link: null,
    warnings,
  })
  const address = () => ({ address: checkServer(p.server), port: checkPort(p.port) })
  switch (type) {
    case 'vless': {
      if (!str(p.uuid)) throw new EntryError('Нет идентификатора пользователя')
      const flow = str(p.flow)
      return make('vless', { ...address(), id: str(p.uuid), encryption: str(p.encryption) || 'none', ...(flow ? { flow } : {}) }, streamFromYaml(p, false, warnings))
    }
    case 'vmess': {
      if (!str(p.uuid)) throw new EntryError('Нет идентификатора пользователя')
      if (Number(p.alterId ?? 0) > 0) warnings.push('Старый режим VMess с alterId ядро не поддерживает, соединение может не открыться')
      return make('vmess', { ...address(), id: str(p.uuid), security: str(p.cipher) || 'auto' }, streamFromYaml(p, false, warnings))
    }
    case 'trojan':
      if (!str(p.password)) throw new EntryError('Нет пароля')
      return make('trojan', { ...address(), password: str(p.password) }, streamFromYaml(p, true, warnings))
    case 'ss': {
      const method = str(p.cipher)?.toLowerCase() ?? ''
      if (!SS_METHODS.has(method)) throw new EntryError('Ядро не поддерживает этот метод шифрования')
      if (p.plugin) throw new EntryError('Плагины Shadowsocks не поддерживаются')
      return make('shadowsocks', { ...address(), method, password: str(p.password) ?? '' }, { transport: 'raw', security: 'none' })
    }
    case 'hysteria2': {
      if (p['skip-cert-verify'] === true && !p.fingerprint) warnings.push(INSECURE_WARNING)
      const ports = str(p.ports)
      const min = str(p['obfs-min-packet-size'])
      const max = str(p['obfs-max-packet-size'])
      const outbound = buildHysteria2({
        server: checkServer(p.server),
        port: checkPort(p.port ?? /^\d+/.exec(ports ?? '')?.[0]),
        hopPorts: ports,
        hopInterval: parseInt(str(p['hop-interval']) ?? '', 10) || undefined,
        auth: str(p.password) ?? str(p.auth) ?? '',
        sni: str(p.sni),
        pin: str(p.fingerprint),
        verifyName: str(p['name-cert-verify']),
        alpn: list(p.alpn),
        obfs: str(p.obfs),
        obfsPassword: str(p['obfs-password']),
        obfsPacketSize: min && max ? `${min}-${max}` : undefined,
      })
      return { name, protocol: 'hysteria2', transport: 'QUIC', security: 'TLS', outbound, link: null, warnings }
    }
    default:
      throw new EntryError(type ? `Тип «${type.slice(0, 24)}» не поддерживается` : 'Не указан тип сервера')
  }
}
