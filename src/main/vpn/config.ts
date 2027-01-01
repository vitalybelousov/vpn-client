import net from 'node:net'
import type { Route } from '../../shared/split.ts'
import { buildCoreConfig, type CoreEntry, type Outbound } from '../core/coreProcess.ts'
import { groupSites, PRIVATE_NETWORKS, type CompiledSite } from './split.ts'

type Obj = Record<string, unknown>

export type Os = 'mac' | 'win'

/** Внутренняя сеть туннеля. У самого компьютера в ней следующий адрес, 172.19.0.2. Ядро на Mac берёт его само, в Windows его нужно назвать. */
export const TUN_GATEWAY = '172.19.0.1'
export const TUN_LOCAL = '172.19.0.2'
/** Служебный маршрут мимо VPN: по нему видно, есть ли интернет вообще. */
export const DIRECT_ID = 'direct'
/** Служебный маршрут к счётчикам самого ядра. Наружу не ведёт. */
export const STATS_ID = 'stats'

/**
 * Полосы между двумя ядрами. Какая программа открыла соединение, видно только первому ядру, оно с правами администратора.
 * Второму оно говорит об этом выбором ключа: rest — программа без своего правила,
 * guard — программа, которую нельзя выпускать без VPN, даже если для сайта есть правило «без VPN».
 */
export type Lane = 'rest' | Route | 'guard'
export const LANES: Lane[] = ['rest', 'vpn', 'direct', 'guard']

export interface LocalPorts {
  /** Вход для системного прокси. Без пароля: система не умеет хранить его в своих настройках. */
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

/**
 * Ядро только для проверок, рядом с работающим подключением. Имена серверов в туннеле уже не спросить,
 * поэтому там они берутся из узнанных заранее.
 */
export const buildProbeConfig = (iface: string | null, hosts: Record<string, string[]>) => (entries: CoreEntry[]): Obj =>
  ({ ...buildCoreConfig(entries), ...(iface ? { dns: { hosts, servers: ['localhost'] } } : {}) })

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
  // Защищённая программа важнее всего. Дальше адрес важнее программы, программа важнее общего правила.
  if (tun) send('vpn', { user: ['guard'] })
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
export interface ProcessRules extends Record<Route, string[]> {
  /** Те, кого нельзя выпускать без VPN. */
  guard: string[]
  /** Кого закрыть вместе с ними, когда VPN прервался: общий процесс системы, который показывает сайты внутри программ. */
  shared: string[]
}

export const NO_PROCESSES: ProcessRules = { vpn: [], direct: [], guard: [], shared: [] }

/**
 * Запасные маршруты в никуда. Пока туннель работает, его маршруты точнее. Стоит ему упасть, трафик попадает сюда, а не мимо VPN.
 * Адрес 0.0.0.0 не занят намеренно: по нему macOS ищет обычную сетевую карту.
 */
const spread = (v6: boolean) => Array.from({ length: 8 }, (_, i) => ({ at: 1 << i, bits: 8 - i, v6 }))
const cidr = (at: number, bits: number, v6: boolean) => (v6 ? `${at ? (at << 8).toString(16) : ''}::/${bits}` : `${at}.0.0.0/${bits}`)
export const barrierRoutes = (v6: boolean) => spread(v6).map((r) => cidr(r.at, r.bits, v6))
/** Те же адреса, но каждый кусок разрезан пополам: такие маршруты macOS предпочтёт запасным. */
const overBarrier = (v6: boolean) => spread(v6).flatMap((r) => (r.bits === 8 && !v6 ? [`${r.at}.0.0.0/9`, `${r.at}.128.0.0/9`] : [cidr(r.at, r.bits + 1, v6), r.bits === 8 ? '180::/9' : cidr(r.at + (1 << (7 - r.bits)), r.bits + 1, v6)]))

/** В Windows DNS принадлежит туннелю и исчезает вместе с ним. Она спрашивает серверы всех сетей сразу, поэтому мимо туннеля их закрывает ядро. */
const winDns = { dns: [TUN_GATEWAY], autoSystemWfpBlockLeak: ['dns', 'misconfigtun'] }
const tunInbound = (name: string, ipv6: boolean, guard: boolean, os: Os, dns: boolean): Obj => ({
  tag: 'tun', protocol: 'tun',
  settings: {
    name, mtu: 1500, gateway: [`${os === 'win' ? TUN_LOCAL : TUN_GATEWAY}/30`], ...(os === 'win' && dns ? winDns : {}), autoOutboundsInterface: 'auto',
    autoSystemRoutingTable: guard ? [...overBarrier(false), ...(ipv6 ? overBarrier(true) : [])] : ipv6 ? ['0.0.0.0/0', '::/0'] : ['0.0.0.0/0'],
  },
})
/** Любая программа, которую удалось узнать. На Mac путь начинается с косой черты, в Windows с буквы диска или с имени компьютера в сети, а у её ядра пути нет. */
const KNOWN: Record<Os, string[]> = { mac: ['/'], win: [...Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:/`), '//', ':System'] }

/** Конфигурация части с правами администратора. Ключей VPN в ней нет: только туннель, выбранные программы и локальный вход. */
export function buildTunConfig(name: string, link: NonNullable<LocalPorts['link']>, ipv6: boolean, apps: ProcessRules = NO_PROCESSES, os: Os = 'mac'): Obj {
  const guard = apps.guard.length > 0
  const lanes: Record<string, string[]> = { guard: apps.guard, vpn: [...apps.vpn, ...apps.shared], direct: apps.direct, rest: guard ? KNOWN[os] : [] }
  const rules = Object.entries(lanes).filter(([, list]) => list.length).map(([lane, list]) => ({ type: 'field', inboundTag: ['tun'], process: list, outboundTag: lane }))
  // Первый выход берётся для трафика без правила. Прямого выхода здесь нет: дорогу выбирает второе ядро.
  // Если есть кого защищать, неузнанная программа тоже считается защищённой.
  const order = guard ? [...LANES].reverse() : LANES
  return {
    log: { loglevel: 'warning', access: 'none' },
    inbounds: [tunInbound(name, ipv6, guard, os, true)],
    outbounds: order.map((lane) => ({ tag: lane, protocol: 'vless', settings: { address: '127.0.0.1', port: link.port, id: link.ids[lane], encryption: 'none' } })),
    ...(rules.length ? { routing: { domainStrategy: 'AsIs', rules } } : {}),
  }
}

/**
 * Защита после сбоя: приложения и VPN уже нет, ядро с правами администратора осталось одно.
 * Защищённые программы закрыты, остальные идут напрямую. Кого узнать не удалось, тот тоже закрыт.
 */
export function buildHoldConfig(name: string, ipv6: boolean, apps: ProcessRules, os: Os = 'mac'): Obj {
  return {
    log: { loglevel: 'warning', access: 'none' },
    inbounds: [tunInbound(name, ipv6, true, os, false)],
    outbounds: [{ tag: 'block', protocol: 'blackhole' }, { tag: 'direct', ...directOutbound(null) }],
    routing: {
      domainStrategy: 'AsIs',
      rules: [
        { type: 'field', inboundTag: ['tun'], process: [...apps.guard, ...apps.shared], outboundTag: 'block' },
        { type: 'field', inboundTag: ['tun'], process: KNOWN[os], outboundTag: 'direct' },
      ],
    },
  }
}
