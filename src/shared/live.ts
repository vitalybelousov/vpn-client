import type { Ping } from './vpn.ts'

/** Столько же, сколько видно на графике: 90 проверок раз в две секунды. */
const WINDOW_MS = 180_000
/** Между соседними проверками не больше шести секунд. Дольше бывает только после сна или поиска замены. */
const NEIGHBOUR_MS = 10_000
/** По одной-двум проверкам о ровности судить рано. */
const MIN_PAIRS = 5

export interface PingStats {
  mean: number
  max: number
  /** Насколько в среднем отличаются соседние ответы. null, если проверок пока мало. */
  jitter: number | null
}

/** Показатели текущего сервера за последние минуты. После смены сервера счёт начинается заново. */
export function pingStats(pings: Ping[]): PingStats | null {
  const from = (pings.at(-1)?.t ?? 0) - WINDOW_MS
  const list = pings.slice(pings.findLastIndex((p) => p.switched) + 1).filter((p) => p.t >= from)
  const ok = list.filter((p) => p.ms !== null).map((p) => p.ms!)
  if (!ok.length) return null
  let sum = 0
  let pairs = 0
  for (let i = 1; i < list.length; i++) {
    const a = list[i - 1]!
    const b = list[i]!
    // Ответ по новому соединению с прежними не сравниваем: это другой замер.
    if (a.ms === null || b.ms === null || b.shaky || b.t - a.t > NEIGHBOUR_MS) continue
    sum += Math.abs(b.ms - a.ms)
    pairs++
  }
  return { mean: ok.reduce((a, b) => a + b, 0) / ok.length, max: Math.max(...ok), jitter: pairs >= MIN_PAIRS ? sum / pairs : null }
}

export const jitterWord = (ms: number) => (ms <= 10 ? 'ровно' : ms <= 30 ? 'почти ровно' : ms <= 60 ? 'скачет' : 'сильно скачет')

const UNITS = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ']
const whole = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })
const tenth = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })

export function bytes(n: number): string {
  let i = 0
  // Сравниваем с 999,5, чтобы не получить «1 000 МБ» или «1 024 МБ».
  while (n >= 999.5 && i < UNITS.length - 1) {
    n /= 1024
    i++
  }
  return `${(i >= 2 && n < 9.95 ? tenth : whole).format(n)} ${UNITS[i]}`
}
