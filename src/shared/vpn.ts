import type { HistoryView } from './history.ts'
import type { PlanView } from './plan.ts'
import type { Trail } from './trail.ts'
import type { AppChoice, InstalledApp, Route, Split } from './split.ts'

export type VpnMode = 'proxy' | 'tun'

/**
 * off — выключен; starting — подключается; on — работает; switching — меняет сервер;
 * offline — нет интернета; searching — серверы молчат, ищем замену; lost — сервер молчит, менять запрещено.
 */
export type VpnPhase = 'off' | 'starting' | 'on' | 'switching' | 'offline' | 'searching' | 'lost' | 'stopping'

export interface Ping {
  t: number
  ms: number | null
  /** Ответ пришёл только со второй попытки. */
  shaky: boolean
  switched?: boolean
}

export interface LogEntry {
  at: number
  text: string
  tone: 'info' | 'good' | 'warn' | 'bad'
}

/** Байты, прошедшие через VPN с момента подключения. */
export interface Traffic {
  down: number
  up: number
}

/** Защита программ, которые нельзя выпускать без VPN. */
export interface GuardView {
  /** on — VPN работает, защита наготове; failed — включить её не удалось; held — VPN прервался, программы закрыты. */
  state: 'on' | 'failed' | 'held'
  /** Туннель защиты сам не работает, поэтому интернет закрыт для всех. */
  all: boolean
  apps: string[]
}

export interface ConnectionView {
  phase: VpnPhase
  mode: VpnMode
  error: { text: string; canForce: boolean } | null
  since: number | null
  server: { id: string; name: string } | null
  reserves: { id: string; name: string; ms: number | null; checked: boolean }[]
  /** Включённый сервер сбоит, а этот запасной работает лучше: стоит ли переключиться, решает человек. */
  advice: { id: string; name: string; why: 'rough' | 'slow' } | null
  pings: Ping[]
  exit: { ip: string; country: string | null } | null
  /** null, пока ядро не сообщило счётчики. */
  traffic: Traffic | null
  log: LogEntry[]
  /** Выбор программ изменился после подключения и подействует только после нового. */
  appsOutdated: boolean
  /** null, если защищать нечего. */
  guard: GuardView | null
}

export interface QualityView {
  tier: 'scan' | 'short' | 'final'
  ok: boolean
  median: number | null
  p95: number | null
  jitter: number | null
  failurePct: number
  jumps?: number
  /** Последние ответы для графика. Поля нет, если проверяла прежняя версия или сервер не ответил. */
  trail?: Trail
  at: number
  reason?: string
}

export interface ServerView {
  id: string
  name: string
  protocol: string
  /** Место в списке «лучшие впереди», с единицы. null, если ещё не проверен или не отвечает. */
  place: number | null
  quality: QualityView | null
  /** Идёт проверка этого сервера: доля сделанных проб от 0 до 1, null — ждёт очереди. Показатели при этом уже обновляются. */
  testing: { progress: number | null } | null
  /** Показатели прошлой проверки: в этой до сервера ещё не дошли. */
  stale: boolean
  /** Недавно подвёл во время работы, поэтому стоит ниже остальных. */
  failed: boolean
}

export interface SearchView {
  kind: 'scan' | 'quick'
  stage: 'preparing' | 'screening' | 'short' | 'final' | 'paused'
  progress: number
  etaMs: number | null
  /** Сколько серверов уже проверено на этом шаге. */
  done: number
  total: number
}

/** Замер скорости интернета. Пока его не запускали или сменился сервер, вместо него null. */
export interface SpeedView {
  stage: 'down' | 'up' | 'done' | 'failed'
  /** Мбит/с. null, пока судить рано или измерить не удалось. */
  down: number | null
  up: number | null
  /** Доля замера от 0 до 1. */
  progress: number
  at: number
  error: string | null
}

export interface UpdateView {
  /** null, если открыть удалось только ошибку: файл не подошёл. */
  version: string | null
  notes: string[]
  installing: boolean
  error: string | null
}

export interface AppState {
  version: string
  os: 'mac' | 'win'
  testMode: boolean
  source: { name: string; updatedAt: number; canRefresh: boolean; total: number; skipped: number; busy: boolean; /** Последнее обновление не удалось. */ error: string | null; saved: boolean; plan: PlanView | null; /** Какую страницу провайдера можно открыть. */ link: 'site' | 'support' | null } | null
  locked: boolean
  servers: ServerView[]
  connection: ConnectionView
  search: SearchView | null
  /** Чем закончился последний подбор. */
  searchNote: { text: string; bad: boolean; bestId?: string } | null
  speed: SpeedView | null
  /** Какие серверы и сколько работали за последнюю неделю, новые впереди. */
  history: HistoryView[]
  prefs: { mode: VpnMode; autoSwitch: boolean; russianDirect: boolean; split: Split }
  update: UpdateView | null
}

export type Reply = { ok: true; /** Чем закончилось, если итог заранее неизвестен. */ text?: string } | { ok: false; error: string; hint?: string; offerDevice?: boolean }

export interface Bridge {
  state(): Promise<AppState>
  onState(cb: (s: AppState) => void): () => void
  importText(text: string): Promise<Reply>
  importClipboard(): Promise<Reply>
  registerDevice(): Promise<Reply>
  refresh(): Promise<Reply>
  /** Открывает в браузере страницу, которую прислал провайдер. */
  openProvider(): Promise<Reply>
  forget(): Promise<Reply>
  /** id = null — выбрать лучший сервер самому. */
  connect(id: string | null, force?: boolean): Promise<Reply>
  disconnect(): Promise<Reply>
  /** Предложение сменить сервер не нужно: какое-то время не напоминать. */
  dismissAdvice(): Promise<Reply>
  search(): Promise<Reply>
  /** То же, но в конце сам переходит на лучший сервер, а если VPN выключен, включает его. */
  searchAndConnect(): Promise<Reply>
  stopSearch(): Promise<Reply>
  /** Измеряет скорость: через текущий сервер, а если VPN выключен, то без него. */
  measureSpeed(): Promise<Reply>
  stopSpeed(): Promise<Reply>
  setPrefs(p: Partial<Omit<AppState['prefs'], 'split'>>): Promise<Reply>
  /** Куда идёт всё, для чего нет своего правила. */
  setRest(route: Route): Promise<Reply>
  /** Добавляет или меняет адреса, null — убирает. В тексте может быть сразу несколько. */
  routeSites(text: string, route: Route | null): Promise<Reply>
  routeApp(path: string, route: AppChoice | null): Promise<Reply>
  installedApps(): Promise<InstalledApp[]>
  /** Программа не из списка: открывает окно выбора. */
  chooseApp(route: Route): Promise<Reply>
  /** Подключается заново к тому же серверу. */
  reconnect(): Promise<Reply>
  /** Снимает защиту после сбоя: программы снова выходят в интернет напрямую. */
  release(): Promise<Reply>
  copyReport(): Promise<Reply>
  installUpdate(): Promise<Reply>
  chooseUpdate(): Promise<Reply>
  checkUpdate(): Promise<Reply>
  dismissUpdate(): Promise<Reply>
  /** Окошко в строке меню: показать большое окно, закрыться, сообщить свою высоту. */
  openWindow(): Promise<Reply>
  onPopup(cb: (open: boolean) => void): () => void
  closePopup(): Promise<Reply>
  resizePopup(height: number): Promise<Reply>
  quit(): Promise<Reply>
}

export const METHODS = ['state', 'importText', 'importClipboard', 'registerDevice', 'refresh', 'openProvider', 'forget', 'connect', 'disconnect', 'dismissAdvice', 'search', 'searchAndConnect', 'stopSearch', 'measureSpeed', 'stopSpeed', 'setPrefs', 'setRest', 'routeSites', 'routeApp', 'installedApps', 'chooseApp', 'reconnect', 'release', 'copyReport', 'installUpdate', 'chooseUpdate', 'checkUpdate', 'dismissUpdate', 'openWindow', 'closePopup', 'resizePopup', 'quit'] as const
export const CHANNEL = (m: string) => `tonnel:${m}`
