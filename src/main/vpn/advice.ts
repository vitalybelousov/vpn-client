import { jumpRuns, median } from '../../shared/metrics.ts'

/** За сколько времени судим о сервере. Столько же показывает график. */
export const ADVICE_MS = 180_000

export interface Sample {
  t: number
  ms: number | null
  /** Ответ пришёл только со второй попытки. */
  shaky: boolean
}

export interface Health {
  median: number
  /** Сколько раз отклик сильно подскакивал. Несколько плохих ответов подряд — один раз. */
  jumps: number
  /** Сколько проверок осталось без ответа или потребовало второй попытки. */
  lost: number
}

/** Как сервер вёл себя за последнее время. null, если наблюдали слишком мало, чтобы судить. */
export function health(samples: Sample[], now: number, windowMs: number, everyMs: number): Health | null {
  const list = samples.filter((s) => s.t >= now - windowMs)
  // Первая проверка в окне бывает и на целый промежуток позже его начала.
  const late = Math.max(windowMs * 0.15, everyMs * 1.2)
  if (!list.length || list[0]!.t > now - windowMs + late || list.length < (windowMs / everyMs) * 0.7) return null
  const sorted = list.flatMap((s) => (s.ms === null ? [] : [s.ms])).sort((a, b) => a - b)
  const med = median(sorted)
  if (med === null) return null
  // Скачки считаем от спокойных ответов, а не от медианы: запасные чаще проверяются в плохую минуту, и медиана сама была бы скачком.
  const calm = sorted[Math.floor((sorted.length - 1) / 4)]!
  // Ответ со второй попытки уже посчитан потерянным, вторым наказанием он не станет.
  return { median: med, jumps: jumpRuns(list.map((s) => (s.shaky ? null : s.ms)), calm).length, lost: list.filter((s) => s.ms === null || s.shaky).length }
}

/** rough — скачет или теряет ответы, slow — стал намного медленнее, чем при проверке. */
export type Trouble = 'rough' | 'slow'

/** still — о сервере уже предупредили. Чтобы предложение не мигало, уходит оно позже, чем появляется. */
export function troubleOf(h: Health, tested: number | null, still = false): Trouble | null {
  if (h.jumps >= (still ? 2 : 4) || h.lost >= (still ? 2 : 3)) return 'rough'
  return tested !== null && h.median >= tested + (still ? 30 : 60) && h.median >= tested * (still ? 1.25 : 1.5) ? 'slow' : null
}

export interface Advice {
  id: string
  why: Trouble
}

/** Столько миллисекунд отклика запасной должен выигрывать, чтобы ради него стоило прерывать связь. */
const GAIN_MS = 40
/** Во сколько миллисекунд отклика обходится каждый скачок и каждый потерянный ответ за время наблюдения. */
const cost = (h: Health) => h.median + 30 * h.jumps + 40 * h.lost

/**
 * Стоит ли предложить другой сервер. Запасной должен быть и ровным, и заметно лучше.
 * Если вместе с включённым скачет большинство запасных, дело в сети человека, и смена сервера не поможет.
 */
export function advise(active: Health | null, tested: number | null, reserves: { id: string; health: Health | null }[], current: Advice | null = null): Advice | null {
  const why = active && troubleOf(active, tested, current !== null)
  if (!why) return null
  // Предложенный сервер ещё не успели рассмотреть заново: решать рано.
  if (current && reserves.some((r) => r.id === current.id && !r.health)) return { ...current, why }
  const known = reserves.flatMap((r) => (r.health ? [{ id: r.id, h: r.health }] : []))
  // Одну вторую попытку запасному прощаем: между редкими проверками его соединение могла закрыть и сама точка.
  const even = known.filter((r) => !r.h.jumps && r.h.lost <= 1)
  if ((known.length - even.length) * 2 > known.length) return null
  const kept = current && even.find((r) => r.id === current.id)
  if (kept && cost(kept.h) < cost(active)) return { id: kept.id, why }
  const best = even.sort((a, b) => cost(a.h) - cost(b.h))[0]
  return best && cost(best.h) + GAIN_MS <= cost(active) ? { id: best.id, why } : null
}
