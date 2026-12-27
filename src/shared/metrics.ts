import type { Metrics, NodeView, Probe, Series, Verdict } from './types.ts'

export const SPIKE_OVER_MEDIAN_MS = 50
export const MIN_SUCCESS_SHARE = 0.95
/** Настолько выше обычного отклика ответ считается большим скачком: его уже слышно в звонке и видно в игре. */
export const JUMP_MS = 100
/** Во сколько миллисекунд отклика обходится каждый большой скачок после первого. */
const JUMP_COST_MS = 25

/**
 * Оценка сервера в миллисекундах, меньше — лучше: обычный отклик и штрафы за неровность.
 * Стабильность важнее отклика, поэтому каждый штраф вдвое тяжелее самой задержки, а один процент потерь стоит 40 мс.
 * Один большой скачок прощаем: его часто даёт Wi‑Fi. Повторные стоят дорого, хотя P95 их и не замечает.
 * Оценка никогда не ниже P95: на этом держится досрочный отсев в быстром поиске.
 */
export function stabilityScore(m: Pick<Metrics, 'median' | 'p95' | 'jitter' | 'failurePct'> & { jumps?: number }): number | null {
  if (m.median === null || m.p95 === null || m.jitter === null || m.failurePct === null) return null
  return m.median + 2 * (m.p95 - m.median) + 4 * m.jitter + LOSS_MS * m.failurePct + JUMP_COST_MS * Math.max(0, (m.jumps ?? 0) - 1)
}

/** Во сколько миллисекунд отклика обходится каждый процент потерянных ответов. */
export const LOSS_MS = 40

export function median(sorted: number[]): number | null {
  const n = sorted.length
  if (!n) return null
  const mid = n >> 1
  return n % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** Значение на позиции ceil(0.95 × N), нумерация с единицы. */
export function p95(sorted: number[]): number | null {
  const n = sorted.length
  // 0.95 × 20 в двоичной арифметике может дать 19.000000000000004, поэтому считаем в целых.
  return n ? sorted[Math.ceil((95 * n) / 100) - 1]! : null
}

/** Большие скачки: номера плохих ответов, идущие подряд — один скачок. Потерянный ответ (null) скачок не обрывает. */
export function jumpRuns(values: (number | null)[], med: number): number[][] {
  const runs: number[][] = []
  let open = false
  values.forEach((v, i) => {
    if (v === null) return
    if (v <= med + JUMP_MS) return void (open = false)
    if (open) runs.at(-1)!.push(i)
    else runs.push([i])
    open = true
  })
  return runs
}

/** Насколько плохие ответы отстоят от обычного. По этому числу список пишет «ровно» или «скачет». */
export const spread = (m: Pick<Metrics, 'median' | 'p95' | 'jitter' | 'failurePct'> & { jumps?: number }): number | null =>
  m.median === null || m.p95 === null ? null : m.p95 - m.median + (m.jitter ?? 0) + (m.failurePct ?? 0) * 10 + 10 * Math.max(0, (m.jumps ?? 0) - 1)

/** Дальше этого сервер уже «скачет». */
export const STEADY_SPREAD = 35
export const isSteady = (m: Parameters<typeof spread>[0]) => (spread(m) ?? Infinity) <= STEADY_SPREAD

/** Среднее |разностей| соседних успешных проб. Через пропуск, ошибку и переподключение пары не строим. */
export function jitter(probes: Probe[]): number | null {
  let sum = 0
  let pairs = 0
  for (let i = 1; i < probes.length; i++) {
    const a = probes[i - 1]!
    const b = probes[i]!
    if (a.status !== 'ok' || b.status !== 'ok' || b.afterReconnect || b.seq !== a.seq + 1) continue
    sum += Math.abs(b.ms! - a.ms!)
    pairs++
  }
  return pairs ? sum / pairs : null
}

export function computeMetrics(probes: Probe[], planned: number, thresholdMs: number): Metrics {
  const ok = probes.filter((p) => p.status === 'ok').map((p) => p.ms!)
  const sorted = [...ok].sort((a, b) => a - b)
  const attempts = probes.length
  const failures = attempts - ok.length
  const timeouts = probes.filter((p) => p.status === 'timeout').length
  const med = median(sorted)
  const p = p95(sorted)
  const jumps = med === null ? [] : jumpRuns(probes.map((x) => (x.status === 'ok' ? x.ms : null)), med)
  // Единственный скачок в ровность не входит: пары с ним пропускаем.
  const calm = jumps.length === 1 ? jitter(probes.filter((_, i) => !jumps[0]!.includes(i))) : null
  const j = calm ?? jitter(probes)
  const failurePct = attempts ? (failures / attempts) * 100 : null
  return {
    attempts,
    success: ok.length,
    planned,
    median: med,
    mean: ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : null,
    min: sorted[0] ?? null,
    max: sorted.at(-1) ?? null,
    p95: p,
    jitter: j,
    failures,
    timeouts,
    otherErrors: failures - timeouts,
    failurePct,
    spikes: med === null ? 0 : ok.filter((v) => v > med + SPIKE_OVER_MEDIAN_MS).length,
    aboveThreshold: ok.filter((v) => v > thresholdMs).length,
    jumps: jumps.length,
    score: stabilityScore({ median: med, p95: p, jitter: j, failurePct, jumps: jumps.length }),
  }
}

export interface ScreeningVerdict {
  verdict: Verdict
  within: number
  failed: number
  /** Прошёл, но одна из проб не удалась или вышла за порог. */
  warning: string | null
}

export function screeningVerdict(probes: Probe[], thresholdMs: number): ScreeningVerdict {
  const ok = probes.filter((p) => p.status === 'ok')
  const within = ok.filter((p) => p.ms! <= thresholdMs).length
  const failed = probes.length - ok.length
  const verdict: Verdict = ok.length < 2 ? 'insufficient' : within < 2 ? 'above' : 'passed'
  let warning: string | null = null
  if (verdict === 'passed') {
    if (failed) warning = 'Одна из трёх проб не удалась'
    else if (within < probes.length) warning = 'Одна из трёх проб выше порога'
  }
  return { verdict, within, failed, warning }
}

/** Причина, по которой серия не участвует в рейтинге. null — участвует. */
export function exclusionReason(series: Series | null, m: Metrics | null, profileKey: string | null): string | null {
  if (!series || !m) return 'Нет подробной проверки'
  if (series.state === 'running') return 'Проверка ещё идёт'
  if (series.state === 'stopped') return 'Серия остановлена'
  if (series.state === 'interrupted') return 'Серия прервана'
  if (series.state === 'failed') return series.note ?? 'Серия не завершена'
  if (series.state === 'dropped') return series.note ?? 'Не прошёл в финал'
  if (profileKey !== null && series.profileKey !== profileKey) return 'Измерен с другими настройками'
  if (m.success / Math.max(1, m.attempts) < MIN_SUCCESS_SHARE) return 'Меньше 95% успешных проб'
  if (m.jitter === null || m.score === null) return 'Недостаточно соседних проб для jitter'
  return null
}

export interface Ranked {
  node: NodeView
  metrics: Metrics
}

/** Полная серия всегда выше короткой: она проверена дольше. */
export const compareRanked = (a: Ranked, b: Ranked) =>
  Number(a.node.series?.short ?? false) - Number(b.node.series?.short ?? false) ||
  a.metrics.score! - b.metrics.score! ||
  a.metrics.failurePct! - b.metrics.failurePct! ||
  a.metrics.median! - b.metrics.median! ||
  a.node.order - b.node.order

export function rank(nodes: NodeView[], thresholdMs: number, profileKey: string | null): Ranked[] {
  return nodes
    .filter((n) => n.series)
    .map((node) => ({ node, metrics: computeMetrics(node.series!.probes, node.series!.planned, thresholdMs) }))
    .filter((r) => exclusionReason(r.node.series, r.metrics, profileKey) === null)
    .sort(compareRanked)
}
