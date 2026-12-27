import net from 'node:net'
import type { CoreEntry, Outbound } from '../core/coreProcess.ts'

type Obj = Record<string, unknown>

/** Внутренняя сеть туннеля. Ядро на Mac берёт себе следующий адрес, 172.19.0.2. */
export const TUN_GATEWAY = '172.19.0.1'
export const TUN_LOCAL = '172.19.0.2'
/** Служебный маршрут мимо VPN: по нему видно, есть ли интернет вообще. */
export const DIRECT_ID = 'direct'
/** Служебный маршрут к счётчикам самого ядра. Наружу не ведёт. */
export const STATS_ID = 'stats'

export interface LocalPorts {
  /** Вход для системного прокси. Без пароля: macOS не умеет хранить его для системных настроек. */
  http?: number
  /**
   * Вход для туннеля. Закрыт случайным ключом на один сеанс.
   * Не SOCKS намеренно: у SOCKS игровой UDP живёт отдельно от соединения и после смены сервера
   * молча уходит в пустоту. Здесь UDP едет внутри соединения и вместе с ним начинается заново.
   */
  link?: { port: number; id: string }
}

export interface TunnelPlan {
  activeId: string
  ports: LocalPorts
  /** Настоящая сетевая карта. Нужна только в режиме «весь трафик», иначе соединение с сервером попало бы в свой же туннель. */
  iface: string | null
  /** Имена серверов, узнанные заранее: внутри туннеля их уже не спросить. */
  hosts: Record<string, string[]>
  upstreamDns: string[]
  /** DNS домашней сети: для сайтов, которые идут напрямую. */
  localDns: string[]
  directDomains: string[]
}

export const UPSTREAM_DNS = ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query']
export const RUSSIAN_DOMAINS = ['domain:ru', 'domain:su', 'domain:xn--p1ai', 'domain:vk.com', 'domain:vk.me', 'domain:userapi.com', 'domain:yandex.net', 'domain:yandex.com', 'domain:yastatic.net', 'domain:mycdn.me', 'domain:gosuslugi.ru']
const PRIVATE_NETWORKS = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4', '255.255.255.255/32', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8']

/** Адрес сервера в разобранной конфигурации. */
export function hostOf(o: Outbound): string | null {
  const s = o.settings as { address?: unknown; vnext?: { address?: unknown }[]; servers?: { address?: unknown }[] }
  const h = s.address ?? s.vnext?.[0]?.address ?? s.servers?.[0]?.address
  return typeof h === 'string' && h ? h : null
}

/** Все имена, которые ядру придётся узнать, чтобы дозвониться: сам сервер и отдельный адрес загрузки у XHTTP. */
export function hostNames(o: Outbound): string[] {
  const x = (o.streamSettings as { xhttpSettings?: { extra?: { downloadSettings?: { address?: unknown } }; downloadSettings?: { address?: unknown } } } | undefined)?.xhttpSettings
  const list = [hostOf(o), x?.extra?.downloadSettings?.address, x?.downloadSettings?.address]
  return [...new Set(list.filter((h): h is string => typeof h === 'string' && h !== '' && net.isIP(h.replace(/^\[|\]$/g, '')) === 0))]
}

/** Привязывает исходящие соединения к сетевой карте. Сами параметры сервера не меняются. */
export function bindOutbound(o: Outbound, iface: string | null): Outbound {
  if (!iface) return o
  const stream = structuredClone(o.streamSettings ?? {})
  const sockopt = (stream.sockopt ?? {}) as Obj
  stream.sockopt = { ...sockopt, interface: iface, penetrate: true, ...(hostNames(o).length ? { domainStrategy: 'UseIP' } : {}) }
  return { ...o, streamSettings: stream }
}

export const directOutbound = (iface: string | null): Outbound => ({
  protocol: 'freedom',
  // Домашняя сеть разрешена явно: иначе ядро отклонило бы частные адреса.
  settings: { finalRules: [{ action: 'allow' }] },
  ...(iface ? { streamSettings: { sockopt: { interface: iface } } } : {}),
})

/** Выход к счётчикам создаёт само ядро, поэтому описывать его не нужно: важен только номер маршрута. */
export const statsOutbound = (): Outbound => ({ protocol: 'metrics', settings: {} })

/**
 * Одно ядро на подключение. Внутри: общий вход для трафика и по одному закрытому паролем входу
 * на каждый сервер, через который приложение его проверяет. Общий вход ведёт на активный сервер.
 * API управления у ядра нет: смена сервера — это перезапуск с новой конфигурацией.
 * Счётчики трафика можно только прочитать, и вход к ним тоже закрыт паролем.
 */
export function buildTunnelConfig(entries: CoreEntry[], p: TunnelPlan): Obj {
  const tun = p.ports.link !== undefined
  const active = `out-${entries.find((e) => e.id === p.activeId)!.tag}`
  const direct = `out-${entries.find((e) => e.id === DIRECT_ID)!.tag}`
  const stats = entries.find((e) => e.id === STATS_ID)
  const main: Obj[] = []
  if (p.ports.http) main.push({ tag: 'main', listen: '127.0.0.1', port: p.ports.http, protocol: 'http', settings: {} })
  if (p.ports.link) {
    main.push({
      tag: 'main', listen: '127.0.0.1', port: p.ports.link.port, protocol: 'vless',
      settings: { clients: [{ id: p.ports.link.id }], decryption: 'none' },
      // Имя сайта узнаём только для правил. Адрес назначения не подменяем: иначе ломаются программы с нестандартным TLS.
      sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'], routeOnly: true },
    })
  }
  const from = { type: 'field', inboundTag: ['main'] }
  const rules: Obj[] = entries.map((e) => ({ type: 'field', inboundTag: [`in-${e.tag}`], outboundTag: `out-${e.tag}` }))
  if (tun) {
    rules.push(
      { type: 'field', inboundTag: ['dns-remote'], outboundTag: active },
      { type: 'field', inboundTag: ['dns-local'], outboundTag: direct },
      { ...from, port: '53', outboundTag: 'dns' },
    )
  }
  rules.push({ ...from, ip: PRIVATE_NETWORKS, outboundTag: direct })
  if (p.directDomains.length) rules.push({ ...from, domain: p.directDomains, outboundTag: direct })
  if (tun) {
    rules.push(
      // QUIC через Vision не проходит. Отказ сразу переводит браузер на обычное соединение.
      { ...from, network: 'udp', port: '443', outboundTag: 'block' },
      // У большинства серверов нет IPv6. Забираем его в туннель и отклоняем, чтобы он не ушёл мимо VPN.
      { ...from, ip: ['::/0'], outboundTag: 'block' },
    )
  }
  rules.push({ ...from, network: 'tcp,udp', outboundTag: active })

  return {
    log: { loglevel: 'info', access: 'none', dnsLog: false },
    ...(stats ? { stats: {}, metrics: { tag: `out-${stats.tag}` } } : {}),
    ...(tun
      ? {
          dns: {
            hosts: p.hosts,
            servers: [
              ...(p.directDomains.length ? p.localDns.map((address) => ({ address, domains: p.directDomains, skipFallback: true, tag: 'dns-local' })) : []),
              ...p.upstreamDns.map((address) => ({ address, tag: 'dns-remote' })),
            ],
            queryStrategy: 'UseIPv4',
          },
        }
      : {}),
    inbounds: [
      ...main,
      ...entries.map((e) => ({
        tag: `in-${e.tag}`, listen: '127.0.0.1', port: e.access.port, protocol: 'http',
        settings: { accounts: [{ user: e.access.user, pass: e.access.pass }], allowTransparent: false },
      })),
    ],
    outbounds: [
      // Первый выход выбирается для трафика без правила, поэтому это заглушка, а не прямой путь.
      { tag: 'block', protocol: 'blackhole' },
      ...entries.filter((e) => e !== stats).map((e) => ({ ...e.outbound, tag: `out-${e.tag}` })),
      ...(tun ? [{ tag: 'dns', protocol: 'dns', settings: {} }] : []),
    ],
    routing: { domainStrategy: 'AsIs', rules },
    policy: {
      levels: { '0': { handshake: 8, connIdle: 300, uplinkOnly: 1, downlinkOnly: 1 } },
      ...(stats ? { system: { statsInboundUplink: true, statsInboundDownlink: true, statsOutboundUplink: true, statsOutboundDownlink: true } } : {}),
    },
  }
}

/** Конфигурация части с правами администратора. Ключей VPN в ней нет: только туннель и локальный вход. */
export function buildTunConfig(name: string, link: NonNullable<LocalPorts['link']>, ipv6: boolean): Obj {
  return {
    log: { loglevel: 'warning', access: 'none' },
    inbounds: [{
      tag: 'tun', protocol: 'tun',
      settings: { name, mtu: 1500, gateway: [`${TUN_GATEWAY}/30`], autoSystemRoutingTable: ipv6 ? ['0.0.0.0/0', '::/0'] : ['0.0.0.0/0'], autoOutboundsInterface: 'auto' },
    }],
    outbounds: [{ tag: 'app', protocol: 'vless', settings: { address: '127.0.0.1', port: link.port, id: link.id, encryption: 'none' } }],
  }
}
