import net from 'node:net'
import type { Route } from '../../shared/split.ts'
import type { CoreEntry, Outbound } from '../core/coreProcess.ts'
import { groupSites, PRIVATE_NETWORKS, type CompiledSite } from './split.ts'

type Obj = Record<string, unknown>

/** Внутренняя сеть туннеля. Ядро на Mac берёт себе следующий адрес, 172.19.0.2. */
export const TUN_GATEWAY = '172.19.0.1'
export const TUN_LOCAL = '172.19.0.2'
/** Служебный маршрут мимо VPN: по нему видно, есть ли интернет вообще. */
export const DIRECT_ID = 'direct'
/** Служебный маршрут к счётчикам самого ядра. Наружу не ведёт. */
export const STATS_ID = 'stats'

/**
 * Полосы между двумя ядрами. Какая программа открыла соединение, видно только первому ядру, оно с правами администратора.
 * Второму оно говорит об этом выбором ключа: rest — программа без своего правила.
 */
export type Lane = 'rest' | Route
export const LANES: Lane[] = ['rest', 'vpn', 'direct']

export interface LocalPorts {
  /** Вход для системного прокси. Без пароля: macOS не умеет хранить его для системных настроек. */
  http?: number
  /**
   * Вход для туннеля. Закрыт случайными ключами на один сеанс, по одному на полосу.
   * Не SOCKS намеренно: у SOCKS игровой UDP живёт отдельно от соединения и после смены сервера
   * молча уходит в пустоту. Здесь UDP едет внутри соединения и вместе с ним начинается заново.
   */
  link?: { port: number; ids: Record<Lane, string> }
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
  /** Правила для сайтов, самые важные впереди. */
  sites: CompiledSite[]
  /** Куда идёт всё, для чего нет правила. */
  rest: Route
}

export const UPSTREAM_DNS = ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query']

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
  const groups = groupSites(p.sites)
  const main: Obj[] = []
  if (p.ports.http) main.push({ tag: 'main', listen: '127.0.0.1', port: p.ports.http, protocol: 'http', settings: {} })
  if (p.ports.link) {
    main.push({
      tag: 'main', listen: '127.0.0.1', port: p.ports.link.port, protocol: 'vless',
      settings: { clients: LANES.map((lane) => ({ id: p.ports.link!.ids[lane], email: lane })), decryption: 'none' },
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
  const send = (route: Route, only: Obj) => {
    if (route === 'direct') return void rules.push({ ...from, ...only, network: 'tcp,udp', outboundTag: direct })
    if (tun) {
      // QUIC через Vision не проходит. Отказ сразу переводит браузер на обычное соединение.
      rules.push({ ...from, ...only, network: 'udp', port: '443', outboundTag: 'block' })
      // У большинства серверов нет IPv6. Забираем его в туннель и отклоняем, чтобы он не ушёл мимо VPN.
      const ip = ((only.ip as string[] | undefined) ?? ['::/0']).filter((x) => x.includes(':'))
      if (ip.length) rules.push({ ...from, ...only, ip, outboundTag: 'block' })
    }
    rules.push({ ...from, ...only, network: 'tcp,udp', outboundTag: active })
  }
  // Адрес важнее программы, программа важнее общего правила.
  for (const g of groups) send(g.route, { [g.kind]: g.match })
  if (tun) for (const lane of ['vpn', 'direct'] as const) send(lane, { user: [lane] })
  send(p.rest, {})

  return {
    log: { loglevel: 'info', access: 'none', dnsLog: false },
    ...(stats ? { stats: {}, metrics: { tag: `out-${stats.tag}` } } : {}),
    ...(tun
      ? {
          dns: {
            hosts: p.hosts,
            servers: [
              // Имена сайтов «без VPN» узнаём у домашней сети, остальные только через VPN: чужой DNS мог бы их подменить.
              // Порядок тот же, что у правил: ядро берёт первый подошедший сервер.
              ...groups.filter((g) => g.kind === 'domain').flatMap((g) =>
                (g.route === 'direct' ? p.localDns : p.upstreamDns).map((address) => ({ address, domains: g.match, skipFallback: true, tag: g.route === 'direct' ? 'dns-local' : 'dns-remote' }))),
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

/** Как узнать программы, у которых есть своё правило: папка, если на конце косая черта, иначе имя процесса. */
export type ProcessRules = Record<Route, string[]>

/** Конфигурация части с правами администратора. Ключей VPN в ней нет: только туннель, выбранные программы и локальный вход. */
export function buildTunConfig(name: string, link: NonNullable<LocalPorts['link']>, ipv6: boolean, apps: ProcessRules = { vpn: [], direct: [] }): Obj {
  const rules = (['vpn', 'direct'] as const).filter((r) => apps[r].length).map((r) => ({ type: 'field', inboundTag: ['tun'], process: apps[r], outboundTag: r }))
  return {
    log: { loglevel: 'warning', access: 'none' },
    inbounds: [{
      tag: 'tun', protocol: 'tun',
      settings: { name, mtu: 1500, gateway: [`${TUN_GATEWAY}/30`], autoSystemRoutingTable: ipv6 ? ['0.0.0.0/0', '::/0'] : ['0.0.0.0/0'], autoOutboundsInterface: 'auto' },
    }],
    // Первый выход берётся для трафика без правила. Прямого выхода здесь нет: дорогу выбирает второе ядро.
    outbounds: LANES.map((lane) => ({ tag: lane, protocol: 'vless', settings: { address: '127.0.0.1', port: link.port, id: link.ids[lane], encryption: 'none' } })),
    ...(rules.length ? { routing: { domainStrategy: 'AsIs', rules } } : {}),
  }
}
