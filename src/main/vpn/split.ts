import net from 'node:net'
import { domainToASCII, domainToUnicode } from 'node:url'
import type { Route, SiteRule } from '../../shared/split.ts'

export const RUSSIAN_DOMAINS = ['domain:ru', 'domain:su', 'domain:xn--p1ai', 'domain:vk.com', 'domain:vk.me', 'domain:userapi.com', 'domain:yandex.net', 'domain:yandex.com', 'domain:yastatic.net', 'domain:mycdn.me', 'domain:gosuslugi.ru']
export const PRIVATE_NETWORKS = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4', '255.255.255.255/32', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8']

const home = new net.BlockList()
for (const n of PRIVATE_NETWORKS) {
  const [ip, bits] = n.split('/') as [string, string]
  home.addSubnet(ip, Number(bits), net.isIPv6(ip) ? 'ipv6' : 'ipv4')
}

export class AddressError extends Error {}

/** Понимает то, что люди вставляют: ссылку целиком, имя с www или звёздочкой, IP-адрес, подсеть. */
export function parseAddress(raw: string): string {
  const text = raw.trim()
  const wrong = () => new AddressError(`«${text.slice(0, 60)}» не похоже на адрес сайта. Пример: site.ru`)
  const cidr = /^([\d.]+|[\da-f:.]*:[\da-f:.]*)(?:\/(\d{1,3}))?$/i.exec(text)
  if (cidr && net.isIP(cidr[1]!)) {
    const ip = cidr[1]!.toLowerCase()
    const v6 = net.isIPv6(ip)
    const max = v6 ? 128 : 32
    const bits = cidr[2] === undefined ? max : Number(cidr[2])
    if (bits > max) throw wrong()
    if (bits < (v6 ? 16 : 8)) throw new AddressError('Слишком большая подсеть. Для этого есть выбор «Только выбранное»')
    if (home.check(ip, v6 ? 'ipv6' : 'ipv4')) throw new AddressError('Домашняя сеть и так всегда идёт без VPN')
    return bits === max ? ip : `${ip}/${bits}`
  }
  let host: string
  try {
    host = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text.replace(/^\*?\./, '')}`).hostname
  } catch {
    throw wrong()
  }
  if (net.isIP(host.replace(/^\[|\]$/g, ''))) return parseAddress(host.replace(/^\[|\]$/g, ''))
  host = domainToASCII(host.replace(/^www\.(?=.+\.)/, '').replace(/\.$/, ''))
  // Целую зону вроде .ru можно, но только с точкой: иначе это скорее опечатка.
  const zone = /^\*?\.[^./\s]+$/.test(text)
  if (host.length > 253 || !host.split('.').every((l) => /^[a-z\d_]([a-z\d_-]{0,61}[a-z\d_])?$/.test(l)) || !(zone || host.includes('.')) || /(^|\.)(localhost|local)$/.test(host)) throw wrong()
  return `${zone ? '.' : ''}${domainToUnicode(host)}`
}

/** Правило для ядра. Порядок важен: действует первое подошедшее. */
export interface CompiledSite {
  kind: 'domain' | 'ip'
  match: string
  route: Route
}

/** Более точный адрес важнее общего, а свои адреса важнее готового списка российских. */
export function compileSites(sites: SiteRule[], russianDirect: boolean): CompiledSite[] {
  const list = sites.map((s): CompiledSite & { weight: number } => {
    const [ip, bits] = s.address.split('/') as [string, string?]
    const v = net.isIP(ip)
    if (v) return { kind: 'ip', match: s.address, route: s.route, weight: Number(bits ?? (v === 6 ? 128 : 32)) }
    const host = domainToASCII(s.address.replace(/^\./, ''))
    return { kind: 'domain', match: `domain:${host}`, route: s.route, weight: 1000 + host.split('.').length }
  })
  list.sort((a, b) => b.weight - a.weight)
  return [...list.map(({ weight: _w, ...r }) => r), ...(russianDirect ? RUSSIAN_DOMAINS.map((match): CompiledSite => ({ kind: 'domain', match, route: 'direct' })) : [])]
}

/** Соседние правила с одной дорогой и одного вида объединяются. Порядок не меняется. */
export function groupSites(list: CompiledSite[]): { kind: CompiledSite['kind']; route: Route; match: string[] }[] {
  const out: { kind: CompiledSite['kind']; route: Route; match: string[] }[] = []
  for (const r of list) {
    const last = out.at(-1)
    if (last && last.kind === r.kind && last.route === r.route) last.match.push(r.match)
    else out.push({ kind: r.kind, route: r.route, match: [r.match] })
  }
  return out
}
