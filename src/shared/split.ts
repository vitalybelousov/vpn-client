import type { VpnMode } from './vpn.ts'

/** vpn — через VPN, direct — мимо него. */
export type Route = 'vpn' | 'direct'

/** Запись, а не просто путь: позже к приложению добавятся другие отметки. */
export interface AppRule {
  /** Настоящий путь к папке приложения, без косой черты в конце. */
  path: string
  name: string
  route: Route
}

export interface SiteRule {
  /** Имя сайта, как его читает человек, IP-адрес или подсеть. */
  address: string
  route: Route
}

export interface Split {
  /** Куда идёт всё, для чего нет правила. */
  rest: Route
  apps: AppRule[]
  sites: SiteRule[]
}

export interface InstalledApp {
  path: string
  name: string
  icon: string | null
}

export const NO_SPLIT: Split = { rest: 'vpn', apps: [], sites: [] }

export const opposite = (r: Route): Route => (r === 'vpn' ? 'direct' : 'vpn')

/** Приложения различимы только в режиме «Весь трафик»: остальные правила для них сейчас не действуют. */
const active = (s: Split, mode: VpnMode) => [...s.sites, ...(mode === 'tun' ? s.apps : [])]

/** Выбрано «только выбранное», но через VPN ничего не пойдёт. */
export const nothingChosen = (s: Split, mode: VpnMode) => s.rest === 'direct' && !active(s, mode).some((r) => r.route === 'vpn')

/** Короткий ответ на вопрос «что идёт через VPN». */
export function splitSummary(s: Split, russianDirect: boolean, mode: VpnMode): string {
  if (nothingChosen(s, mode)) return 'пока ничего'
  if (s.rest === 'direct') return 'только выбранное'
  const all = mode === 'tun' ? 'весь трафик' : 'браузеры и программы'
  const except = active(s, mode).some((r) => r.route === 'direct')
  if (!except && !russianDirect) return all
  return `${mode === 'tun' ? 'всё' : all}, кроме ${except ? 'выбранного' : 'российских сайтов'}`
}
