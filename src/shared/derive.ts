import { compareRanked, computeMetrics, exclusionReason, rank, screeningVerdict, type Ranked } from './metrics.ts'
import type { Metrics, NodeView, RunView, Series } from './types.ts'

export type Category = 'none' | 'active' | 'passed' | 'rejected' | 'error'
export type Tone = 'idle' | 'wait' | 'run' | 'good' | 'warn' | 'high' | 'bad' | 'stop'

export interface StatusInfo {
  tone: Tone
  label: string
  /** Пояснение для подсказки и панели. */
  hint: string | null
  category: Category
  progress: number | null
}

const nf0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })
const nf1 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 })

export const fmtMs = (v: number | null) => (v === null ? '—' : nf0.format(v))
/** Одна цифра после запятой нужна только маленьким значениям. */
export const fmtFine = (v: number | null) => (v === null ? '—' : v < 10 ? nf1.format(v) : nf0.format(v))
export const fmtPct = (v: number | null) => (v === null ? '—' : `${v > 0 && v < 10 ? nf1.format(v) : nf0.format(v)}%`)

export function plural(n: number, one: string, few: string, many: string) {
  const a = Math.abs(n) % 100
  const b = a % 10
  return a > 10 && a < 20 ? many : b === 1 ? one : b > 1 && b < 5 ? few : many
}
export const count = (n: number, one: string, few: string, many: string) => `${nf0.format(n)} ${plural(n, one, few, many)}`

export function metricsOf(series: Series | null, thresholdMs: number): Metrics | null {
  return series && series.probes.length ? computeMetrics(series.probes, series.planned, thresholdMs) : null
}

export function categoryOf(n: NodeView, thresholdMs: number): Category {
  switch (n.status) {
    case 'connect-error':
    case 'auth-error':
    case 'endpoint-error':
      return 'error'
    case 'queued':
    case 'connecting':
    case 'screening':
      return 'active'
    default:
      break
  }
  if (!n.screening || n.screening.probes.length < 3) return n.status === 'done' ? 'passed' : 'none'
  return screeningVerdict(n.screening.probes, thresholdMs).verdict === 'passed' ? 'passed' : 'rejected'
}

export function statusOf(n: NodeView, thresholdMs: number, exclusion: string | null, recommended: boolean, paused = false): StatusInfo {
  const live: Tone = paused ? 'wait' : 'run'
  const category = categoryOf(n, thresholdMs)
  const make = (tone: Tone, label: string, hint: string | null = null, progress: number | null = null): StatusInfo => ({ tone, label, hint, category, progress })
  const v = n.screening && n.screening.probes.length === 3 ? screeningVerdict(n.screening.probes, thresholdMs) : null
  switch (n.status) {
    case 'idle':
      return make('idle', 'Не проверен')
    case 'queued':
      return make('wait', 'В очереди')
    case 'connecting':
      return make(live, 'Подключение')
    case 'screening':
      return make(live, `Отсев ${n.screening?.probes.length ?? 0} из 3`)
    case 'detail-queued':
      return make('wait', 'Ждёт проверки')
    case 'detail': {
      const done = n.series?.probes.length ?? 0
      const planned = n.series?.planned ?? 1
      return make(live, `${done} из ${planned}`, null, done / planned)
    }
    case 'connect-error':
      return make('bad', n.series ? 'Перестал отвечать' : 'Не подключился', n.statusDetail ?? null)
    case 'auth-error':
      return make('bad', 'Ключ не принят', n.statusDetail ?? null)
    case 'endpoint-error':
      return make('warn', 'Ошибка точки', `${n.statusDetail ?? 'Тестовая точка не ответила как ожидалось'}. Сам сервер может работать.`)
    case 'stopped':
      return make('stop', 'Остановлен', 'Проверка остановлена до конца серии')
    case 'interrupted':
      return make('stop', 'Прерван', n.statusDetail ?? null)
    case 'done':
      if (recommended) return make('good', 'Рекомендован', 'Самый стабильный среди проверенных')
      if (n.series?.state === 'dropped') return make('idle', 'Не в финале', exclusion)
      if (exclusion) return make('warn', 'Вне рейтинга', exclusion)
      if (n.series?.short) return make('good', 'Короткий тест', 'По короткому тесту не вошёл в пятёрку лучших')
      return make('good', 'Проверен', v?.warning ?? null)
    case 'screened':
      if (!v) return make('idle', 'Не проверен')
      if (v.verdict === 'above') return make('high', 'Выше порога', `В порог ${thresholdMs} мс уложилось меньше двух проб из трёх`)
      if (v.verdict === 'insufficient') return make('bad', 'Мало ответов', 'Недостаточно ответов: меньше двух успешных проб из трёх')
      if (n.statusDetail) return make('idle', 'Не в финале', n.statusDetail)
      return v.warning ? make('warn', 'Прошёл', `${v.warning}. Подробной проверки ещё не было.`) : make('good', 'Прошёл', 'Подробной проверки ещё не было')
  }
}

/** Ключ последнего прогона: серии с другим адресом или методом в общий рейтинг не идут. */
export function latestProfile(nodes: NodeView[]): string | null {
  let best: Series | null = null
  for (const n of nodes) if (n.series && (!best || n.series.startedAt > best.startedAt)) best = n.series
  return best?.profileKey ?? null
}

export interface Row {
  node: NodeView
  metrics: Metrics | null
  exclusion: string | null
  status: StatusInfo
  /** Место в рейтинге с единицы. */
  place: number | null
}

export interface Board {
  rows: Row[]
  ranked: Ranked[]
  leader: Ranked | null
}

export function buildBoard(nodes: NodeView[], run: RunView, thresholdMs: number): Board {
  const profile = latestProfile(nodes)
  const ranked = rank(nodes, thresholdMs, profile)
  const places = new Map(ranked.map((r, i) => [r.node.id, i + 1]))
  // Короткий тест быстрого поиска для рекомендации не годится: лидер должен пройти полную серию.
  const top = ranked[0]
  const leader = run.phase === 'finished' && top && !top.node.series!.short ? top : null
  // Пока идёт быстрый поиск, места короткого теста не показываем: финалисты ещё не вошли в рейтинг.
  const searching = run.mode === 'quick' && !['finished', 'stopped', 'failed'].includes(run.phase)
  const rows = nodes.map((node) => {
    const metrics = metricsOf(node.series, thresholdMs)
    const exclusion = exclusionReason(node.series, metrics, profile)
    return { node, metrics, exclusion, place: searching && node.series?.short ? null : (places.get(node.id) ?? null), status: statusOf(node, thresholdMs, node.series ? exclusion : null, leader?.node.id === node.id, run.phase === 'paused') }
  })
  return { rows, ranked, leader }
}

/** Кого можно взять в «Авто»: сначала прошедшие полную серию. Меньше двух серверов смысла не имеют. */
export function autoCandidates(ranked: Ranked[]): NodeView[] {
  const full = ranked.filter((r) => !r.node.series!.short)
  return (full.length >= 2 ? full : ranked).map((r) => r.node)
}

export type SortKey = 'order' | 'name' | 'status' | 'median' | 'p95' | 'jitter' | 'failures' | 'score'

const TONE_ORDER: Record<Category, number> = { passed: 0, active: 1, none: 2, rejected: 3, error: 4 }

/** По умолчанию: сначала рейтинг, ниже остальные с причиной. Пустые значения всегда внизу. */
export function sortRows(rows: Row[], key: SortKey, desc: boolean): Row[] {
  const dir = desc ? -1 : 1
  const byOrder = (a: Row, b: Row) => a.node.order - b.node.order
  const num = (get: (r: Row) => number | null | undefined) => (a: Row, b: Row) => {
    const x = get(a) ?? null
    const y = get(b) ?? null
    if (x === null || y === null) return x === y ? byOrder(a, b) : x === null ? 1 : -1
    return (x - y) * dir || byOrder(a, b)
  }
  const list = [...rows]
  switch (key) {
    case 'order':
      return list.sort((a, b) => byOrder(a, b) * dir)
    case 'name':
      return list.sort((a, b) => a.node.name.localeCompare(b.node.name, 'ru', { numeric: true }) * dir || byOrder(a, b))
    case 'status':
      return list.sort((a, b) => (TONE_ORDER[a.status.category] - TONE_ORDER[b.status.category]) * dir || a.status.label.localeCompare(b.status.label, 'ru') * dir || byOrder(a, b))
    case 'median':
      return list.sort(num((r) => r.metrics?.median))
    case 'p95':
      return list.sort(num((r) => r.metrics?.p95))
    case 'jitter':
      return list.sort(num((r) => r.metrics?.jitter))
    case 'failures':
      return list.sort(num((r) => r.metrics?.failurePct))
    case 'score':
      return list.sort((a, b) => {
        if (a.place !== null && b.place !== null) return compareRanked({ node: a.node, metrics: a.metrics! }, { node: b.node, metrics: b.metrics! }) * dir
        if (a.place !== null || b.place !== null) return a.place !== null ? -1 : 1
        const m = (r: Row) => (r.metrics ? 0 : 1)
        return m(a) - m(b) || TONE_ORDER[a.status.category] - TONE_ORDER[b.status.category] || byOrder(a, b)
      })
  }
}

/** Объяснение выбора только на измеренных числах. */
export function explainLeader(ranked: Ranked[]): string {
  const top = ranked[0]
  if (!top) return ''
  const m = top.metrics
  const parts = [
    m.failures === 0
      ? `Из ${count(m.attempts, 'запроса', 'запросов', 'запросов')} успешны все.`
      : `Из ${count(m.attempts, 'запроса', 'запросов', 'запросов')} не удалось ${nf0.format(m.failures)}.`,
    `В 95% случаев ответ пришёл за ${fmtMs(m.p95)} мс или быстрее. Jitter ${fmtFine(m.jitter)} мс.`,
  ]
  const faster = ranked.slice(1).filter((r) => Math.round(r.metrics.median!) < Math.round(m.median!)).sort((a, b) => a.metrics.median! - b.metrics.median!)[0]
  if (faster) {
    const f = faster.metrics
    const why = [
      f.spikes > m.spikes ? count(f.spikes, 'скачок', 'скачка', 'скачков') : null,
      f.failures > m.failures ? `${count(f.failures, 'сбой', 'сбоя', 'сбоев')}` : null,
      `P95 ${fmtMs(f.p95)} мс`,
    ].filter(Boolean)
    parts.push(`У «${faster.node.name}» медиана ниже, ${fmtMs(f.median)} мс, но ${why.join(', ')}.`)
  }
  return parts.join(' ')
}

/** Почему рекомендации нет. */
export function explainNoLeader(rows: Row[]): string {
  const errors = rows.filter((r) => r.status.category === 'error').length
  const rejected = rows.filter((r) => r.status.category === 'rejected').length
  const unstable = rows.filter((r) => r.node.series && r.node.series.state !== 'dropped' && r.exclusion).length
  if (errors === rows.length) return 'Ни один сервер не подключился. Проверьте интернет, срок подписки и выключен ли VPN.'
  const parts = [
    errors ? `${count(errors, 'сервер не подключился', 'сервера не подключились', 'серверов не подключились')}` : null,
    rejected ? `${count(rejected, 'не прошёл отсев', 'не прошли отсев', 'не прошли отсев')}` : null,
    unstable ? `${count(unstable, 'серия не набрала', 'серии не набрали', 'серий не набрали')} 95% успешных проб` : null,
  ].filter(Boolean)
  return `Подходящих серверов нет${parts.length ? `: ${parts.join(', ')}` : ''}. Попробуйте поднять порог или повторить позже.`
}

export function fmtEta(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 50) return `около ${Math.max(5, Math.round(s / 5) * 5)} с`
  const min = Math.max(1, Math.round(s / 60))
  return `около ${nf0.format(min)} мин`
}
