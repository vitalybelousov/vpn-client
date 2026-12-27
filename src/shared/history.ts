/** Почему сервер включился. */
export type HistoryWhy =
  /** Его выбрал человек. */
  | 'user'
  /** Человек нажал «Подключить», сервер выбран по проверкам. */
  | 'best'
  /** Выбранный человеком сервер не ответил. */
  | 'fallback'
  /** Прежний сервер подвёл. */
  | 'replaced'
  /** Человек сменил сервер, не отключаясь. */
  | 'switched'
  /** Приложение вернуло подключение после перезапуска. */
  | 'again'

/** Чем закончилось, если закончил не человек. */
export type HistoryEnd = 'died' | 'shaky' | 'lost'

/** Одно непрерывное использование сервера. */
export interface HistoryItem {
  at: number
  /** null, пока сервер включён. */
  to: number | null
  name: string
  why: HistoryWhy
  end?: HistoryEnd
}

export interface HistoryView extends HistoryItem {
  /** null, если сервера больше нет в подписке. */
  id: string | null
}

/** Сколько помним. */
export const HISTORY_MS = 7 * 24 * 3600_000
const MAX_ITEMS = 300
/** Перерыв короче этого — перезапуск, а не отключение. */
const RESTART_MS = 60_000

const WHY: Record<HistoryWhy, string> = { user: 'Включили вы', best: 'Выбран как лучший', fallback: 'Выбранный вами не ответил', replaced: 'Заменил прежний сервер', switched: 'Переключили вы', again: 'Подключён снова' }
const END: Record<HistoryEnd, string> = { died: 'Перестал отвечать', shaky: 'Терял запросы', lost: 'Подключение прервалось' }

export const historyText = (x: Pick<HistoryItem, 'why' | 'end'>) => (x.end ? END[x.end] : WHY[x.why])

/** Новые записи в начале. */
export function pruned<T extends HistoryItem>(list: T[], now: number): T[] {
  return list.filter((x) => (x.to ?? now) > now - HISTORY_MS).slice(0, MAX_ITEMS)
}

/** Закрывает то, что было включено. */
export function closed<T extends HistoryItem>(list: T[], at: number, end?: HistoryEnd): T[] {
  return list.map((x) => (x.to === null ? { ...x, to: Math.max(at, x.at), ...(end ? { end } : {}) } : x))
}

export function opened<T extends HistoryItem & { fp: string }>(list: T[], item: T, end?: HistoryEnd): T[] {
  const last = list[0]
  if (item.why === 'again' && last && last.fp === item.fp && item.at - (last.to ?? item.at) < RESTART_MS) {
    const { end: _end, ...rest } = last
    return [{ ...rest, to: null } as T, ...list.slice(1)]
  }
  return pruned([item, ...closed(list, item.at, end)], item.at)
}

const midnight = (t: number, back = 0) => {
  const d = new Date(t)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime()
}

/** Сколько VPN работал сегодня. */
export function todayMs(list: HistoryItem[], now: number): number {
  const from = midnight(now)
  return list.reduce((sum, x) => sum + Math.max(0, (x.to ?? now) - Math.max(from, x.at)), 0)
}

export type HistoryRow = { at: number; ms: number; item: HistoryView | null }

/** Строки по дням, новые сверху. item = null — VPN был выключен. */
export function historyDays(list: HistoryView[], now: number): { title: string; rows: HistoryRow[] }[] {
  const rows: HistoryRow[] = []
  list.forEach((x, i) => {
    const next = i ? list[i - 1]!.at : now
    const gap = x.to === null ? 0 : next - x.to
    if (gap >= RESTART_MS) rows.push({ at: x.to!, ms: gap, item: null })
    rows.push({ at: x.at, ms: (x.to ?? now) - x.at, item: x })
  })
  const day = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long' })
  const days = new Map<string, HistoryRow[]>()
  for (const r of rows) {
    const title = r.at >= midnight(now) ? 'Сегодня' : r.at >= midnight(now, 1) ? 'Вчера' : day.format(r.at)
    days.set(title, [...(days.get(title) ?? []), r])
  }
  return [...days].map(([title, rows]) => ({ title, rows }))
}
