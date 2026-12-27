import { expect, test } from 'vitest'
import { computeMetrics, exclusionReason, isSteady, jitter, jumpRuns, p95, rank, screeningVerdict } from '../../src/shared/metrics.ts'
import type { NodeView, Probe, ProbeStatus, Series } from '../../src/shared/types.ts'

type P = number | 'timeout' | 'error' | 'endpoint'
const probes = (list: P[], reconnectAt: number[] = []): Probe[] =>
  list.map((v, i) => ({
    seq: i + 1, at: i * 500, ms: typeof v === 'number' ? v : null, status: (typeof v === 'number' ? 'ok' : v) as ProbeStatus, afterReconnect: reconnectAt.includes(i + 1),
  }))
const series = (list: P[], extra: Partial<Series> = {}): Series => ({
  id: 's', state: 'complete', planned: list.length, method: 'https', endpoint: 'x', profileKey: 'k', startedAt: 0, timing: null, reconnects: 0, serverCloses: 0, probes: probes(list), ...extra,
})
const node = (id: string, s: Series, order = 0): NodeView => ({
  id, order, name: id, altNames: [], protocol: 'vless', transport: 'TCP', security: 'TLS', warnings: [], hasLink: true, status: 'done', screening: null, series: s,
})

test('jitter: пример из задания и отсутствие пар', () => {
  expect(jitter(probes([50, 60, 55]))).toBe(7.5)
  expect(jitter(probes([50]))).toBeNull()
  expect(jitter(probes([50, 'timeout', 60]))).toBeNull()
  expect(jitter([])).toBeNull()
})

test('jitter не соединяет пары через сбой и переподключение', () => {
  expect(jitter(probes([50, 'timeout', 500, 510]))).toBe(10)
  expect(jitter(probes([50, 52, 500, 510], [3]))).toBe((2 + 10) / 2)
  // Пропуск в номерах тоже разрывает пару.
  const p = probes([50, 60, 70])
  p[2]!.seq = 5
  expect(jitter(p)).toBe(10)
})

test('P95 берёт позицию ceil(0,95 × N)', () => {
  const seq = (n: number) => Array.from({ length: n }, (_, i) => i + 1)
  expect(p95(seq(100))).toBe(95)
  expect(p95(seq(20))).toBe(19)
  expect(p95(seq(30))).toBe(29)
  expect(p95(seq(60))).toBe(57)
  expect(p95([7])).toBe(7)
  expect(p95([])).toBeNull()
})

test('медиана, среднее, сбои, скачки и ответы выше порога', () => {
  const m = computeMetrics(probes([50, 60, 70, 80, 130, 131, 450, 'timeout', 'error', 'endpoint']), 10, 400)
  expect(m.median).toBe(80)
  expect(m.min).toBe(50)
  expect(m.max).toBe(450)
  expect(m.mean).toBeCloseTo(971 / 7)
  expect(m).toMatchObject({ attempts: 10, success: 7, failures: 3, timeouts: 1, otherErrors: 2, spikes: 2, aboveThreshold: 1 })
  expect(m.failurePct).toBeCloseTo(30)
  expect(computeMetrics(probes([50, 60, 70, 80]), 4, 400).median).toBe(65)
})

test('без успешных проб нет нулевой задержки', () => {
  const m = computeMetrics(probes(['timeout', 'timeout', 'error']), 3, 400)
  expect(m).toMatchObject({ median: null, mean: null, min: null, max: null, p95: null, jitter: null, score: null, success: 0, failurePct: 100 })
})

test('рейтинг: формула, 2% сбоев добавляют 80 мс', () => {
  const list: P[] = Array.from({ length: 100 }, () => 100)
  expect(computeMetrics(probes(list), 100, 400).score).toBe(100)
  list[10] = 'timeout'
  list[50] = 'timeout'
  expect(computeMetrics(probes(list), 100, 400).score).toBeCloseTo(180)
})

test('стабильные 68–72 мс выигрывают у 50 мс со скачком до 350 на каждой десятой', () => {
  const stable = series(Array.from({ length: 100 }, (_, i) => 68 + (i % 5)))
  const spiky = series(Array.from({ length: 100 }, (_, i) => (i % 10 === 9 ? 350 : 50)))
  const r = rank([node('скачет', spiky, 0), node('стабильный', stable, 1)], 400, 'k')
  expect(r.map((x) => x.node.id)).toEqual(['стабильный', 'скачет'])
  expect(r[1]!.metrics.median).toBe(50)
  expect(r[1]!.metrics.p95).toBe(350)
})

test('стабильность важнее отклика, но в балансе с ним', () => {
  const wave = (base: number, lost: number[] = []) => series(Array.from({ length: 130 }, (_, i): P => (lost.includes(i) ? 'timeout' : base + (i % 2) * 4)))
  const order = (...l: [string, Series][]) => rank(l.map(([id, s], i) => node(id, s, i)), 400, 'k').map((x) => x.node.id)
  // Ближний теряет ответы и уступает ровному, но очень далёкий за одну ровность не побеждает.
  expect(order(['ближний с потерями', wave(40, [20, 60, 100])], ['далёкий', wave(260)], ['ровный', wave(110)])).toEqual(['ровный', 'ближний с потерями', 'далёкий'])
  // При одинаковой ровности решает отклик.
  expect(order(['дальше', wave(110)], ['ближе', wave(60)])).toEqual(['ближе', 'дальше'])
})

test('одиночный большой скачок прощается, повторные стоят дорого', () => {
  const at = (jumps: number[]) => computeMetrics(probes(Array.from({ length: 130 }, (_, i) => (jumps.includes(i) ? 478 : 58))), 130, 400)
  expect(at([50])).toMatchObject({ jumps: 1, score: 58, jitter: 0 })
  expect(isSteady(at([50]))).toBe(true)
  // P95 таких скачков не видит: их меньше пяти процентов.
  const many = at([20, 40, 60, 80, 100])
  expect(many).toMatchObject({ jumps: 5, p95: 58 })
  expect(many.score!).toBeGreaterThan(58 + 200)
  expect(isSteady(many)).toBe(false)
  // Плохие ответы подряд — один скачок, потерянный ответ его не делит.
  expect(jumpRuns([50, 300, 310, null, 300, 50, 400], 50)).toEqual([[1, 2, 4], [6]])
  expect(jumpRuns([50, 150, 150], 50)).toEqual([])
})

test('оценка не ниже P95, иначе досрочный отсев выбрасывал бы лучших', () => {
  for (const list of [[50, 60, 55], [10, 400, 10, 10], [70, 70, 'timeout', 70, 71]] as P[][]) {
    const m = computeMetrics(probes(list), list.length, 400)
    expect(m.score).toBeGreaterThanOrEqual(m.p95!)
  }
})

test('в рейтинг входят только законченные серии с 95% успехов и определённым jitter', () => {
  const good: P[] = Array.from({ length: 100 }, () => 60)
  const at95 = good.map((v, i) => (i < 5 ? 'timeout' : v)) as P[]
  const at94 = good.map((v, i) => (i < 6 ? 'timeout' : v)) as P[]
  const reason = (s: Series) => exclusionReason(s, computeMetrics(s.probes, s.planned, 400), 'k')
  expect(reason(series(at95))).toBeNull()
  expect(reason(series(at94))).toMatch(/95%/)
  expect(reason(series(good, { state: 'stopped' }))).toMatch(/остановлена/)
  expect(reason(series(good, { profileKey: 'другой' }))).toMatch(/другими/)
  expect(reason(series([60]))).toMatch(/jitter/)
  expect(rank([node('a', series(at94))], 400, 'k')).toHaveLength(0)
})

test('при равном показателе решают сбои, затем медиана', () => {
  // 80 + 0 + 0 против 40 + 0 + 40 × 1%.
  const a = series(Array.from({ length: 100 }, () => 80))
  const b = series(Array.from({ length: 100 }, (_, i) => (i === 0 ? 'timeout' : 40)))
  const r = rank([node('со сбоем', b, 0), node('без сбоев', a, 1)], 400, 'k')
  expect(r[0]!.metrics.score).toBeCloseTo(r[1]!.metrics.score!)
  expect(r[0]!.node.id).toBe('без сбоев')
})

test.each<[P[], string, boolean]>([
  [[85, 510, 93], 'passed', true],
  [[420, 410, 90], 'above', false],
  [[400, 400, 'timeout'], 'passed', true],
  [[400, 400, 400], 'passed', false],
  [[400.01, 400.01, 90], 'above', false],
  [[90, 'timeout', 'timeout'], 'insufficient', false],
  [[90, 500, 'timeout'], 'above', false],
  [['error', 'error', 'error'], 'insufficient', false],
])('отсев 2 из 3: %j → %s', (list, verdict, warned) => {
  const v = screeningVerdict(probes(list), 400)
  expect(v.verdict).toBe(verdict)
  expect(v.warning !== null).toBe(warned)
})

test('порог пересчитывается по сохранённым пробам', () => {
  const p = probes([420, 410, 90])
  expect(screeningVerdict(p, 400).verdict).toBe('above')
  expect(screeningVerdict(p, 420).verdict).toBe('passed')
})
