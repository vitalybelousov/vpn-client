import { randomUUID } from 'node:crypto'
import type {
  Comparison, ConnectTiming, Method, NodeStatus, PauseReason, Probe, RunMode, RunPhase, RunView, Screening, Series, Settings,
} from '../../shared/types.ts'
import { computeMetrics, exclusionReason, isSteady, screeningVerdict } from '../../shared/metrics.ts'
import type { CoreError } from '../core/coreErrors.ts'
import type { ProbeRoute } from '../probe/route.ts'
import { RouteError } from '../probe/tunnel.ts'
import { RateLimiter, sleep } from './limiter.ts'

export const SCREENING_PROBES = 3
/** Столько неудачных переподключений подряд терпим, прежде чем закончить серию досрочно. */
const MAX_RECONNECT_FAILURES = 5
/** Столько неожиданных ответов точки подряд на одном маршруте означают, что она закрыта для этого сервера. */
const MAX_ENDPOINT_STREAK = 5
const ENDPOINT_WINDOW_MS = 10_000

/** Быстрый поиск. */
export const FINALISTS = 5
const SHORT_PROBES = 30
const SHORT_INTERVAL_MS = 250
const QUICK_SCREEN_INTERVAL_MS = 150
/** Дольше короткий тест не тянем, если пятёрка уже набралась. */
const SHORT_BUDGET_MS = 45_000
/** Финалисты проверяются не меньше минуты. */
export const FINAL_MS = 65_000

export interface NodeState {
  id: string
  name: string
  status: NodeStatus
  statusDetail?: string
  screening: Screening | null
  series: Series | null
}

export interface RunnerDeps {
  createRoute(nodeId: string): ProbeRoute
  /** Причина из журнала ядра для маршрута, не раньше since (performance.now). */
  coreError(nodeId: string, since: number): CoreError | null
  /** Диагностика: есть ли вообще интернет. В измерениях не участвует. */
  checkInternet(): Promise<boolean>
  onNode(id: string): void
  onRun(): void
}

export interface RunConfig {
  mode: RunMode
  settings: Settings
  method: Method
  endpoint: string
  profileKey: string
  /** Длительность финала. Меняет только стенд, чтобы тесты шли быстрее. */
  finalMs?: number
}

class Stopped extends Error {}
class Paused extends Error {}

interface SeriesPlan {
  planned: number
  intervalMs: number
  short?: boolean
}

const PAUSE_TEXT: Record<Exclude<PauseReason, 'endpoint'>, string> = {
  offline: 'Похоже, пропал интернет: перестали отвечать все серверы сразу. Проверьте подключение. Начатые серии нужно повторить.',
  sleep: 'Компьютер засыпал во время проверки. Начатые серии нужно повторить, иначе цифры будут неверными.',
  'network-change': 'Сеть изменилась: другой Wi-Fi, кабель или включился VPN. Проверьте, что VPN выключен, и повторите начатые серии.',
}

export class Runner {
  readonly nodes: NodeState[]
  readonly config: RunConfig
  comparison: Comparison | null = null
  #deps: RunnerDeps
  #limiter: RateLimiter
  #abort = new AbortController()
  #epoch = new AbortController()
  #resume: (() => void) | null = null
  #resumed: Promise<void> = Promise.resolve()
  #generation = 0
  #phase: RunPhase = 'preparing'
  #pause: RunView['pause'] = null
  #message: string | null = null
  #queue: NodeState[] = []
  #startedAt = Date.now()
  #touched = new Set<string>()
  #before = new Map<string, Pick<NodeState, 'status' | 'statusDetail'>>()
  #finishedAt = new Map<string, number>()
  #probeTime = new WeakMap<Probe, number>()
  #active = new Set<string>()
  #endpointHits: { id: string; code: number; t: number }[] = []
  /** Уже вызывали общую паузу и после неё снова получили отказ: дальше считаем это свойством маршрута. */
  #endpointKnown = new Set<string>()
  #lastSuccess = performance.now()
  #failing = new Map<string, number>()
  #lastInternetCheck = -Infinity
  #checking: Promise<void> | null = null
  #screenTimes: number[] = []
  #gaps: number[] = []
  #detailIds = new Set<string>()
  #finalIds = new Set<string>()
  /** Короткие серии финалистов: вернём их, если финал остановят. */
  #shortSeries = new Map<string, Series>()
  #shortStarted = 0
  #coreDied = false

  constructor(nodes: NodeState[], config: RunConfig, deps: RunnerDeps) {
    this.nodes = nodes
    this.config = config
    this.#deps = deps
    this.#limiter = new RateLimiter(config.settings.maxRps)
  }

  get #signal() {
    return AbortSignal.any([this.#abort.signal, this.#epoch.signal])
  }

  get concurrency() {
    if (this.config.mode === 'compare') return this.nodes.length
    return this.#phase === 'final' ? Math.max(1, this.#finalIds.size) : this.config.settings.concurrency
  }

  // ───────────── управление ─────────────

  async run(): Promise<void> {
    for (const n of this.nodes) this.#before.set(n.id, { status: n.status, statusDetail: n.statusDetail })
    try {
      if (this.config.mode === 'compare') {
        await this.#runCompare()
      } else {
        let detail = this.nodes
        const quick = this.config.mode === 'quick'
        if (this.config.mode !== 'detail') {
          this.#setPhase('screening')
          for (const n of this.nodes) this.#set(n, 'queued')
          await this.#pool(this.nodes, (n) => this.#screen(n))
          detail = this.nodes.filter((n) => n.status === 'screened' && screeningVerdict(n.screening!.probes, this.config.settings.thresholdMs).verdict === 'passed')
        }
        if (this.config.mode === 'scan') {
          this.#setPhase('finished')
          return
        }
        if (quick) {
          await this.#runQuick(detail)
          this.#setPhase('finished')
          return
        }
        this.#setPhase('detail')
        for (const n of detail) {
          this.#detailIds.add(n.id)
          this.#set(n, 'detail-queued')
        }
        await this.#pool(detail, (n) => this.#detail(n, this.#fullPlan))
      }
      this.#setPhase('finished')
    } catch (e) {
      if (!(e instanceof Stopped)) throw e
      this.#markStopped()
      this.#setPhase(this.#coreDied ? 'failed' : 'stopped')
    } finally {
      this.#abort.abort()
    }
  }

  stop() {
    this.#abort.abort()
    this.#resume?.()
  }

  /** Ядро неожиданно завершилось: дальше измерять нечем. */
  coreDied() {
    this.#coreDied = true
    this.#message = 'Сетевое ядро неожиданно остановилось. Полученные цифры сохранены, запустите проверку ещё раз.'
    this.stop()
  }

  /** Внешняя пауза: сон компьютера, смена сети. */
  interrupt(reason: 'sleep' | 'network-change') {
    this.#doPause(reason, PAUSE_TEXT[reason])
  }

  resume() {
    if (!this.#pause) return
    this.#pause = null
    this.#epoch = new AbortController()
    this.#lastSuccess = performance.now()
    this.#failing.clear()
    this.#endpointHits = []
    const go = this.#resume
    this.#resume = null
    go?.()
    this.#deps.onRun()
  }

  // ───────────── общий ход ─────────────

  #setPhase(p: RunPhase) {
    this.#phase = p
    this.#deps.onRun()
  }

  #set(n: NodeState, status: NodeStatus, detail?: string) {
    n.status = status
    n.statusDetail = detail
    this.#deps.onNode(n.id)
    this.#deps.onRun()
  }

  get #finalMs() {
    return this.config.finalMs ?? FINAL_MS
  }

  get #finalProbes() {
    return Math.max(SHORT_PROBES * 2, Math.ceil(this.#finalMs / this.config.settings.intervalMs))
  }

  get #fullPlan(): SeriesPlan {
    const s = this.config.settings
    // Финалисты сравниваются не меньше минуты, даже если выбрано мало проб.
    const planned = this.config.mode === 'compare' ? Math.max(s.samples, Math.ceil(this.#finalMs / s.intervalMs)) : s.samples
    return { planned, intervalMs: s.intervalMs }
  }

  async #pool(nodes: NodeState[], work: (n: NodeState) => Promise<void>, skip?: (n: NodeState) => boolean) {
    this.#queue = [...nodes]
    // Пауза может вернуть узлы в очередь уже после того, как часть потоков закончила.
    while (this.#queue.length) {
      const workers = Array.from({ length: Math.min(this.concurrency, this.#queue.length) }, async () => {
        for (let n = this.#queue.shift(); n; n = this.#queue.shift()) {
          await this.#gate()
          if (skip?.(n)) continue
          this.#touched.add(n.id)
          this.#active.add(n.id)
          try {
            await work(n)
          } finally {
            this.#active.delete(n.id)
            this.#failing.delete(n.id)
            this.#finishedAt.set(n.id, performance.now())
          }
          // Пока выясняем, есть ли интернет, поток не заканчивает: узел может вернуться в очередь.
          if (this.#checking) await this.#checking
        }
      })
      const results = await Promise.allSettled(workers)
      const failed = results.find((r) => r.status === 'rejected')
      if (failed) throw failed.reason
    }
    if (this.#abort.signal.aborted) throw new Stopped()
  }

  /** Стоит, пока прогон на паузе. */
  async #gate() {
    while (this.#pause && !this.#abort.signal.aborted) await this.#resumed
    if (this.#abort.signal.aborted) throw new Stopped()
  }

  #check(signal: AbortSignal) {
    if (this.#abort.signal.aborted) throw new Stopped()
    if (signal.aborted) throw new Paused()
  }

  #doPause(reason: PauseReason, message: string) {
    if (this.#abort.signal.aborted || !['screening', 'detail', 'final', 'compare'].includes(this.#phase)) return
    if (this.#pause) {
      // Уснули или сменили сеть, пока стояли на паузе: начатые серии всё равно придётся повторить.
      if (reason !== 'endpoint') this.#generation++
      return
    }
    const now = performance.now()
    const requeue = (test: (n: NodeState, at: number) => boolean) => {
      for (const n of this.nodes) {
        const at = this.#finishedAt.get(n.id)
        if (at === undefined || this.#active.has(n.id) || this.#queue.includes(n) || !test(n, at)) continue
        this.#queue.push(n)
        this.#set(n, this.#phase === 'screening' ? 'queued' : 'detail-queued')
      }
    }
    if (reason === 'endpoint') {
      // Ответы точки во время её сбоя не относятся к серверам: убираем их и повторим после паузы.
      for (const n of this.nodes) {
        const s = this.#seriesOf(n)
        if (s?.state !== 'running') continue
        s.probes = s.probes.filter((p) => p.status !== 'endpoint' || now - (this.#probeTime.get(p) ?? 0) > ENDPOINT_WINDOW_MS)
        this.#deps.onNode(n.id)
      }
      for (const h of this.#endpointHits) this.#endpointKnown.add(h.id)
      if (this.#phase !== 'compare') requeue((n, at) => n.status === 'endpoint-error' && now - at < ENDPOINT_WINDOW_MS)
    } else {
      this.#generation++
      const since = this.#lastSuccess
      if (reason === 'offline' && this.#phase !== 'compare') requeue((n, at) => at >= since && (n.status === 'connect-error' || n.series?.state === 'failed'))
    }
    this.#pause = { reason, message, affected: this.#active.size }
    this.#resumed = new Promise((r) => (this.#resume = r))
    this.#epoch.abort()
    this.#deps.onRun()
  }

  #seriesOf(n: NodeState): Series | null {
    return this.config.mode === 'compare' ? (this.comparison?.items.find((i) => i.nodeId === n.id)?.series ?? null) : n.series
  }

  #markStopped() {
    for (const n of this.nodes) {
      const short = this.#shortSeries.get(n.id)
      if (short && n.series?.state !== 'complete') {
        // Финал остановлен: у финалиста остаётся законченная короткая серия.
        n.series = short
        this.#set(n, 'done')
        continue
      }
      const s = this.#seriesOf(n)
      if (s?.state === 'running') {
        s.state = 'stopped'
        s.note = this.#coreDied ? 'Прервана из-за остановки ядра' : 'Остановлена вручную'
      }
      if (this.config.mode === 'compare') {
        const b = this.#before.get(n.id)!
        this.#set(n, b.status, b.statusDetail)
      } else if (n.status === 'detail') {
        this.#set(n, 'stopped')
      } else if (n.status === 'detail-queued') {
        // До подробной проверки очередь не дошла: остаётся результат отсева или прежний статус.
        const b = this.#before.get(n.id)!
        if (['full', 'quick', 'scan'].includes(this.config.mode)) this.#set(n, 'screened')
        else this.#set(n, b.status, b.statusDetail)
      } else if (n.status === 'queued' || n.status === 'connecting' || n.status === 'screening') {
        const b = this.#before.get(n.id)!
        if (this.#touched.has(n.id)) {
          n.screening = null
          this.#set(n, 'stopped')
        } else this.#set(n, b.status === 'queued' ? 'idle' : b.status, b.statusDetail)
      }
    }
  }

  // ───────────── подключение ─────────────

  /** Подключение и прогрев. При временном сбое одна повторная попытка. */
  async #connect(n: NodeState, route: ProbeRoute, signal: AbortSignal, attempts = 2): Promise<ConnectTiming> {
    for (let attempt = 1; ; attempt++) {
      const since = performance.now()
      try {
        await this.#limiter.acquire(signal)
        this.#check(signal)
        const t = await route.connect(signal)
        this.#success(n)
        return t
      } catch (e) {
        this.#check(signal)
        if (!(e instanceof RouteError)) throw e
        if (e.kind === 'endpoint') {
          this.#endpointHit(n, (e as RouteError & { code?: number }).code ?? 0)
          this.#check(signal)
          throw new NodeFailure('endpoint-error', e.message)
        }
        if (e.kind === 'endpoint-tls') throw new NodeFailure('endpoint-error', e.message)
        // Журнал ядра приходит отдельным потоком, даём ему дойти.
        await sleep(40, signal)
        this.#check(signal)
        const core = this.#deps.coreError(n.id, since)
        this.#failure(n)
        if (core?.code === 'auth') throw new NodeFailure('auth-error', core.message)
        if (core?.code === 'certificate') throw new NodeFailure('connect-error', core.message)
        // В быстром поиске на молчащий сервер второй раз время не тратим.
        if (attempt >= attempts || (this.config.mode !== 'full' && this.config.mode !== 'detail' && e.kind === 'timeout')) {
          throw new NodeFailure(
            'connect-error',
            core && core.code !== 'unknown' && core.code !== 'closed'
              ? core.message
              : e.kind === 'timeout'
                ? `Нет ответа за ${this.config.settings.connectTimeoutMs / 1000} с`
                : 'Сервер разорвал соединение. Возможно, ключ неверный или просрочен',
          )
        }
        await sleep(300, signal)
        this.#check(signal)
      }
    }
  }

  // ───────────── быстрый отсев ─────────────

  async #screen(n: NodeState) {
    for (;;) {
      await this.#gate()
      const signal = this.#signal
      const route = this.#deps.createRoute(n.id)
      const t0 = performance.now()
      try {
        n.screening = null
        n.series = null
        this.#set(n, 'connecting')
        const timing = await this.#connect(n, route, signal)
        const screening: Screening = { probes: [], timing, profileKey: this.config.profileKey }
        n.screening = screening
        this.#set(n, 'screening')
        const start = performance.now()
        let reconnected = false
        let next = start
        for (let seq = 1; seq <= SCREENING_PROBES; seq++) {
          if (!route.ready) {
            reconnected = true
            const ok = await this.#connect(n, route, signal, 1).then(() => true, (e) => {
              if (e instanceof NodeFailure) return false
              throw e
            })
            if (!ok) {
              screening.probes.push({ seq, at: performance.now() - start, ms: null, status: 'error', afterReconnect: true, detail: 'Не удалось переподключиться' })
              this.#deps.onNode(n.id)
              continue
            }
          }
          await this.#probeInto(n, route, screening.probes, seq, start, reconnected, next, signal)
          next = start + screening.probes.at(-1)!.at + (this.config.mode === 'quick' || this.config.mode === 'scan' ? QUICK_SCREEN_INTERVAL_MS : this.config.settings.intervalMs)
          reconnected = false
        }
        const endpoint = screening.probes.filter((p) => p.status === 'endpoint').length
        this.#screenTimes.push(performance.now() - t0)
        if (endpoint >= 2) this.#set(n, 'endpoint-error', screening.probes.find((p) => p.status === 'endpoint')!.detail)
        else this.#set(n, 'screened')
        return
      } catch (e) {
        if (e instanceof Paused) {
          n.screening = null
          this.#set(n, 'queued')
          continue
        }
        if (!(e instanceof NodeFailure)) throw e
        this.#screenTimes.push(performance.now() - t0)
        n.screening = null
        this.#set(n, e.status, e.message)
        return
      } finally {
        route.close()
      }
    }
  }

  /** Одна проба в свой момент времени. Отставание не догоняем: следующая ждёт интервал от фактического старта. */
  async #probeInto(n: NodeState, route: ProbeRoute, out: Probe[], seq: number, start: number, afterReconnect: boolean, notBefore: number, signal: AbortSignal) {
    await sleep(notBefore - performance.now(), signal)
    this.#check(signal)
    await this.#limiter.acquire(signal)
    this.#check(signal)
    const t = performance.now()
    const r = await route.probe(signal)
    if (r.cancelled) {
      this.#check(signal)
      throw new Stopped()
    }
    const probe: Probe = { seq, at: t - start, ms: r.ms, status: r.status, afterReconnect, ...(r.detail ? { detail: r.detail } : {}) }
    this.#probeTime.set(probe, performance.now())
    out.push(probe)
    this.#deps.onNode(n.id)
    if (r.status === 'ok') this.#success(n)
    else if (r.status === 'endpoint') {
      this.#endpointHit(n, r.code ?? 0)
      this.#check(signal)
    } else this.#failure(n)
  }

  // ───────────── подробная проверка ─────────────

  #newSeries(plan: SeriesPlan): Series {
    const c = this.config
    return {
      ...(plan.short ? { short: true } : {}),
      id: randomUUID(), state: 'running', planned: plan.planned, method: c.method, endpoint: c.endpoint, profileKey: c.profileKey,
      startedAt: Date.now(), timing: null, reconnects: 0, serverCloses: 0, probes: [],
    }
  }

  async #detail(n: NodeState, plan: SeriesPlan, opts: { barrier?: () => Promise<void>; drop?: (s: Series) => string | null } = {}) {
    n.series = this.#newSeries(plan)
    this.#set(n, 'detail')
    const outcome = await this.#series(n, n.series, plan.intervalMs, opts.barrier, opts.drop)
    if (outcome) this.#set(n, outcome.status, outcome.message)
    else this.#set(n, 'done')
  }

  /** Полная серия на одном маршруте. Возвращает причину, если серию пришлось закончить досрочно. */
  async #series(n: NodeState, series: Series, interval: number, barrier?: () => Promise<void>, drop?: (s: Series) => string | null): Promise<NodeFailure | null> {
    let generation = this.#generation
    let route = this.#deps.createRoute(n.id)
    let start = 0
    let next = 0
    let reconnected = false
    let paused = false
    let fails = 0
    try {
      for (;;) {
        await this.#gate()
        const signal = this.#signal
        try {
          if (generation !== this.#generation) {
            // Сон, смена или обрыв сети: прежние пробы относятся к другим условиям.
            generation = this.#generation
            Object.assign(series, { probes: [], timing: null, reconnects: 0, serverCloses: 0, startedAt: Date.now() })
            route.close()
            route = this.#deps.createRoute(n.id)
            this.#deps.onNode(n.id)
          }
          if (!series.timing) {
            series.timing = await this.#connect(n, route, signal)
            if (barrier) await barrier()
            this.#check(signal)
            start = performance.now()
            series.startedAt = Date.now()
            next = start
            reconnected = false
          }
          while (series.probes.length < series.planned) {
            const reason = drop?.(series)
            if (reason) {
              series.state = 'dropped'
              series.note = reason
              return null
            }
            const last = series.probes.at(-1)
            const seq = (last?.seq ?? 0) + 1
            if (!route.ready) {
              // После паузы канал закрыли мы сами: сервер и точка тут ни при чём.
              if (!paused) {
                if (last && last.status !== 'ok') series.reconnects++
                else series.serverCloses++
              }
              paused = false
              reconnected = true
              try {
                await sleep(next - performance.now(), signal)
                await this.#connect(n, route, signal, 1)
                fails = 0
              } catch (e) {
                if (!(e instanceof NodeFailure)) throw e
                const p: Probe = { seq, at: performance.now() - start, ms: null, status: e.status === 'endpoint-error' ? 'endpoint' : 'error', afterReconnect: true, detail: e.message }
                this.#probeTime.set(p, performance.now())
                series.probes.push(p)
                this.#deps.onNode(n.id)
                next = performance.now() + interval
                if (++fails >= MAX_RECONNECT_FAILURES && series.probes.length < series.planned) {
                  return this.#giveUp(series, new NodeFailure(e.status, `Сервер перестал отвечать на пробе ${series.probes.length}`))
                }
                continue
              }
            }
            const before = last ? start + last.at : null
            await this.#probeInto(n, route, series.probes, seq, start, reconnected, next, signal)
            const p = series.probes.at(-1)!
            reconnected = false
            next = start + p.at + interval
            if (before !== null) this.#gap(start + p.at - before)
            const tail = series.probes.slice(-MAX_ENDPOINT_STREAK)
            if (tail.length === MAX_ENDPOINT_STREAK && tail.every((x) => x.status === 'endpoint')) {
              return this.#giveUp(series, new NodeFailure('endpoint-error', p.detail ?? 'Тестовая точка отказывает этому серверу'))
            }
          }
          series.state = 'complete'
          return null
        } catch (e) {
          if (e instanceof Paused) {
            route.close()
            next = 0
            paused = true
            continue
          }
          if (!(e instanceof NodeFailure)) throw e
          return this.#giveUp(series, e)
        }
      }
    } finally {
      route.close()
    }
  }

  #giveUp(series: Series, failure: NodeFailure): NodeFailure {
    series.state = 'failed'
    series.note = failure.message
    return failure
  }

  /** Все сначала подключаются и только потом стартуют вместе: условия у участников одинаковые. */
  async #together(nodes: NodeState[], work: (n: NodeState, barrier: () => Promise<void>) => Promise<void>) {
    let waiting = nodes.length
    let release = () => {}
    const open = new Promise<void>((r) => (release = r))
    this.#abort.signal.addEventListener('abort', () => release(), { once: true })
    const arrived = new Set<string>()
    const arrive = (n: NodeState) => {
      if (arrived.has(n.id)) return
      arrived.add(n.id)
      if (--waiting <= 0) release()
    }
    await this.#pool(nodes, async (n) => {
      await work(n, async () => {
        arrive(n)
        await open
      })
      arrive(n)
      this.#deps.onRun()
    })
  }

  async #runCompare() {
    this.#setPhase('compare')
    const plan = this.#fullPlan
    const comparison: Comparison = {
      id: randomUUID(),
      startedAt: Date.now(),
      items: this.nodes.map((n) => ({ nodeId: n.id, name: n.name, series: this.#newSeries(plan) })),
    }
    this.comparison = comparison
    await this.#together(this.nodes, async (n, barrier) => {
      await this.#series(n, comparison.items.find((i) => i.nodeId === n.id)!.series, plan.intervalMs, barrier)
    })
  }

  // ───────────── быстрый поиск ─────────────

  /** Оценка пятого места среди законченных коротких серий. Пока их меньше пяти, отсекать нечем. */
  #cut(nodes: NodeState[]): number {
    const scores = nodes
      .filter((n) => n.series?.short && n.series.state === 'complete')
      .map((n) => ({ s: n.series!, m: computeMetrics(n.series!.probes, n.series!.planned, this.config.settings.thresholdMs) }))
      .filter((x) => exclusionReason(x.s, x.m, null) === null)
      .map((x) => x.m.score!)
      .sort((a, b) => a - b)
    return scores[FINALISTS - 1] ?? Infinity
  }

  /**
   * Короткий тест от быстрых к медленным, затем минутный финал пяти лучших.
   * Кто за эту минуту скакал или сорвался, уступает место следующим ровным, и они проверяются так же. Второй раз замен не ищем.
   * Сервер пропускаем, только если он уже не может войти в пятёрку: его оценка
   * не бывает ниже его же лучшего отклика.
   */
  async #runQuick(passed: NodeState[]) {
    const floor = (n: NodeState) => Math.min(...n.screening!.probes.filter((p) => p.status === 'ok').map((p) => p.ms!))
    const middle = (n: NodeState) => computeMetrics(n.screening!.probes, SCREENING_PROBES, 0).median!
    const candidates = [...passed].sort((a, b) => middle(a) - middle(b))
    let finalists = candidates
    let bench: NodeState[] = []
    const steady = (n: NodeState) => {
      const m = n.series && computeMetrics(n.series.probes, n.series.planned, 0)
      return m !== null && exclusionReason(n.series, m, null) === null && isSteady(m)
    }

    if (candidates.length > FINALISTS) {
      this.#setPhase('detail')
      this.#shortStarted = performance.now()
      for (const n of candidates) {
        this.#detailIds.add(n.id)
        this.#set(n, 'detail-queued')
      }
      const plan: SeriesPlan = { planned: SHORT_PROBES, intervalMs: SHORT_INTERVAL_MS, short: true }
      const pass = (n: NodeState) => {
        const cut = this.#cut(candidates)
        const late = cut < Infinity && performance.now() - this.#shortStarted > SHORT_BUDGET_MS
        if (!late && floor(n) <= cut) return false
        this.#detailIds.delete(n.id)
        this.#set(n, 'screened', late ? 'До короткого теста очередь не дошла: пятёрка быстрее уже набралась' : 'Медленнее пяти лучших даже в лучшей пробе')
        return true
      }
      const drop = (s: Series) => {
        const failed = s.probes.filter((p) => p.status !== 'ok').length
        // P95 из 30 проб — второе с конца значение. Два ответа хуже пятого места решают дело.
        if (failed >= 2) return 'Короткий тест: две пробы не удались'
        const cut = this.#cut(candidates)
        return s.probes.filter((p) => p.status === 'ok' && p.ms! > cut).length >= 2 ? 'Короткий тест: скачки больше, чем у пяти лучших' : null
      }
      await this.#pool(candidates, (n) => this.#detail(n, plan, { drop }), pass)

      const ranked = candidates
        .filter((n) => n.status === 'done' && n.series?.state === 'complete')
        .map((n) => ({ n, m: computeMetrics(n.series!.probes, n.series!.planned, 0) }))
        .filter((x) => exclusionReason(x.n.series, x.m, null) === null)
        .sort((a, b) => a.m.score! - b.m.score!)
        .map((x) => x.n)
      finalists = ranked.slice(0, FINALISTS)
      bench = ranked.slice(FINALISTS).filter(steady)
    }
    if (!finalists.length) return

    this.#setPhase('final')
    const interval = this.config.settings.intervalMs
    const plan: SeriesPlan = { planned: this.#finalProbes, intervalMs: interval }
    this.#gaps = []
    const final = async (list: NodeState[]) => {
      for (const n of list) {
        this.#finalIds.add(n.id)
        if (n.series?.short) this.#shortSeries.set(n.id, n.series)
        this.#set(n, 'detail-queued')
      }
      await this.#together(list, (n, barrier) => this.#detail(n, plan, { barrier }))
    }
    await final(finalists)
    const instead = bench.slice(0, finalists.filter((n) => !steady(n)).length)
    if (instead.length) await final(instead)
  }

  // ───────────── общие сбои ─────────────

  #success(n: NodeState) {
    this.#lastSuccess = performance.now()
    this.#failing.delete(n.id)
  }

  #failure(n: NodeState) {
    const now = performance.now()
    this.#failing.set(n.id, now)
    const need = Math.min(3, Math.max(2, this.#active.size))
    if (this.#failing.size < need || this.#failing.size < this.#active.size) return
    if (now - this.#lastSuccess < 1000 || now - this.#lastInternetCheck < 10_000) return
    this.#lastInternetCheck = now
    this.#checking = this.#deps.checkInternet().then((online) => {
      this.#checking = null
      if (!online) this.#doPause('offline', PAUSE_TEXT.offline)
    })
  }

  #endpointHit(n: NodeState, code: number) {
    const now = performance.now()
    if (code === 429) this.#limiter.slowDown(0.7)
    if (this.#endpointKnown.has(n.id)) return
    this.#endpointHits = this.#endpointHits.filter((h) => now - h.t < ENDPOINT_WINDOW_MS)
    this.#endpointHits.push({ id: n.id, code, t: now })
    const kind = (c: number) => (c >= 500 ? 5 : c)
    const same = new Set(this.#endpointHits.filter((h) => kind(h.code) === kind(code)).map((h) => h.id)).size
    const need = this.nodes.length <= 3 ? 2 : 3
    if (same < need) return
    const text =
      code === 429
        ? 'Тестовая точка ограничила частоту запросов (429). Серверы ни при чём. Подождите пару минут и продолжите: темп будет ниже.'
        : code >= 500
          ? `Тестовая точка сейчас неисправна (${code}). Серверы ни при чём. Подождите и продолжите или укажите другой адрес в настройках.`
          : `Тестовая точка отвечает неожиданно (${code || 'нет кода'}) сразу на нескольких маршрутах. Скорее всего, дело в ней, а не в серверах. Проверьте адрес в настройках.`
    if (code === 429) this.#limiter.slowDown(0.5)
    this.#doPause('endpoint', text)
  }

  #gap(ms: number) {
    this.#gaps.push(ms)
    if (this.#gaps.length > 80) this.#gaps.shift()
  }

  // ───────────── состояние для интерфейса ─────────────

  view(): RunView {
    const s = this.config.settings
    const verdicts = this.nodes.map((n) => {
      if (['connect-error', 'auth-error', 'endpoint-error'].includes(n.status) && !this.#detailIds.has(n.id) && !this.#finalIds.has(n.id)) return 'error' as const
      if (n.screening && n.screening.probes.length === SCREENING_PROBES && n.status !== 'screening') return screeningVerdict(n.screening.probes, s.thresholdMs).verdict
      return null
    })
    const full = ['full', 'quick', 'scan'].includes(this.config.mode)
    const screened = full ? verdicts.filter((v) => v !== null).length : 0
    const passed = full ? verdicts.filter((v) => v === 'passed').length : 0
    const rejected = full ? verdicts.filter((v) => v === 'above' || v === 'insufficient').length : 0
    const errors = full ? verdicts.filter((v) => v === 'error').length : 0

    const inFinal = this.#finalIds.size > 0
    const ids = inFinal ? this.#finalIds : this.#detailIds
    const detailNodes = this.config.mode === 'compare' ? this.nodes : this.nodes.filter((n) => ids.has(n.id))
    const planned = inFinal ? this.#finalProbes : this.config.mode === 'quick' ? SHORT_PROBES : this.#fullPlan.planned
    const settled = (n: NodeState) => {
      const st = this.#seriesOf(n)?.state
      return st !== undefined && st !== 'running' && n.status !== 'detail-queued'
    }
    const doneProbes = detailNodes.reduce((a, n) => a + (settled(n) ? planned : n.status === 'detail-queued' ? 0 : (this.#seriesOf(n)?.probes.length ?? 0)), 0)
    const allProbes = detailNodes.length * planned
    const inDetail = this.#phase === 'detail' || this.#phase === 'compare' || this.#phase === 'final'
    const phase = this.#pause ? 'paused' : this.#phase
    return {
      phase,
      mode: this.config.mode,
      total: this.nodes.length,
      screened,
      passed,
      rejected,
      errors,
      detailTotal: detailNodes.length,
      detailDone: detailNodes.filter(settled).length,
      etaMs: this.#pause || !(inDetail || this.#phase === 'screening') ? null : this.#eta(screened, passed, planned, allProbes - doneProbes, detailNodes),
      progress: this.#phase === 'finished' ? 1 : inDetail ? (allProbes ? doneProbes / allProbes : 0) : this.nodes.length ? screened / this.nodes.length : 0,
      pause: this.#pause,
      message: this.#message,
      method: this.config.method,
      endpoint: this.config.endpoint,
      startedAt: this.#startedAt,
    }
  }

  /** Прогноз только по фактическому темпу. Пока замеров мало, возвращает null. */
  #eta(screened: number, passed: number, planned: number, probesLeft: number, detailNodes: NodeState[]): number | null {
    const s = this.config.settings
    const c = this.concurrency
    const quick = this.config.mode === 'quick'
    // Подключение финалистов и сам минутный финал.
    const final = quick ? this.#finalProbes * s.intervalMs + 3000 : 0
    if (this.#phase === 'screening') {
      if (screened < Math.min(this.nodes.length, Math.max(3, Math.min(c, 8)))) return null
      const avg = this.#screenTimes.reduce((a, b) => a + b, 0) / Math.max(1, this.#screenTimes.length)
      const left = this.nodes.length - screened
      const expected = Math.round((passed / screened) * this.nodes.length)
      const screenLeft = (left * avg) / Math.min(c, Math.max(1, left))
      if (this.config.mode === 'scan') return screenLeft
      if (quick) {
        if (!expected) return screenLeft
        // Медленных кандидатов отсекает пятёрка лидеров, до двух полных партий обычно хватает.
        const short = expected > FINALISTS ? Math.min(SHORT_BUDGET_MS, (Math.min(expected, 2 * c) * SHORT_PROBES * 1000) / this.#limiter.rps + 3000) : 0
        return screenLeft + short + final
      }
      const pace = Math.max(s.intervalMs, (Math.min(c, this.nodes.length) * 1000) / this.#limiter.rps)
      return screenLeft + Math.ceil(expected / c) * planned * pace
    }
    if (this.#gaps.length < 10) return null
    const pace = this.#gaps.reduce((a, b) => a + b, 0) / this.#gaps.length
    const leftPerNode = detailNodes.map((n) => {
      const x = this.#seriesOf(n)
      if (n.status === 'detail-queued') return planned
      return x && x.state === 'running' ? planned - x.probes.length : 0
    })
    const work = Math.max(Math.max(0, ...leftPerNode), probesLeft / Math.min(c, Math.max(1, detailNodes.length))) * pace
    if (quick && this.#phase === 'detail') return Math.min(work, Math.max(5000, SHORT_BUDGET_MS - (performance.now() - this.#shortStarted))) + final
    return work
  }
}

class NodeFailure extends Error {
  status: 'connect-error' | 'auth-error' | 'endpoint-error'
  constructor(status: NodeFailure['status'], message: string) {
    super(message)
    this.status = status
  }
}
