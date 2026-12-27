import type { VpnMode } from './vpn.ts'

/** vpn — через VPN, direct — мимо него. */
export type Route = 'vpn' | 'direct'

export interface AppRule {
  /** Настоящий путь к папке приложения, без косой черты в конце. */
  path: string
  name: string
  route: Route
  /** Без VPN в интернет не выпускать. Бывает только вместе с route: 'vpn'. */
  guard?: true
}

/** Что можно выбрать для программы. guard — «Только через VPN». */
export type AppChoice = Route | 'guard'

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

/** Программы, которые нельзя выпускать без VPN. */
export const guarded = (s: Split): AppRule[] => s.apps.filter((a) => a.route === 'vpn' && a.guard)

/** «Claude и ChatGPT», а если программ много, то «Claude, ChatGPT и ещё 3». */
export function nameList(names: string[]): string {
  if (!names.length) return 'Выбранные программы'
  if (names.length > 3) return `${names.slice(0, 2).join(', ')} и ещё ${names.length - 2}`
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} и ${names.at(-1)}`
}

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
