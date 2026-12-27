import type { Protocol } from '../../shared/types.ts'
import {
  buildStream, checkPort, checkServer, EntryError, INSECURE_WARNING, sanitizeJson, SECURITY_LABEL,
  transportFrom, TRANSPORT_LABEL, type ParsedNode, type StreamParams,
} from './node.ts'

interface Uri {
  user: string
  host: string
  port: string
  query: Map<string, string>
  name: string
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

export function decodeBase64(text: string): string | null {
  const t = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
  if (!t || !/^[A-Za-z0-9+/]+$/.test(t) || t.length % 4 === 1) return null
  return Buffer.from(t, 'base64').toString('utf8')
}

/** Свой разбор вместо new URL: в ссылках встречаются диапазоны портов, IPv6 и неэкранированные символы. */
function splitUri(link: string): Uri {
  let rest = link.slice(link.indexOf('://') + 3)
  let name = ''
  const hash = rest.indexOf('#')
  if (hash >= 0) {
    name = decode(rest.slice(hash + 1)).trim()
    rest = rest.slice(0, hash)
  }
  const query = new Map<string, string>()
  const q = rest.indexOf('?')
  if (q >= 0) {
    for (const pair of rest.slice(q + 1).split('&')) {
      if (!pair) continue
      const eq = pair.indexOf('=')
      const key = decode(eq < 0 ? pair : pair.slice(0, eq))
      if (!query.has(key)) query.set(key, eq < 0 ? '' : decode(pair.slice(eq + 1)))
    }
    rest = rest.slice(0, q)
  }
  rest = rest.replace(/\/+$/, '')
  const at = rest.lastIndexOf('@')
  const user = at >= 0 ? rest.slice(0, at) : ''
  const hostport = at >= 0 ? rest.slice(at + 1) : rest
  const m = /^(\[[^\]]+\]|[^:]*)(?::(.*))?$/.exec(hostport)
  return { user, host: m?.[1] ?? '', port: m?.[2] ?? '', query, name }
}

const truthy = (v: string | undefined) => v === '1' || v?.toLowerCase() === 'true'

const STREAM_KEYS = new Set(['type', 'security', 'path', 'host', 'headerType', 'serviceName', 'authority', 'mode', 'extra', 'fm', 'fp', 'sni', 'peer', 'alpn', 'ech', 'pcs', 'vcn', 'pbk', 'sid', 'spx', 'pqv', 'allowInsecure', 'insecure', 'allow_insecure', 'seed', 'mtu', 'tti', 'encryption', 'flow', 'packetEncoding', 'udp', 'tfo', 'remarks'])

function parseJsonParam(text: string, what: string, warnings: string[]): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new EntryError(`Повреждён параметр ${what}`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new EntryError(`Повреждён параметр ${what}`)
  const removed = new Set<string>()
  const safe = sanitizeJson(value, removed) as Record<string, unknown>
  if (removed.size) warnings.push(`Из параметра ${what} убраны поля, которые нельзя брать из подписки: ${[...removed].join(', ')}`)
  return safe
}

function streamFromQuery(q: Map<string, string>, defaultSecurity: 'none' | 'tls', warnings: string[]): StreamParams {
  const transport = transportFrom(q.get('type'))
  const securityText = (q.get('security') || defaultSecurity).toLowerCase()
  if (securityText !== 'none' && securityText !== 'tls' && securityText !== 'reality') throw new EntryError('Неподдерживаемый тип защиты соединения')
  const headerType = q.get('headerType') ?? ''
  if (transport === 'mkcp' && (q.get('seed') || (headerType && headerType !== 'none')) && !q.get('fm')) {
    throw new EntryError('mKCP со старыми параметрами seed и headerType ядро больше не поддерживает')
  }
  if (['allowInsecure', 'insecure', 'allow_insecure'].some((k) => truthy(q.get(k)))) warnings.push(INSECURE_WARNING)
  const unknown = [...q.keys()].filter((k) => !STREAM_KEYS.has(k) && /^[\w-]{1,32}$/.test(k))
  if (unknown.length) warnings.push(`Нераспознанные параметры ссылки: ${unknown.join(', ')}`)
  const security = securityText
  return {
    transport,
    security,
    path: q.get('path'),
    host: q.get('host'),
    httpHeader: transport === 'raw' && headerType === 'http',
    serviceName: q.get('serviceName') ?? (transport === 'grpc' ? q.get('path') : undefined),
    authority: q.get('authority'),
    multiMode: transport === 'grpc' && q.get('mode') === 'multi',
    xhttpMode: transport === 'xhttp' ? q.get('mode') : undefined,
    xhttpExtra: transport === 'xhttp' && q.get('extra') ? parseJsonParam(q.get('extra')!, 'extra', warnings) : undefined,
    sni: q.get('sni') || q.get('peer') || undefined,
    fingerprint: q.get('fp'),
    alpn: q.get('alpn')?.split(',').map((s) => s.trim()).filter(Boolean),
    pinnedCert: q.get('pcs')?.replace(/:/g, ''),
    verifyName: q.get('vcn'),
    ech: q.get('ech'),
    publicKey: q.get('pbk'),
    shortId: q.get('sid'),
    spiderX: q.get('spx'),
    mldsa65: q.get('pqv'),
    finalmask: q.get('fm') ? parseJsonParam(q.get('fm')!, 'fm', warnings) : undefined,
  }
}

function make(protocol: Protocol, name: string, settings: Record<string, unknown>, stream: StreamParams, link: string, warnings: string[]): ParsedNode {
  return {
    name,
    protocol,
    transport: TRANSPORT_LABEL[stream.transport],
    security: SECURITY_LABEL[stream.security],
    outbound: { protocol, settings, streamSettings: buildStream(stream) },
    link,
    warnings,
  }
}

function parseVless(link: string): ParsedNode {
  const u = splitUri(link)
  const warnings: string[] = []
  const id = decode(u.user)
  if (!id) throw new EntryError('В ссылке нет идентификатора пользователя')
  const stream = streamFromQuery(u.query, 'none', warnings)
  const flow = u.query.get('flow')
  return make('vless', u.name, {
    address: checkServer(u.host),
    port: checkPort(u.port),
    id,
    encryption: u.query.get('encryption') || 'none',
    ...(flow && flow !== 'none' ? { flow } : {}),
  }, stream, link, warnings)
}

function parseTrojan(link: string): ParsedNode {
  const u = splitUri(link)
  const warnings: string[] = []
  const password = decode(u.user)
  if (!password) throw new EntryError('В ссылке нет пароля')
  const stream = streamFromQuery(u.query, 'tls', warnings)
  return make('trojan', u.name, { address: checkServer(u.host), port: checkPort(u.port), password }, stream, link, warnings)
}

function parseVmess(link: string): ParsedNode {
  const warnings: string[] = []
  const body = link.slice('vmess://'.length)
  const text = decodeBase64(body.split('#')[0]!)
  if (!text || !text.trimStart().startsWith('{')) {
    const u = splitUri(link)
    if (!u.user) throw new EntryError('Повреждённая ссылка VMess')
    const stream = streamFromQuery(u.query, 'none', warnings)
    return make('vmess', u.name, { address: checkServer(u.host), port: checkPort(u.port), id: decode(u.user), security: u.query.get('encryption') || 'auto' }, stream, link, warnings)
  }
  let j: Record<string, unknown>
  try {
    j = JSON.parse(text)
  } catch {
    throw new EntryError('Повреждённая ссылка VMess')
  }
  const str = (k: string) => (j[k] === undefined || j[k] === null ? undefined : String(j[k]))
  if (!str('id')) throw new EntryError('В ссылке нет идентификатора пользователя')
  if (Number(str('aid') ?? 0) > 0) warnings.push('Старый режим VMess с alterId ядро не поддерживает, соединение может не открыться')
  // Переводим поля формата v2rayN в те же имена, что у обычных ссылок.
  const q = new Map<string, string>()
  const put = (k: string, v: string | undefined) => v && q.set(k, v)
  const net = str('net')
  const type = str('type')
  put('type', net)
  put('path', str('path'))
  put('host', str('host'))
  put('security', str('tls') && str('tls') !== 'none' ? str('tls') : 'none')
  for (const k of ['sni', 'alpn', 'fp', 'pcs', 'vcn', 'ech', 'pbk', 'sid', 'spx', 'pqv', 'extra', 'fm', 'authority', 'allowInsecure', 'insecure']) put(k, str(k))
  if (net === 'grpc') put('mode', type)
  else if (net === 'xhttp' || net === 'splithttp') put('mode', str('mode') ?? (type !== 'none' ? type : undefined))
  else put('headerType', type)
  const stream = streamFromQuery(q, 'none', warnings)
  return make('vmess', str('ps')?.trim() ?? '', {
    address: checkServer(str('add')),
    port: checkPort(str('port')),
    id: str('id')!,
    security: str('scy') || 'auto',
  }, stream, link, warnings)
}

export const SS_METHODS = new Set(['aes-128-gcm', 'aes-256-gcm', 'chacha20-poly1305', 'chacha20-ietf-poly1305', 'xchacha20-poly1305', 'xchacha20-ietf-poly1305', '2022-blake3-aes-128-gcm', '2022-blake3-aes-256-gcm', '2022-blake3-chacha20-poly1305', 'none', 'plain'])

function parseShadowsocks(link: string): ParsedNode {
  const warnings: string[] = []
  let u = splitUri(link)
  let cred: string
  if (!u.user) {
    // Старый вид: вся часть до # закодирована целиком.
    const whole = decodeBase64(u.host + (u.port ? `:${u.port}` : ''))
    if (!whole || !whole.includes('@')) throw new EntryError('Повреждённая ссылка Shadowsocks')
    const name = u.name
    u = { ...splitUri(`ss://${whole}`), name }
    cred = u.user
  } else {
    const plain = decode(u.user)
    cred = plain.includes(':') ? plain : (decodeBase64(plain) ?? '')
  }
  const colon = cred.indexOf(':')
  if (colon < 1) throw new EntryError('Повреждённая ссылка Shadowsocks')
  const method = cred.slice(0, colon).toLowerCase()
  if (!SS_METHODS.has(method)) throw new EntryError('Ядро не поддерживает этот метод шифрования')
  const plugin = u.query.get('plugin')
  if (plugin && plugin !== 'none') throw new EntryError('Плагины Shadowsocks не поддерживаются')
  u.query.delete('plugin')
  u.query.delete('uot')
  const stream = streamFromQuery(u.query, 'none', warnings)
  return make('shadowsocks', u.name, {
    address: checkServer(u.host),
    port: checkPort(u.port),
    method,
    password: cred.slice(colon + 1),
  }, stream, link, warnings)
}

const HY2_KEYS = new Set(['sni', 'insecure', 'allowInsecure', 'obfs', 'obfs-password', 'obfs-packet-size', 'pinSHA256', 'pcs', 'vcn', 'mport', 'alpn', 'fp', 'ech', 'up', 'down', 'upmbps', 'downmbps', 'security', 'fm', 'hop-interval', 'mportHopInt', 'type'])

export interface Hy2Params {
  server: string
  port: number
  hopPorts?: string
  hopInterval?: number
  auth: string
  sni?: string
  pin?: string
  verifyName?: string
  alpn?: string[]
  ech?: string
  obfs?: string
  obfsPassword?: string
  obfsPacketSize?: string
  finalmask?: Record<string, unknown>
}

export function buildHysteria2(p: Hy2Params): ParsedNode['outbound'] {
  if (p.obfs && p.obfs !== 'none' && p.obfs !== 'salamander' && p.obfs !== 'gecko') throw new EntryError('Неизвестная маскировка Hysteria2')
  const mask: Record<string, unknown> = { ...(p.finalmask ?? {}) }
  if (p.obfs === 'salamander' || p.obfs === 'gecko') {
    if (!p.obfsPassword) throw new EntryError('Для маскировки Hysteria2 нет пароля')
    const packetSize = p.obfsPacketSize ?? (p.obfs === 'gecko' ? '512-1200' : undefined)
    mask.udp = [{ type: 'salamander', settings: { password: p.obfsPassword, ...(packetSize ? { packetSize } : {}) } }]
  }
  if (p.hopPorts) {
    if (!/^[\d,-]+$/.test(p.hopPorts)) throw new EntryError('Некорректный диапазон портов')
    mask.quicParams = { ...(mask.quicParams as object | undefined), udpHop: { ports: p.hopPorts, interval: Math.max(5, p.hopInterval ?? 30) } }
  }
  const tls: Record<string, unknown> = { alpn: p.alpn?.length ? p.alpn : ['h3'] }
  if (p.sni) tls.serverName = p.sni
  if (p.pin) tls.pinnedPeerCertSha256 = p.pin.replace(/:/g, '').toLowerCase()
  if (p.verifyName) tls.verifyPeerCertByName = p.verifyName
  if (p.ech) tls.echConfigList = p.ech
  return {
    protocol: 'hysteria',
    settings: { version: 2, address: p.server, port: p.port },
    streamSettings: {
      method: 'hysteria',
      hysteriaSettings: { version: 2, auth: p.auth },
      security: 'tls',
      tlsSettings: tls,
      ...(Object.keys(mask).length ? { finalmask: mask } : {}),
    },
  }
}

function parseHysteria2(link: string): ParsedNode {
  const u = splitUri(link)
  const warnings: string[] = []
  const q = u.query
  if (truthy(q.get('insecure')) || truthy(q.get('allowInsecure'))) {
    if (!q.get('pinSHA256') && !q.get('pcs')) warnings.push(INSECURE_WARNING)
  }
  const unknown = [...q.keys()].filter((k) => !HY2_KEYS.has(k) && /^[\w-]{1,32}$/.test(k))
  if (unknown.length) warnings.push(`Нераспознанные параметры ссылки: ${unknown.join(', ')}`)
  // Порт бывает списком: 443,20000-50000. Первый — основной, остальные для смены портов.
  const portText = u.port || '443'
  const first = /^\d+/.exec(portText)?.[0]
  const multi = /[,-]/.test(portText)
  const outbound = buildHysteria2({
    server: checkServer(u.host),
    port: checkPort(first),
    hopPorts: q.get('mport') || (multi ? portText : undefined),
    hopInterval: Number(q.get('hop-interval') ?? q.get('mportHopInt')) || undefined,
    auth: decode(u.user),
    sni: q.get('sni') || undefined,
    pin: q.get('pinSHA256') || q.get('pcs') || undefined,
    verifyName: q.get('vcn') || undefined,
    alpn: q.get('alpn')?.split(',').filter(Boolean),
    ech: q.get('ech') || undefined,
    obfs: q.get('obfs') || undefined,
    obfsPassword: q.get('obfs-password') || undefined,
    obfsPacketSize: q.get('obfs-packet-size') || undefined,
    finalmask: q.get('fm') ? parseJsonParam(q.get('fm')!, 'fm', warnings) : undefined,
  })
  return { name: u.name, protocol: 'hysteria2', transport: 'QUIC', security: 'TLS', outbound, link, warnings }
}

const OTHER_SCHEMES: Record<string, string> = {
  tuic: 'TUIC', hysteria: 'Hysteria 1', wireguard: 'WireGuard', wg: 'WireGuard', awg: 'AmneziaWG', ssr: 'ShadowsocksR',
  anytls: 'AnyTLS', socks: 'SOCKS', socks5: 'SOCKS', naive: 'NaiveProxy', 'naive+https': 'NaiveProxy', juicity: 'Juicity', mieru: 'Mieru', snell: 'Snell', ssh: 'SSH', masque: 'MASQUE',
}

export const linkScheme = (line: string) => /^([a-z][a-z0-9+.-]*):\/\//i.exec(line)?.[1]?.toLowerCase() ?? null

export function parseLink(line: string): ParsedNode {
  switch (linkScheme(line)) {
    case 'vless':
      return parseVless(line)
    case 'vmess':
      return parseVmess(line)
    case 'trojan':
      return parseTrojan(line)
    case 'ss':
      return parseShadowsocks(line)
    case 'hysteria2':
    case 'hy2':
      return parseHysteria2(line)
    case 'happ':
      throw new EntryError('Защищённая ссылка Happ: прочитать её может только сам Happ')
    case null:
      throw new EntryError('Строка не похожа на ссылку сервера')
    default: {
      const other = OTHER_SCHEMES[linkScheme(line)!]
      throw new EntryError(other ? `Протокол ${other} не поддерживается` : 'Неизвестный тип ссылки')
    }
  }
}

/** Подпись для пропущенной записи: имя, если его можно достать, иначе только тип. Самой ссылки нет. */
export function safeLabel(line: string): string {
  const scheme = linkScheme(line)
  if (!scheme) return 'Строка без ссылки'
  if (scheme === 'vmess') {
    try {
      const name = JSON.parse(decodeBase64(line.slice(8)) ?? '').ps
      if (typeof name === 'string' && name.trim()) return name.trim().slice(0, 80)
    } catch {
      // Имя недоступно.
    }
  }
  const hash = line.indexOf('#')
  const name = hash >= 0 ? decode(line.slice(hash + 1)).trim() : ''
  return name ? name.slice(0, 80) : `${scheme}://…`
}
