import { spread, STEADY_SPREAD } from './metrics.ts'
import type { AppState, QualityView, ServerView } from './vpn.ts'

/** Ровность от 1 до 4: насколько плохие ответы отстоят от обычного. */
export function steadiness(q: QualityView): { level: 1 | 2 | 3 | 4; text: string } | null {
  const s = spread(q)
  if (s === null) return null
  return s <= 12 ? { level: 4, text: 'ровно' } : s <= STEADY_SPREAD ? { level: 3, text: 'почти ровно' } : s <= 90 ? { level: 2, text: 'скачет' } : { level: 1, text: 'сильно скачет' }
}

/** Как работает включённый сервер. Те же слова, что и в его строке списка. */
export const steadyWord = ({ servers, connection }: AppState): string | null => {
  const q = servers.find((x) => x.id === connection.server?.id)?.quality
  return (q?.ok && steadiness(q)?.text) || null
}

export type Level = 'steady' | 'almost' | 'rough' | 'bad' | 'silent' | 'unknown'
export const LEVELS: { id: Level; name: string; bars: number }[] = [
  { id: 'steady', name: 'Ровно', bars: 4 },
  { id: 'almost', name: 'Почти ровно', bars: 3 },
  { id: 'rough', name: 'Скачет', bars: 2 },
  { id: 'bad', name: 'Сильно скачет', bars: 1 },
  { id: 'silent', name: 'Не отвечает', bars: 0 },
  { id: 'unknown', name: 'Неизвестно', bars: 0 },
]
const BY_BARS: Record<1 | 2 | 3 | 4, Level> = { 4: 'steady', 3: 'almost', 2: 'rough', 1: 'bad' }

export function levelOf(s: Pick<ServerView, 'quality'>): Level {
  const q = s.quality
  if (!q) return 'unknown'
  // Отвечал, но терял запросы: в списке такой подписан «нестабилен».
  if (!q.ok) return q.median === null ? 'silent' : 'bad'
  const x = steadiness(q)
  return x ? BY_BARS[x.level] : 'unknown'
}

export function levelLabel(levels: Level[]): string {
  const on = LEVELS.filter((l) => levels.includes(l.id))
  if (on.length === LEVELS.length) return 'Любая стабильность'
  if (!on.length) return 'Ничего не выбрано'
  return on.length === 1 ? on[0]!.name : `${on[0]!.name} и ещё ${on.length - 1}`
}

/** Чем ровнее, тем выше, равные по отклику. Подведший недавно стоит после ровных, но выше тех, о ком известно меньше. */
const place = (s: ServerView): number => {
  const level = levelOf(s)
  if (level === 'silent') return 8
  if (level === 'unknown') return s.quality ? 5 : 6
  if (!s.quality!.ok) return 7
  return s.failed ? 4 : 4 - steadiness(s.quality!)!.level
}
const byPlace = (a: ServerView, b: ServerView) => place(a) - place(b) || (a.quality?.median ?? 0) - (b.quality?.median ?? 0)

export type Stage = NonNullable<AppState['search']>['stage']
export interface Group {
  id: 'top' | 'main' | 'testing' | 'queue' | 'rest'
  title: string
  items: ServerView[]
}

/** Близкие отклики во время проверки то и дело меняются местами, поэтому сравниваем их грубо. */
const rough = (s: ServerView) => Math.round((s.quality?.median ?? Infinity) / 10)
const byMs = (a: ServerView, b: ServerView) => {
  const [x, y] = [rough(a), rough(b)]
  return x === y ? 0 : x - y
}

/**
 * Раскладывает список на части. Сверху включённый и запасные, а во время проверки те, кто прошёл дальше.
 * all — все серверы, лучшие впереди; shown — прошедшие поиск и фильтры. Верхняя часть от фильтров не зависит.
 */
export function groupServers(all: ServerView[], shown: ServerView[], activeId: string | null, reserves: string[], stage: Stage | null): Group[] {
  const active = all.filter((x) => x.id === activeId)
  const list = shown.filter((x) => x.id !== activeId)
  const now: Group = { id: 'top', title: 'Сейчас включён', items: active }
  const some = (g: Group[]) => g.filter((x) => x.items.length)
  if (stage === 'screening') {
    const waiting = (x: ServerView) => x.stale || (x.testing ? x.testing.progress === null : !x.quality)
    const running = (x: ServerView) => !!x.testing && x.testing.progress !== null
    const done = list.filter((x) => !running(x) && !waiting(x))
    return some([
      now,
      { id: 'main', title: 'Отвечают', items: done.filter((x) => x.quality?.ok).sort(byMs) },
      { id: 'testing', title: 'Проверяются', items: list.filter(running) },
      { id: 'queue', title: 'Ждут очереди', items: list.filter((x) => !running(x) && waiting(x)) },
      { id: 'rest', title: 'Не отвечают', items: done.filter((x) => !x.quality?.ok) },
    ])
  }
  if (stage === 'short' || stage === 'final') {
    const on = (x: ServerView) => !!x.testing || (!x.stale && !!x.quality?.ok && x.quality.tier === stage)
    const order = (x: ServerView) => (!x.testing ? 0 : x.testing.progress !== null ? 1 : 2)
    return some([
      now,
      { id: 'main', title: stage === 'short' ? 'Быстрые, проверяю дальше' : 'Лучшие, проверяю минуту', items: list.filter(on).sort((a, b) => (stage === 'short' ? order(a) - order(b) : 0) || byMs(a, b)) },
      { id: 'rest', title: 'Не прошли дальше', items: list.filter((x) => !on(x)).sort((a, b) => Number(!a.quality?.ok) - Number(!b.quality?.ok) || byMs(a, b)) },
    ])
  }
  const spare = reserves.flatMap((id) => all.filter((x) => x.id === id && id !== activeId))
  const top = activeId ? [...active, ...spare] : all.filter((x) => x.quality?.ok && x.quality.tier === 'final').slice(0, 5)
  return some([
    { id: 'top', title: !activeId ? 'Лучшие по последней проверке' : spare.length ? 'Включён и запасные' : 'Сейчас включён', items: top },
    { id: 'rest', title: top.length ? 'Остальные' : 'Все серверы', items: shown.filter((x) => !top.includes(x)).sort(byPlace) },
  ])
}
