// Типы, общие для главного процесса, preload и интерфейса.
// Здесь намеренно нет ни одного поля с секретами: renderer получает только NodeView.

export type Protocol = 'vless' | 'vmess' | 'trojan' | 'shadowsocks' | 'hysteria2'

export type Method = 'https' | 'wss'

export type ProbeStatus =
  | 'ok'
  | 'timeout'
  | 'error'
  /** Тестовая точка ответила неожиданным кодом (429, 5xx, редирект…). */
  | 'endpoint'

export interface Probe {
  /** Порядковый номер попытки в серии, с единицы. */
  seq: number
  /** Фактический старт попытки, мс от начала серии. */
  at: number
  /** Длительность в мс без округления. null, если ожидаемого ответа не было. */
  ms: number | null
  status: ProbeStatus
  /** Перед этой пробой соединение открывалось заново: пару для jitter не строим. */
  afterReconnect: boolean
  /** Краткая причина сбоя без адресов и ключей. */
  detail?: string
}

export type Verdict = 'passed' | 'above' | 'insufficient'

export type NodeStatus =
  | 'idle'
  | 'queued'
  | 'connecting'
  | 'screening'
  | 'screened'
  | 'detail-queued'
  | 'detail'
  | 'done'
  | 'connect-error'
  | 'auth-error'
  | 'endpoint-error'
  | 'stopped'
  | 'interrupted'

/** dropped — досрочно остановлена быстрым поиском: в пятёрку лучших сервер уже не попадает. */
export type SeriesState = 'running' | 'complete' | 'stopped' | 'interrupted' | 'failed' | 'dropped'

export interface ConnectTiming {
  /** Подключение через сервер до готового TLS-канала с тестовой точкой, мс. */
  connectMs: number
  /** Первый (прогревочный) запрос, мс. В статистику не входит. */
  warmupMs: number
}

export interface Series {
  id: string
  state: SeriesState
  planned: number
  method: Method
  /** Адрес тестовой точки без логина, пароля и параметров запроса. */
  endpoint: string
  /** Серии с разным ключом нельзя сравнивать между собой. */
  profileKey: string
  startedAt: number
  timing: ConnectTiming | null
  reconnects: number
  /** Точка сама закрывала соединение без ошибки пробы. */
  serverCloses: number
  probes: Probe[]
  note?: string
  /** Короткий тест быстрого поиска. В рейтинге стоит ниже полных серий. */
  short?: boolean
}

export interface Screening {
  probes: Probe[]
  timing: ConnectTiming | null
  profileKey: string
}

export interface Metrics {
  attempts: number
  success: number
  planned: number
  median: number | null
  mean: number | null
  min: number | null
  max: number | null
  p95: number | null
  jitter: number | null
  failures: number
  timeouts: number
  otherErrors: number
  failurePct: number | null
  spikes: number
  /** Большие скачки, несколько плохих ответов подряд считаются за один. */
  jumps: number
  aboveThreshold: number
  score: number | null
}

export interface NodeView {
  id: string
  order: number
  name: string
  altNames: string[]
  protocol: Protocol
  transport: string
  security: string
  warnings: string[]
  hasLink: boolean
  status: NodeStatus
  statusDetail?: string
  screening: Screening | null
  series: Series | null
}

export interface SkippedEntry {
  position: number
  label: string
  reason: string
}

export interface ImportSummary {
  sourceName: string
  sourceKind: 'url' | 'text' | 'file' | 'clipboard'
  canRefresh: boolean
  total: number
  unique: number
  duplicates: number
  skipped: SkippedEntry[]
  notices: string[]
}

export interface Settings {
  thresholdMs: number
  /** Быстрый поиск: отсев, короткий тест, минутный финал пяти лучших. */
  quick: boolean
  samples: 30 | 60 | 100
  concurrency: number
  method: Method
  httpsUrl: string
  wssUrl: string
  intervalMs: number
  timeoutMs: number
  connectTimeoutMs: number
  maxRps: number
}

export const DEFAULT_HTTPS_URL = 'https://www.gstatic.com/generate_204'

export const DEFAULT_SETTINGS: Settings = {
  thresholdMs: 400,
  quick: true,
  samples: 100,
  concurrency: 8,
  method: 'https',
  httpsUrl: DEFAULT_HTTPS_URL,
  wssUrl: '',
  intervalMs: 500,
  timeoutMs: 2000,
  connectTimeoutMs: 5000,
  maxRps: 20,
}

/** scan — только отсев: три пробы на сервер, чтобы быстро найти живые. */
export type RunMode = 'scan' | 'quick' | 'full' | 'detail' | 'compare'

export type RunPhase = 'idle' | 'preparing' | 'screening' | 'detail' | 'final' | 'compare' | 'paused' | 'finished' | 'stopped' | 'failed'

export type PauseReason = 'endpoint' | 'offline' | 'sleep' | 'network-change'

export interface RunView {
  phase: RunPhase
  mode: RunMode | null
  /** Сколько серверов участвует в прогоне. */
  total: number
  screened: number
  passed: number
  rejected: number
  errors: number
  detailTotal: number
  detailDone: number
  /** null, пока данных для прогноза недостаточно. */
  etaMs: number | null
  progress: number
  pause: { reason: PauseReason; message: string; affected: number } | null
  message: string | null
  method: Method
  endpoint: string
  startedAt: number | null
}

export interface Comparison {
  id: string
  startedAt: number
  items: { nodeId: string; name: string; series: Series }[]
}

export interface AppInfo {
  version: string
  coreName: string
  coreVersion: string
  platform: string
  testMode: boolean
}

export interface AppSnapshot {
  info: AppInfo
  settings: Settings
  source: ImportSummary | null
  nodes: NodeView[]
  run: RunView
  comparisons: Comparison[]
}

export interface StatePatch {
  nodes?: NodeView[]
  run?: RunView
  comparisons?: Comparison[]
}

export type ImportResult = { ok: true; snapshot: AppSnapshot } | { ok: false; error: string; hint?: string; offerDevice?: boolean }

export type SimpleResult = { ok: true } | { ok: false; error: string }
