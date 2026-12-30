import * as macApps from './mac/apps.ts'
import { macKeeper, type Keeper } from './mac/guard.ts'
import * as macHold from './mac/hold.ts'
import * as macNetwork from './mac/network.ts'
import type { ServiceProxy } from './mac/network.ts'
import { run } from './mac/shell.ts'
import * as macTun from './mac/tun.ts'
import type { TunHandle, TunOptions } from './mac/tun.ts'
import type { AppRule } from '../shared/split.ts'
import type { Os } from './vpn/config.ts'
import * as winApps from './win/apps.ts'
import { keeper as winKeeper } from './win/guard.ts'
import * as winNetwork from './win/network.ts'
import * as winTun from './win/tun.ts'

type Rule = Pick<AppRule, 'path'>

/** Всё, что приложение делает с системой. Остальной код не знает, Mac это или Windows. */
export interface System {
  os: Os
  /** Слова, которые различаются. */
  text: { noNetwork: string; proxyDenied: string; release: string; repairDns: string; notRestored: string; notApp: string; notReleased: string }
  keeper: Keeper

  // Сеть. Службы — это сети Mac, в Windows настройки одни на всех.
  listServices(): Promise<string[]>
  readProxy(service: string): Promise<ServiceProxy>
  proxyApplyScript(services: string[], port: number, restoreFile: string): string
  proxyRestoreScript(before: ServiceProxy[], port: number): Promise<string>
  applyScript(script: string): Promise<void>
  findOtherVpn(before: ServiceProxy[], own?: string[]): Promise<'proxy' | 'tunnel' | null>
  defaultInterface(): Promise<string | null>
  interfaceTo(ip: string): Promise<string | null>
  currentDns(): Promise<string[]>
  hasGlobalIpv6(): boolean
  /** Чем поменять DNS системы и чем вернуть. В Windows это не нужно: он принадлежит туннелю. */
  dnsScripts(services: string[]): Promise<{ apply: string; restore: string }>
  servicesWithTunnelDns(): Promise<string[]>

  // Туннель и защита программ
  startTun(o: TunOptions): Promise<TunHandle>
  runAsAdmin(script: string, signal?: AbortSignal, prompt?: string): Promise<void>
  releaseScript(): string
  barrierUp(): Promise<boolean>

  // Программы
  appPath: RegExp
  appDirs: string[]
  listApps(dirs?: string[], own?: string | null): Promise<macApps.FoundApp[]>
  resolveApp(path: string): Promise<string | null>
  displayNames(paths: string[]): Promise<string[]>
  iconOf(path: string): Promise<string | null>
  processesOf(app: Rule): Promise<string[]>
  /** Общие процессы системы, которые открывают сайты за эти программы. */
  sharedProcesses(apps: Rule[]): Promise<string[]>
}

const mac: System = {
  os: 'mac',
  text: {
    noNetwork: 'В macOS нет ни одного включённого сетевого подключения',
    proxyDenied: 'macOS не разрешила изменить настройки прокси. Войдите под администратором или выберите режим «Весь трафик»',
    release: 'Чтобы снять защиту и вернуть интернет, macOS просит пароль администратора.',
    repairDns: 'Прошлый сеанс оборвался. Чтобы вернуть обычный DNS, macOS просит пароль администратора.',
    notRestored: 'Не удалось вернуть сетевые настройки. Откройте «Системные настройки» → «Сеть» и проверьте прокси и DNS',
    notApp: 'Это не программа. Выберите файл из папки «Программы»',
    notReleased: 'Снять защиту не удалось. Повторите или перезагрузите Mac: после перезагрузки её не будет',
  },
  keeper: macKeeper,
  ...macNetwork,
  applyScript: async (script) => void (await run('/bin/sh', ['-c', script], 30_000)),
  startTun: macTun.startTun,
  runAsAdmin: macTun.runAsAdmin,
  releaseScript: macTun.releaseScript,
  barrierUp: macHold.barrierUp,
  appPath: /^\/.+\.app$/i,
  appDirs: macApps.APP_DIRS,
  listApps: macApps.listApps,
  resolveApp: macApps.resolveApp,
  displayNames: macApps.displayNames,
  iconOf: async (p) => p,
  processesOf: async (a) => macApps.processesOf(a),
  sharedProcesses: async (apps) => ((await Promise.all(apps.map((a) => macApps.usesWebKit(a.path)))).includes(true) ? [macApps.WEBKIT] : []),
}

const win: System = {
  os: 'win',
  text: {
    noNetwork: 'В Windows нет ни одного включённого сетевого подключения',
    proxyDenied: 'Windows не разрешила изменить настройки прокси. Возможно, их запретил администратор. Выберите режим «Весь трафик»',
    release: '',
    repairDns: '',
    notRestored: 'Не удалось вернуть сетевые настройки. Откройте «Параметры» → «Сеть и Интернет» → «Прокси» и выключите прокси. Если сайты не открываются и после этого, перезагрузите компьютер',
    notApp: 'Это не программа. Выберите файл .exe или ярлык',
    notReleased: 'Снять защиту не удалось. Повторите или перезагрузите компьютер: после перезагрузки её не будет',
  },
  keeper: winKeeper,
  ...winNetwork,
  // Туннель забирает IPv6 всегда: сеть может получить его и после подключения.
  hasGlobalIpv6: () => true,
  dnsScripts: async () => ({ apply: '', restore: '' }),
  servicesWithTunnelDns: async () => [],
  startTun: winTun.startTun,
  runAsAdmin: winTun.runAsAdmin,
  releaseScript: winTun.releaseScript,
  appPath: winApps.APP_PATH,
  appDirs: winApps.APP_DIRS,
  listApps: winApps.listApps,
  resolveApp: winApps.resolveApp,
  displayNames: winApps.displayNames,
  iconOf: winApps.iconOf,
  processesOf: winApps.processesOf,
  sharedProcesses: winApps.sharedProcesses,
}

/** На Linux работает стенд, он изображает Mac. */
export const sys: System = process.platform === 'win32' ? win : mac
