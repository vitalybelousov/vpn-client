import { computeMetrics } from '../../shared/metrics.ts'
import { trail } from '../../shared/trail.ts'
import type { QualityView } from '../../shared/vpn.ts'
import type { Sample } from './advice.ts'

/** Меньше ответов о ровности не говорят: один случайный скачок решал бы всё. */
export const RATE_MIN = 20
/** Судим по последним ответам: у включённого это полторы минуты, у запасных почти четыре. */
const RATE_LAST = 45

/** Один потерянный ответ — точка на графике, а два подряд значат, что сервер молчит. */
export const SILENT_RUN = 2
/** Сколько последних проверок подряд осталось без ответа. */
export const lostInRow = (samples: Sample[]) => samples.length - 1 - samples.findLastIndex((s) => s.ms !== null)

/**
 * Оценка по регулярным проверкам, той же мерой, что и при подборе. null, если ответов пока мало или сервер молчит.
 * Ответ со второй попытки считается потерянным, но один такой прощаем: старое соединение могла закрыть и сама точка.
 */
export function rate(samples: Sample[]): QualityView | null {
  const list = samples.slice(-RATE_LAST)
  if (list.length < RATE_MIN || lostInRow(list) >= SILENT_RUN) return null
  const probes = list.map((s, i) => ({ seq: i + 1, at: s.t, ms: s.shaky ? null : s.ms, status: s.ms === null || s.shaky ? ('timeout' as const) : ('ok' as const), afterReconnect: false }))
  const m = computeMetrics(probes, probes.length, Infinity)
  if (m.median === null) return null
  return { tier: 'final', ok: true, median: m.median, p95: m.p95, jitter: m.jitter, failurePct: (Math.max(0, m.failures - 1) / m.attempts) * 100, jumps: m.jumps, trail: trail(probes, m.median), at: list.at(-1)!.t }
}
