import net from 'node:net'
import os from 'node:os'
import { TUN_GATEWAY } from '../vpn/config.ts'
import { SystemError, q, run } from './shell.ts'

const NETWORKSETUP = '/usr/sbin/networksetup'
const ROUTE = '/sbin/route'
const LOCAL = '127.0.0.1'
/** Домашняя сеть и сам компьютер через VPN не идут. */
const BYPASS = ['localhost', '*.local', '127.0.0.1', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16']
/** Запасной DNS в списке: если приложение исчезнет вместе с питанием, сайты всё равно откроются. */
export const FALLBACK_DNS = '1.1.1.1'

export interface ProxyState {
  enabled: boolean
  server: string
  port: number
}
const KINDS = ['web', 'secureweb', 'socksfirewall'] as const
type Kind = (typeof KINDS)[number]

export interface ServiceProxy {
  service: string
  proxies: Record<Kind, ProxyState>
  autoUrl: boolean
  bypass: string[]
  /** Только в Windows: значения реестра, как они записаны. */
  raw?: Record<string, string>
}

// ───────────── разбор вывода ─────────────

/** Включённые сетевые службы: Wi-Fi, Ethernet и так далее. Отключённые помечены звёздочкой. */
export function parseServices(text: string): string[] {
  return text.split('\n').slice(1).map((l) => l.trimEnd()).filter((l) => l && !l.startsWith('*'))
}

export function parseProxy(text: string): ProxyState {
  const get = (k: string) => new RegExp(`^${k}:[ \\t]*(.*)$`, 'm').exec(text)?.[1]?.trim() ?? ''
  const server = get('Server')
  return { enabled: get('Enabled') === 'Yes', server: server === '(null)' ? '' : server, port: Number(get('Port')) || 0 }
}

/** Список адресов. Вместо пустого списка система пишет фразу «There aren't any…». */
export const parseDns = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => net.isIP(l.split('%')[0]!) !== 0)
export const parseBypass = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => l && !/\s/.test(l))
export const parseInterface = (text: string) => /^\s*interface:\s*(\S+)/m.exec(text)?.[1] ?? null

// ───────────── чтение ─────────────

async function ask(...args: string[]) {
  const r = await run(NETWORKSETUP, args)
  if (r.code !== 0) throw new SystemError('macOS не отдала сетевые настройки')
  return r.stdout
}

export const listServices = async () => parseServices(await ask('-listallnetworkservices'))

export async function readProxy(service: string): Promise<ServiceProxy> {
  const [web, secureweb, socksfirewall, auto, bypass] = await Promise.all([
    ask('-getwebproxy', service), ask('-getsecurewebproxy', service), ask('-getsocksfirewallproxy', service), ask('-getautoproxyurl', service), ask('-getproxybypassdomains', service),
  ])
  return {
    service,
    proxies: { web: parseProxy(web), secureweb: parseProxy(secureweb), socksfirewall: parseProxy(socksfirewall) },
    autoUrl: /^Enabled:\s*Yes/m.test(auto),
    bypass: parseBypass(bypass),
  }
}

/** Сетевая карта, через которую компьютер выходит в интернет. Туннель её не меняет: его маршруты точнее. */
export async function defaultInterface(): Promise<string | null> {
  const r = await run(ROUTE, ['-n', 'get', 'default'], 3000)
  return r.code === 0 ? parseInterface(r.stdout) : null
}

/** Интерфейс, через который система отправит пакет на адрес. */
export async function interfaceTo(ip: string): Promise<string | null> {
  const r = await run(ROUTE, ['-n', 'get', ip], 3000)
  return r.code === 0 ? parseInterface(r.stdout) : null
}

/** DNS, которым система пользуется сейчас. Свой туннельный адрес не считаем. */
export async function currentDns(): Promise<string[]> {
  const r = await run('/usr/sbin/scutil', ['--dns'], 3000)
  const list = [...r.stdout.matchAll(/^\s*nameserver\[\d+\] : (\S+)/gm)].map((m) => m[1]!).filter((a) => net.isIP(a) === 4 && a !== TUN_GATEWAY)
  return [...new Set(list)].slice(0, 2)
}

export const hasGlobalIpv6 = () => Object.values(os.networkInterfaces()).some((l) => (l ?? []).some((a) => a.family === 'IPv6' && !a.internal && /^[23]/.test(a.address)))

/** Отвечает ли кто-нибудь на локальном порту. */
export const portAlive = (port: number) =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ host: LOCAL, port })
    const done = (v: boolean) => (s.destroy(), resolve(v))
    s.setTimeout(500, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })

const isLocal = (p: ProxyState) => p.enabled && ['127.0.0.1', 'localhost', '::1'].includes(p.server)

/**
 * Работает ли другой VPN. Чужой прокси, за которым никого нет, — след аварии, его просто выключим.
 * Возвращает, что именно мешает, или null.
 */
export async function findOtherVpn(before: ServiceProxy[], own: string[] = []): Promise<'proxy' | 'tunnel' | null> {
  const [base, out] = await Promise.all([defaultInterface(), interfaceTo('1.1.1.1')])
  const tunnel = (i: string | null) => i !== null && !own.includes(i) && /^(utun|ppp|ipsec|tun)/.test(i)
  if (tunnel(out) || tunnel(base)) return 'tunnel'
  const ports = new Set(before.flatMap((s) => Object.values(s.proxies).filter(isLocal).map((p) => p.port)))
  for (const p of ports) if (await portAlive(p)) return 'proxy'
  return null
}

// ───────────── изменение ─────────────

const cmd = (...args: string[]) => [NETWORKSETUP, ...args].map(q).join(' ')

export function proxyApplyScript(services: string[], port: number): string {
  return services.flatMap((s) => [
    ...KINDS.filter((k) => k !== 'socksfirewall').flatMap((k) => [cmd(`-set${k}proxy`, s, LOCAL, String(port)), cmd(`-set${k}proxystate`, s, 'on')]),
    // Чужой SOCKS или файл автонастройки увели бы часть программ мимо нас.
    cmd('-setsocksfirewallproxystate', s, 'off'),
    cmd('-setautoproxystate', s, 'off'),
    cmd('-setproxybypassdomains', s, ...BYPASS),
  ]).join('\n')
}

/** Возвращает службы к состоянию до подключения. Мёртвый локальный прокси не восстанавливаем: он оставил бы без интернета. */
export async function proxyRestoreScript(before: ServiceProxy[]): Promise<string> {
  const lines: string[] = []
  for (const s of before) {
    for (const k of KINDS) {
      const p = s.proxies[k]
      const keep = p.enabled && !(isLocal(p) && !(await portAlive(p.port)))
      if (p.server && p.port && !isLocal(p)) lines.push(cmd(`-set${k}proxy`, s.service, p.server, String(p.port)))
      else if (keep) lines.push(cmd(`-set${k}proxy`, s.service, p.server, String(p.port)))
      lines.push(cmd(`-set${k}proxystate`, s.service, keep ? 'on' : 'off'))
    }
    lines.push(cmd('-setautoproxystate', s.service, s.autoUrl ? 'on' : 'off'))
    lines.push(cmd('-setproxybypassdomains', s.service, ...(s.bypass.length ? s.bypass : ['Empty'])))
  }
  return lines.join('\n')
}

export async function dnsScripts(services: string[]): Promise<{ apply: string; restore: string }> {
  const before = await Promise.all(services.map(async (s) => {
    const dns = parseDns(await ask('-getdnsservers', s))
    // Наш адрес в списке — след оборванного сеанса. До него, скорее всего, был автоматический DNS.
    return { s, dns: dns.includes(TUN_GATEWAY) ? dns.filter((d) => d !== TUN_GATEWAY && d !== FALLBACK_DNS) : dns }
  }))
  return {
    apply: before.map(({ s }) => cmd('-setdnsservers', s, TUN_GATEWAY, FALLBACK_DNS)).join('\n'),
    restore: before.map(({ s, dns }) => cmd('-setdnsservers', s, ...(dns.length ? dns : ['Empty']))).join('\n'),
  }
}

/** Службы, в которых после аварии остался DNS туннеля. */
export async function servicesWithTunnelDns(): Promise<string[]> {
  const out: string[] = []
  for (const s of await listServices()) if ((await ask('-getdnsservers', s)).includes(TUN_GATEWAY)) out.push(s)
  return out
}
