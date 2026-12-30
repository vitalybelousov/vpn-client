import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import dns from 'node:dns'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { portAlive, type ProxyState, type ServiceProxy } from '../mac/network.ts'
import { SystemError } from '../mac/shell.ts'
import { TUN_GATEWAY, TUN_LOCAL } from '../vpn/config.ts'
import { powershell, run, tool } from './shell.ts'

const LOCAL = '127.0.0.1'
const SETTINGS = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const RUN_ONCE = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce'
const NAMES = ['ProxyEnable', 'ProxyServer', 'ProxyOverride', 'AutoConfigURL'] as const
type Name = (typeof NAMES)[number]
/** Домашняя сеть и сам компьютер через VPN не идут. */
const BYPASS = ['localhost', '*.local', '127.*', '10.*', ...Array.from({ length: 16 }, (_, i) => `172.${16 + i}.*`), '192.168.*', '169.254.*', '<local>'].join(';')

// ───────────── реестр ─────────────

const HEADER = 'Windows Registry Editor Version 5.00'
/** reg.exe читает и пишет UTF-16. */
export const encodeReg = (text: string) => (text ? Buffer.from(`\ufeff${text}`, 'utf16le') : Buffer.alloc(0))
const decodeReg = (b: Buffer) => b.toString('utf16le').replace(/^\ufeff/, '')
const str = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`

/** Значения раздела в том виде, в каком их записала Windows: так их можно вернуть слово в слово. */
export function parseReg(text: string): Partial<Record<Name, string>> {
  const out: Partial<Record<Name, string>> = {}
  let inside = false
  // Длинное значение переносится на следующую строку косой чертой.
  for (const line of text.replace(/\\\r?\n\s*/g, '').split(/\r?\n/)) {
    if (line.startsWith('[')) inside = line.toLowerCase() === `[${SETTINGS}]`.toLowerCase()
    const m = inside ? /^"(\w+)"=(.+)$/.exec(line) : null
    const name = m && NAMES.find((n) => n.toLowerCase() === m[1]!.toLowerCase())
    if (name) out[name] = m[2]!
  }
  return out
}

const plain = (v: string | undefined) => (v?.startsWith('"') ? v.slice(1, -1).replace(/\\([\\"])/g, '$1') : '')

/** «host:port» или «http=host:port;https=host:port;socks=host:port». */
export function parseServer(text: string, enabled: boolean): ServiceProxy['proxies'] {
  const none: ProxyState = { enabled: false, server: '', port: 0 }
  const read = (s: string | undefined): ProxyState => {
    const m = /^(?:\w+:\/\/)?(.+):(\d+)\/?$/.exec(s?.trim() ?? '')
    return m ? { enabled, server: m[1]!, port: Number(m[2]) } : none
  }
  if (!text.includes('=')) return { web: read(text), secureweb: read(text), socksfirewall: none }
  const by = new Map(text.split(';').map((p) => p.split('=') as [string, string]).map(([k, v]) => [k.trim().toLowerCase(), v]))
  return { web: read(by.get('http')), secureweb: read(by.get('https')), socksfirewall: read(by.get('socks')) }
}

/** В Windows настройки прокси одни на все сети. */
const ALL = 'Windows'
export const listServices = async () => [ALL]

export async function readProxy(service = ALL): Promise<ServiceProxy> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tonnel-reg-'))
  try {
    const file = path.join(dir, 'proxy.reg')
    const r = await run(tool('reg.exe'), ['export', SETTINGS, file, '/y'])
    if (r.code !== 0) throw new SystemError('Windows не отдала сетевые настройки')
    const raw = parseReg(decodeReg(readFileSync(file)))
    return { service, raw, proxies: parseServer(plain(raw.ProxyServer), /^dword:0*1$/i.test(raw.ProxyEnable ?? '')), autoUrl: !!raw.AutoConfigURL, bypass: plain(raw.ProxyOverride).split(';').filter(Boolean) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const reg = (settings: Partial<Record<Name, string>>, once: string) =>
  [HEADER, '', `[${SETTINGS}]`, ...NAMES.map((n) => `"${n}"=${settings[n] ?? '-'}`), '', `[${RUN_ONCE}]`, `"Tonnel"=${once}`, ''].join('\r\n')

/**
 * Вместе с прокси оставляет задание на следующий вход в Windows: вернуть прежние настройки.
 * Если компьютер выключат, не закрыв VPN, сторож уже не поможет, а без этого сайты бы не открывались.
 */
export function proxyApplyScript(_services: string[], port: number, restoreFile: string): string {
  const once = `${tool('reg.exe')} import "${restoreFile}"`
  // Более длинную команду Windows при входе не выполнит.
  return reg({ ProxyEnable: 'dword:00000001', ProxyServer: str(`${LOCAL}:${port}`), ProxyOverride: str(BYPASS) }, once.length < 260 ? str(once) : '-')
}

const isLocal = (p: ProxyState) => p.enabled && [LOCAL, 'localhost', '::1', '[::1]'].includes(p.server)

/** Возвращает прежние значения. Мёртвый локальный прокси не включаем: он оставил бы без интернета. */
export async function proxyRestoreScript([before]: ServiceProxy[], port: number): Promise<string> {
  const raw = before!.raw as Partial<Record<Name, string>>
  let dead = false
  for (const p of Object.values(before!.proxies)) if (isLocal(p) && !(await portAlive(p.port))) dead = true
  return `${reg(dead ? { ...raw, ProxyEnable: 'dword:00000000' } : raw, '-')}\r\n;${LOCAL}:${port}\r\n`
}

/** Без этого уже запущенные программы не заметят перемену. */
export const NOTIFY = `Add-Type -Namespace Tonnel -Name Net -MemberDefinition '[DllImport("wininet.dll")] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l);'
[void][Tonnel.Net]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
[void][Tonnel.Net]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)`

async function importReg(file: string): Promise<boolean> {
  const ok = (await run(tool('reg.exe'), ['import', file])).code === 0
  if (ok) await powershell(NOTIFY)
  return ok
}

export async function applyScript(text: string): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tonnel-reg-'))
  try {
    writeFileSync(path.join(dir, 'apply.reg'), encodeReg(text))
    await importReg(path.join(dir, 'apply.reg'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Последняя строка файла говорит, какой прокси ставили мы. Если сейчас стоит другой, его включила чужая программа: не трогаем. */
export async function restoreFrom(file: string): Promise<boolean> {
  let text: string
  try {
    text = decodeReg(readFileSync(file))
  } catch {
    // Сторож успел раньше нас.
    return false
  }
  if (!text.trim()) return true
  const ours = /^;(\S+)\s*$/m.exec(text)?.[1]
  const now = plain((await readProxy()).raw?.ProxyServer)
  if (now === ours) return importReg(file)
  await run(tool('reg.exe'), ['delete', RUN_ONCE, '/v', 'Tonnel', '/f'])
  return true
}

// ───────────── маршруты ─────────────

export interface RouteRow {
  to: number
  bits: number
  /** Адрес сетевой карты, через которую идёт маршрут. */
  via: string
  metric: number
}

const num = (ip: string) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0)

/** Таблица «route print -4». Слова в ней на языке системы, поэтому смотрим только на числа. */
export function parseRoutes(text: string): RouteRow[] {
  const ip = String.raw`(\d+\.\d+\.\d+\.\d+)`
  return [...text.matchAll(new RegExp(String.raw`^[ \t]*${ip}[ \t]+${ip}[ \t]+\S.*?[ \t]+${ip}[ \t]+(\d+)[ \t]*\r?$`, 'gm'))]
    .map((m) => ({ to: num(m[1]!), bits: num(m[2]!).toString(2).replace(/0/g, '').length, via: m[3]!, metric: Number(m[4]) }))
}

const routes = async () => {
  const r = await run(tool('route.exe'), ['print', '-4'], 5000)
  return r.code === 0 ? parseRoutes(r.stdout) : []
}

/** Маршрут, который система выберет для адреса: самый точный, а из равных самый дешёвый. */
export function bestRoute(list: RouteRow[], ip: string): RouteRow | null {
  const n = num(ip)
  const fits = list.filter((r) => Math.floor(n / 2 ** (32 - r.bits)) === Math.floor(r.to / 2 ** (32 - r.bits)))
  return fits.sort((a, b) => b.bits - a.bits || a.metric - b.metric)[0] ?? null
}

const nameOf = (address: string) => Object.entries(os.networkInterfaces()).find(([, l]) => l?.some((a) => a.address === address))?.[0] ?? null

/** Настоящая сетевая карта. У своего туннеля маршрут по умолчанию тоже есть, его пропускаем. */
const defaults = (list: RouteRow[]) => list.filter((r) => r.bits === 0 && r.via !== TUN_LOCAL && r.via !== LOCAL).sort((a, b) => a.metric - b.metric)

export async function defaultInterface(): Promise<string | null> {
  const r = defaults(await routes())[0]
  return r ? nameOf(r.via) : null
}

export async function interfaceTo(ip: string): Promise<string | null> {
  const r = bestRoute(await routes(), ip)
  return r ? nameOf(r.via) : null
}

/** Стоят ли запасные маршруты. Последний из них 128.0.0.0/1 через сам компьютер. */
export const barrierIn = (list: RouteRow[]) => list.some((r) => r.bits === 1 && r.to === 2 ** 31 && r.via === LOCAL)
export const barrierUp = async () => barrierIn(await routes())

/** DNS, которым система пользуется сейчас. Свой туннельный адрес не считаем. */
export async function currentDns(): Promise<string[]> {
  return [...new Set(new dns.Resolver().getServers().filter((a) => net.isIP(a) === 4 && a !== TUN_GATEWAY && !a.startsWith('127.')))].slice(0, 2)
}

/**
 * Работает ли другой VPN. У виртуальной карты нет заводского адреса, но его нет и у подключения по логину (PPPoE).
 * Разница в том, что рядом с VPN остаётся обычный путь в интернет: по нему он и ходит к своему серверу.
 */
export async function findOtherVpn(before: ServiceProxy[], own: string[] = []): Promise<'proxy' | 'tunnel' | null> {
  const list = await routes()
  const all = os.networkInterfaces()
  const virtual = (name: string) => /tun|tap|vpn|wireguard|happ/i.test(name) || !!all[name]?.some((a) => /^00:(00:00:00:00:00|ff:)/i.test(a.mac))
  const out = bestRoute(list, '1.1.1.1')
  const name = out && out.via !== LOCAL ? nameOf(out.via) : null
  if (name && !own.includes(name) && virtual(name)) {
    const real = defaults(list).map((r) => nameOf(r.via)).some((n) => n !== null && n !== name && !virtual(n))
    if (real) return 'tunnel'
  }
  const ports = new Set(before.flatMap((s) => Object.values(s.proxies).filter(isLocal).map((p) => p.port)))
  for (const p of ports) if (await portAlive(p)) return 'proxy'
  return null
}
