import type { ServerView } from './vpn.ts'

/** Страны сервера узнаём только по его названию: провайдер больше ничего о них не присылает. */
export interface Country {
  name: string
  flag: string
}

const A = 0x1f1e6
const flagOf = (code: string) => String.fromCodePoint(...[...code].map((c) => A + c.charCodeAt(0) - 65))
const plain = (s: string) => s.toLocaleLowerCase('ru').replaceAll('ё', 'е')
const shown = new Intl.DisplayNames(['ru'], { type: 'region', style: 'short', fallback: 'none' })

/** Там, где системное название звучит непривычно. */
const USUAL: Record<string, string> = { GB: 'Великобритания', KR: 'Южная Корея' }
const nameOf = (code: string) => USUAL[code] ?? shown.of(code)

/** Как ещё пишут страны, когда флага в названии нет. */
const ALIASES: Record<string, string> = { голландия: 'NL', англия: 'GB', америка: 'US', эмираты: 'AE', корея: 'KR', usa: 'US', uk: 'GB', holland: 'NL', england: 'GB', turkey: 'TR', 'czech republic': 'CZ' }

const byWord = (() => {
  const words = new Map<string, string>()
  const names = (['ru', 'en'] as const).flatMap((l) => (['short', 'long'] as const).map((style) => new Intl.DisplayNames([l], { type: 'region', style, fallback: 'none' })))
  for (let i = 0; i < 26 * 26; i++) {
    const code = String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))
    // Устаревшие коды вроде SU повторяют нынешние страны.
    if (code === 'ZZ' || new Intl.Locale(`und-${code}`).region !== code) continue
    for (const n of names) {
      const name = n.of(code)
      if (name) words.set(plain(name), code)
    }
  }
  for (const [word, code] of Object.entries(ALIASES)) words.set(word, code)
  return words
})()
// Длинные названия раньше, чтобы «Северная Корея» не стала просто Кореей.
const WORD = new RegExp(`(?<!\\p{L})(?:${[...byWord.keys()].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?!\\p{L})`, 'gu')

export const countryByCode = (code: string): Country => ({ name: nameOf(code) ?? code, flag: flagOf(code) })

/** Сервер с двумя флагами относится к обеим странам: какая из них выход, по названию не понять. */
export function countriesOf(server: string): Country[] {
  let codes = [...server.matchAll(/[\u{1F1E6}-\u{1F1FF}]{2}/gu)].map((m) => [...m[0]].map((c) => String.fromCharCode(c.codePointAt(0)! - A + 65)).join('')).filter((c) => shown.of(c))
  if (!codes.length) codes = [...plain(server).matchAll(WORD)].map((m) => byWord.get(m[0])!)
  return [...new Set(codes)].map((code) => ({ name: nameOf(code)!, flag: flagOf(code) }))
}

/** Страны из списка по алфавиту и сколько в каждой серверов. */
export function countryList(servers: Pick<ServerView, 'name'>[]): (Country & { count: number })[] {
  const all = new Map<string, Country & { count: number }>()
  for (const s of servers) for (const c of countriesOf(s.name)) all.set(c.name, { ...c, count: (all.get(c.name)?.count ?? 0) + 1 })
  return [...all.values()].sort((a, b) => a.name.localeCompare(b.name, 'ru'))
}
