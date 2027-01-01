import os from 'node:os'
import { steadiness } from '../shared/groups.ts'
import { trail } from '../shared/trail.ts'
import { closed, opened, pruned, type HistoryEnd, type HistoryView, type HistoryWhy } from '../shared/history.ts'
import { computeMetrics, exclusionReason, isSteady, LOSS_MS, screeningVerdict, stabilityScore } from '../shared/metrics.ts'
import { DEFAULT_SETTINGS, type Settings } from '../shared/types.ts'
import { planWarnings, type PlanView } from '../shared/plan.ts'
import { guarded, type AppChoice, type InstalledApp, type Route, type Split } from '../shared/split.ts'
import type { AppState, Reply, SearchView, ServerView, SpeedView, UpdateView } from '../shared/vpn.ts'
import { CoreProcess, CoreStartError, findRejectedRoutes } from './core/coreProcess.ts'
import { Runner, type NodeState } from './engine/runner.ts'
import type { DeviceRegistry } from './import/device.ts'
import { downloadSubscription, limitError, trustedRoots } from './import/download.ts'
import { fingerprintOf, kinOf } from './import/node.ts'
import { HAPP_MESSAGE, ImportError, parseSource, unwrapHappLink, type ImportedNode } from './import/parse.ts'
import { parsePlan, type Plan, type PlanMeta } from './import/plan.ts'
import type { Guard } from './mac/guard.ts'
import type { Hold } from './mac/hold.ts'
import { q, run } from './mac/shell.ts'
import { HttpRoute } from './probe/httpRoute.ts'
import { measureSpeed, SpeedError, type SpeedLimits } from './probe/speed.ts'
import { parseEndpoint, type Endpoint } from './probe/tunnel.ts'
import { sys } from './system.ts'
import type { HistoryRecord, Prefs, Quality, Secrets, Store } from './store.ts'
import { bindOutbound, buildProbeConfig } from './vpn/config.ts'
import { Session, type Candidate } from './vpn/session.ts'
import { AddressError, parseAddress } from './vpn/split.ts'

type Entry = ImportedNode & { fp: string; state: NodeState }

export interface ControllerOptions {
  coreBinary: string
  coreSha256: string | null
  driverSha256?: string | null
  version: string
  testMode: boolean
  store: Store
  guard: Guard
  hold: Hold
  device: DeviceRegistry
  /** Значок программы для списка. */
  icon?(path: string): Promise<string | null>
  /** Папка самого приложения: в списке программ ему не место. */
  ownApp?: string | null
  updater?: { view(): UpdateView | null }
  /** Подмены для локального стенда. */
  test?: { ca: string[]; probeUrl: string; internetUrl: string; whoamiUrl: string; speedUrl?: string; speedLimits?: Partial<SpeedLimits>; upstreamDns?: string[]; finalMs?: number; adviceMs?: number; timing?: Partial<Settings>; appDirs?: string[]; /** Вид окна для другой системы. */ os?: 'mac' | 'win' }
  onState(s: AppState): void
  notify(text: string): void
}

const PROBE_URL = 'https://www.gstatic.com/generate_204'
const WHOAMI_URL = 'https://www.cloudflare.com/cdn-cgi/trace'
/** Сервис замера скорости. Обращаемся к нему только по нажатию кнопки. */
const SPEED_URL = 'https://speed.cloudflare.com/'
/** Публичные DNS-серверы трёх разных компаний. Нужны, только когда замолчали все серверы VPN. */
const INTERNET_URLS = ['https://77.88.8.8/', 'https://1.1.1.1/', 'https://8.8.8.8/']
const STALE_MS = 12 * 3600_000
/** Как часто узнаём остаток и свежий список, пока приложение открыто. */
const REFRESH_MS = 3600_000
const TICK_MS = 60_000
/** Столько сервер, подведший во время работы, стоит ниже остальных. */
const FAILED_MS = 24 * 3600_000
const ORDER = { final: 0, short: 1, scan: 3 } as const

const PROTOCOL = { vless: 'VLESS', vmess: 'VMess', trojan: 'Trojan', shadowsocks: 'Shadowsocks', hysteria2: 'Hysteria2' } as const

export class Controller {
  #o: ControllerOptions
  #entries = new Map<string, Entry>()
  #secrets: Secrets | null = null
  #prefs: Prefs
  #session: Session
  #summary = { total: 0, skipped: 0 }
  #saved = true
  #sourceBusy = false
  #sourceError: string | null = null
  #pendingUrl: string | null = null
  #runner: Runner | null = null
  #search: { kind: 'scan' | 'quick'; core: CoreProcess; done: Promise<void> } | null = null
  #preparing: 'scan' | 'quick' | null = null
  #searchNote: AppState['searchNote'] = null
  #cancelSearch = false
  /** После подбора перейти на лучший сервер. Снимается, если человек тем временем отключился или выбрал сервер сам. */
  #thenConnect = false
  /** Замер скорости и то, через какой сервер он шёл: после смены сервера прежние цифры ни о чём не говорят. */
  #speed: { view: SpeedView; via: string | null; stop: AbortController; done: Promise<void> } | null = null
  #history: HistoryRecord[]
  /** Почему подключаемся: сессия об этом не знает. */
  #why: { why: HistoryWhy; id: string | null } = { why: 'best', id: null }
  #counter = 0
  #timer: NodeJS.Timeout | null = null
  #clock: NodeJS.Timeout | null = null
  /** Когда в последний раз пробовали обновить подписку, удачно или нет. */
  #triedAt = 0
  #endpoint: Endpoint
  #speedEndpoint: Endpoint
  #apps = new Map<string, InstalledApp>()

  constructor(o: ControllerOptions) {
    this.#o = o
    this.#prefs = o.store.loadPrefs()
    // Прошлый сеанс мог оборваться. Сколько сервер проработал, видно по последней отметке.
    const { items, seen } = o.store.loadHistory()
    this.#history = pruned(closed(items, seen), Date.now())
    const ep = (url: string) => Object.assign(parseEndpoint(url, 'https'), { ca: trustedRoots(o.test?.ca) })
    this.#endpoint = ep(o.test?.probeUrl ?? PROBE_URL)
    this.#speedEndpoint = ep(o.test?.speedUrl ?? SPEED_URL)
    this.#session = new Session({
      coreBinary: o.coreBinary,
      coreSha256: o.coreSha256,
      driverSha256: o.driverSha256,
      guard: o.guard,
      hold: o.hold,
      candidates: () => this.#ordered().map((e): Candidate => ({ id: e.id, name: e.name, outbound: e.outbound })),
      settings: () => this.#prefs,
      endpoint: this.#endpoint,
      internet: o.test ? [ep(o.test.internetUrl)] : INTERNET_URLS.map(ep),
      whoami: ep(o.test?.whoamiUrl ?? WHOAMI_URL),
      ...(o.test?.upstreamDns ? { upstreamDns: o.test.upstreamDns } : {}),
      ...(o.test?.adviceMs ? { adviceMs: o.test.adviceMs } : {}),
      tested: (id) => {
        const x = this.#entries.has(id) ? this.#quality(this.#entries.get(id)!) : null
        return x?.ok && x.tier !== 'scan' ? x.median : null
      },
      poor: (id) => {
        const e = this.#entries.get(id)
        const x = e && this.#quality(e)
        return !!x && (!x.ok || this.#failed(e) || steadiness(x)?.level === 1)
      },
      searching: () => this.#search !== null || !!this.#preparing,
      onChange: () => this.#touch(),
      onFailure: (id) => this.#noteFailure(id),
      onServer: (server, how, end) => this.#noteServer(server.id, how, end),
      onOff: (end) => this.#setHistory(closed(this.#history, Date.now(), end)),
      notify: o.notify,
    })
  }

  get session() {
    return this.#session
  }

  get prefs() {
    return this.#prefs
  }

  // ───────────── запуск ─────────────

  /** Чинит следы аварии и открывает сохранённую подписку. */
  async start(): Promise<void> {
    await this.#repair()
    const s = this.#o.store.load()
    if (s) {
      this.#secrets = s
      try {
        await this.#load(s.body)
      } catch {
        this.#secrets = null
      }
    }
    this.#touch()
    void this.tick()
    this.#clock = setInterval(() => void this.tick(), TICK_MS)
  }

  /**
   * Раз в час обновляет подписку: меняются и остаток, и ключи. Старый список остаётся, пока новый не загрузится целиком.
   * Время сравниваем раз в минуту, а не ждём час одним таймером: после сна он сработал бы с опозданием.
   */
  async tick(now = Date.now()): Promise<void> {
    this.#warn(now)
    if (this.#history[0]?.to === null) this.#setHistory(this.#history)
    const s = this.#secrets
    if (!s?.url || this.#sourceBusy || this.#search || this.#preparing) return
    if (!['off', 'on'].includes(this.#session.phase)) return
    if (now - this.#triedAt < REFRESH_MS || (s.plan !== undefined && now - s.updatedAt < REFRESH_MS)) return
    this.#triedAt = now
    const r = await this.#importUrl(s.url, false, true)
    // Разовая неудача по расписанию человеку не важна: список ещё свежий.
    this.#sourceError = r.ok || now - s.updatedAt < STALE_MS ? null : r.error
    this.#touch()
  }

  #warn(now = Date.now()) {
    const s = this.#secrets
    if (!s) return
    const { texts, warned } = planWarnings(s.plan ?? null, s.warned ?? {}, now)
    if (JSON.stringify(warned) === JSON.stringify(s.warned ?? {})) return
    s.warned = warned
    this.#save()
    for (const t of texts) this.#o.notify(t)
  }

  /** Личный кабинет, а если его нет, поддержка. */
  get providerLink(): string | null {
    return this.#secrets?.plan?.site ?? this.#secrets?.plan?.support ?? null
  }

  async #repair() {
    await this.#session.checkHold()
    if (this.#session.held) {
      // После сбоя на страже осталась часть с правами администратора, и DNS вернёт она. Пароль для этого не нужен.
      for (let i = 0; i < 20 && (await sys.servicesWithTunnelDns().catch(() => [])).length; i++) await new Promise((r) => setTimeout(r, 250))
    } else this.#o.hold.clear()
    if (this.#o.guard.dirty) await this.#o.guard.disarm()
    try {
      const left = await sys.servicesWithTunnelDns()
      if (!left.length) return
      const script = left.map((s) => ['/usr/sbin/networksetup', '-setdnsservers', s, 'Empty'].map(q).join(' ')).join('\n')
      await run('/bin/sh', ['-c', script])
      if ((await sys.servicesWithTunnelDns()).length) await sys.runAsAdmin(script, undefined, sys.text.repairDns)
    } catch {
      // Второй адрес в списке DNS рабочий, поэтому сайты открываются и без починки.
    }
  }

  // ───────────── подписка ─────────────

  async importText(raw: string, kind: 'text' | 'clipboard' = 'text'): Promise<Reply> {
    const text = raw.trim()
    if (!text) return { ok: false, error: kind === 'clipboard' ? 'Буфер обмена пуст' : 'Вставьте ссылку на подписку' }
    if (!/\s/.test(text) && (/^https?:\/\//i.test(text) || /^happ:/i.test(text))) return this.#importUrl(text)
    return this.#guardImport(async () => {
      const { title } = await this.#load(text)
      // Обновить список без ссылки нельзя, и остаток в нём быстро устареет.
      this.#keep({ url: null, name: title ?? 'Мои серверы', kind, body: text, plan: null })
    })
  }

  async #importUrl(text: string, register = false, background = false): Promise<Reply> {
    return this.#guardImport(async () => {
      const inner = unwrapHappLink(text)
      if (/^happ:/i.test(text) && !inner) throw new ImportError(HAPP_MESSAGE, 'Попросите у провайдера обычную ссылку https:// на подписку.')
      const url = inner ?? text
      const device = register ? this.#o.device.create() : this.#o.device.known(url)
      try {
        const { body, title, limitReached, meta } = await downloadSubscription(url, { ca: trustedRoots(this.#o.test?.ca), device })
        let read: { title: string | null; meta: PlanMeta }
        try {
          read = await this.#load(body)
        } catch (e) {
          if (e instanceof ImportError && limitReached) throw limitError()
          if (e instanceof ImportError && device) e.offerDevice = false
          throw e
        }
        this.#keep({ url, name: read.title ?? title ?? new URL(url).hostname, kind: 'url', body, plan: parsePlan({ ...meta, ...read.meta }) })
        this.#warn()
      } catch (e) {
        this.#pendingUrl = e instanceof ImportError && e.offerDevice ? url : null
        throw e
      }
      if (device) this.#o.device.remember(url)
      this.#pendingUrl = null
    }, background)
  }

  registerDevice(): Promise<Reply> {
    return this.#pendingUrl ? this.#importUrl(this.#pendingUrl, true) : Promise.resolve({ ok: false, error: 'Сначала вставьте ссылку на подписку' })
  }

  async refresh(): Promise<Reply> {
    if (!this.#secrets?.url) return { ok: false, error: 'Серверы добавлены списком, обновить их нельзя' }
    this.#triedAt = Date.now()
    const r = await this.#importUrl(this.#secrets.url)
    this.#sourceError = r.ok ? null : r.error
    this.#touch()
    return r
  }

  async #guardImport(work: () => Promise<void>, background = false): Promise<Reply> {
    if (this.#sourceBusy) return { ok: false, error: 'Подписка уже загружается' }
    if (this.#search || this.#preparing) return { ok: false, error: 'Сначала остановите подбор сервера' }
    this.#sourceBusy = true
    this.#touch()
    const before = new Map([...this.#entries.values()].map((e) => [e.id, e.fp]))
    try {
      await work()
      this.#sourceError = null
      // Перезапуск ядра рвёт соединения, поэтому без нужды его не трогаем: только если сменились серверы, которые сейчас в деле.
      const v = this.#session.view()
      const used = [v.server, ...v.reserves].flatMap((x) => (x ? [x.id] : []))
      const outdated = used.some((id) => !this.#entries.has(id) || (!background && this.#entries.get(id)!.fp !== before.get(id)))
      if (this.#session.connected && outdated) void this.#session.reload()
      return { ok: true }
    } catch (e) {
      if (e instanceof ImportError) return { ok: false, error: e.message, ...(e.hint ? { hint: e.hint } : {}), ...(e.offerDevice ? { offerDevice: true } : {}) }
      if (e instanceof CoreStartError) return { ok: false, error: e.message }
      return { ok: false, error: 'Не удалось прочитать подписку' }
    } finally {
      this.#sourceBusy = false
      this.#touch()
    }
  }

  /** Разбирает список. Прежние серверы меняет, только если новый прочитан. */
  async #load(text: string): Promise<{ title: string | null; meta: PlanMeta }> {
    const parsed = parseSource(text, { allowLoopback: this.#o.testMode })
    const rejected = await findRejectedRoutes(this.#o.coreBinary, parsed.nodes)
    const accepted = parsed.nodes.filter((n) => !rejected.has(n.id))
    if (!accepted.length) throw new ImportError('В подписке нет серверов, которые можно использовать')
    // Пока список загружался, мог начаться подбор. Менять серверы у него под руками нельзя.
    if (this.#search || this.#preparing) throw new ImportError('Сначала остановите подбор сервера')
    const old = new Map([...this.#entries.values()].map((e) => [e.fp, e]))
    const fresh = new Set(accepted.map((n) => fingerprintOf(n.outbound)))
    // Сервер узнаём и с новой маскировкой, но только если спутать его не с кем.
    const single = <T extends { outbound: ImportedNode['outbound'] }>(list: T[]) => {
      const groups = new Map<string, T[]>()
      for (const n of list) groups.set(kinOf(n.outbound), [...(groups.get(kinOf(n.outbound)) ?? []), n])
      return new Map([...groups].flatMap(([k, g]) => (g.length === 1 ? [[k, g[0]!] as const] : [])))
    }
    const oldKin = single([...this.#entries.values()])
    const newKin = single(accepted)
    const next = new Map<string, Entry>()
    accepted.forEach((n, order) => {
      const fp = fingerprintOf(n.outbound)
      const kin = kinOf(n.outbound)
      const same = old.get(fp) ?? (newKin.has(kin) ? oldKin.get(kin) : undefined)
      if (same && same.fp !== fp && !fresh.has(same.fp) && this.#secrets) {
        const known = this.#secrets.quality[same.fp]
        if (known) this.#secrets.quality[fp] = known
        if (this.#secrets.last === same.fp) this.#secrets.last = fp
        const failed = this.#secrets.failed?.[same.fp]
        if (failed) this.#secrets.failed![fp] = failed
        if (this.#history.some((x) => x.fp === same.fp)) this.#setHistory(this.#history.map((x) => (x.fp === same.fp ? { ...x, fp } : x)))
      }
      const id = same?.id ?? `n${++this.#counter}`
      next.set(id, { ...n, id, order, fp, state: { id, name: n.name, status: 'idle', screening: null, series: null } })
    })
    this.#entries = next
    this.#summary = { total: parsed.total, skipped: parsed.skipped.length + rejected.size }
    return { title: parsed.title, meta: parsed.meta }
  }

  #keep(s: Pick<Secrets, 'url' | 'name' | 'kind' | 'body'> & { plan: Plan | null }) {
    const fps = new Set([...this.#entries.values()].map((e) => e.fp))
    const quality = Object.fromEntries(Object.entries(this.#secrets?.quality ?? {}).filter(([fp]) => fps.has(fp)))
    const failed = Object.fromEntries(Object.entries(this.#secrets?.failed ?? {}).filter(([fp, at]) => fps.has(fp) && Date.now() - at < FAILED_MS))
    this.#secrets = { ...s, failed, updatedAt: Date.now(), quality, last: this.#secrets?.last ?? null, warned: this.#secrets?.url === s.url ? (this.#secrets?.warned ?? {}) : {} }
    this.#save()
  }

  #save() {
    if (this.#secrets) this.#saved = this.#o.store.save(this.#secrets)
  }

  async forget(): Promise<Reply> {
    await this.stopSearch()
    await this.disconnect()
    const free = await this.release()
    if (!free.ok) return free
    this.#entries.clear()
    this.#secrets = null
    this.#history = []
    this.#searchNote = null
    this.#sourceError = null
    this.#o.store.clear()
    this.#touch()
    return { ok: true }
  }

  // ───────────── история ─────────────

  #setHistory(items: HistoryRecord[]) {
    this.#history = items
    this.#o.store.saveHistory({ items, seen: Date.now() })
  }

  #noteServer(id: string, how: 'connected' | 'switched' | 'replaced', end?: HistoryEnd) {
    const e = this.#entries.get(id)
    if (!e) return
    const why = how !== 'connected' ? how : this.#why.why === 'user' && this.#why.id !== id ? 'fallback' : this.#why.why
    this.#setHistory(opened(this.#history, { fp: e.fp, name: e.name, at: Date.now(), to: null, why }, end))
  }

  #historyView(): HistoryView[] {
    const ids = new Map([...this.#entries.values()].map((e) => [e.fp, e.id]))
    return this.#history.map(({ fp, ...x }) => ({ ...x, id: ids.get(fp) ?? null }))
  }

  // ───────────── порядок серверов ─────────────

  #quality = (e: Entry): Quality | null => this.#secrets?.quality[e.fp] ?? null

  #failed = (e: Entry) => Date.now() - (this.#secrets?.failed?.[e.fp] ?? 0) < FAILED_MS

  /** Минутная проверка редких сбоев не видит, поэтому помним те, что случились в работе. */
  #noteFailure(id: string) {
    const e = this.#entries.get(id)
    if (!e || !this.#secrets) return
    this.#secrets.failed = { ...this.#secrets.failed, [e.fp]: Date.now() }
    this.#save()
    this.#touch()
  }

  /**
   * Лучшие впереди: ровные из минутного финала, короткий тест, быстрый отсев, непроверенные и в самом конце молчащие.
   * Кто в финале скакал, места впереди не получает и сравнивается по оценке с прошедшими короткий тест.
   * Недавно подведший стоит после всех, кто проверен не хуже его, но выше тех, о ком известно меньше.
   */
  #ordered(): Entry[] {
    const rank = (e: Entry): [number, number] => {
      const x = this.#quality(e)
      if (!x) return [5, 0]
      if (!x.ok) return [6, 0]
      // Оценку считаем заново: сохранённую могла записать прежняя версия по другой формуле.
      const score = stabilityScore(x) ?? (x.median ?? Infinity) + LOSS_MS * x.failurePct
      return [this.#failed(e) ? (x.tier === 'scan' ? 4 : 2) : x.tier === 'final' && !isSteady(x) ? ORDER.short : ORDER[x.tier], score]
    }
    return [...this.#entries.values()].sort((a, b) => {
      const [ga, sa] = rank(a)
      const [gb, sb] = rank(b)
      return ga - gb || sa - sb || a.order - b.order
    })
  }

  // ───────────── подключение ─────────────

  connect(id: string | null, force = false): Promise<Reply> {
    if (id) this.#thenConnect = false
    return this.#connect(id, force, id ? 'user' : 'best')
  }

  async #connect(id: string | null, force: boolean, why: HistoryWhy): Promise<Reply> {
    if (id || !this.#session.connected) await this.stopSpeed()
    if (this.#session.connected) {
      if (!id) return { ok: true }
      await this.#session.switchTo(id)
      this.#rememberLast()
      return { ok: true }
    }
    if (this.#session.phase !== 'off') return { ok: false, error: 'Подождите, предыдущее действие ещё не закончено' }
    if (!this.#entries.size) return { ok: false, error: 'Сначала добавьте подписку' }
    if (id === null) {
      // Ещё ничего не проверяли: сначала быстро находим живые, иначе «авто» было бы угадыванием.
      const known = [...this.#entries.values()].some((e) => this.#quality(e)?.ok)
      if (!known && !this.#search) {
        await this.search('scan')
        if (this.#cancelSearch) return { ok: true }
        if (![...this.#entries.values()].some((e) => this.#quality(e)?.ok)) return { ok: false, error: 'Ни один сервер не ответил. Проверьте интернет или обновите подписку' }
      }
    }
    this.#why = { why, id }
    const ok = await this.#session.connect(this.#prefs.mode, id, force)
    if (ok) this.#rememberLast()
    return { ok: true }
  }

  #rememberLast() {
    const id = this.#session.view().server?.id
    const e = id ? this.#entries.get(id) : null
    if (e && this.#secrets) {
      this.#secrets.last = e.fp
      this.#save()
    }
  }

  async disconnect(): Promise<Reply> {
    this.#thenConnect = false
    await this.stopSpeed()
    await this.#session.disconnect()
    return { ok: true }
  }

  dismissAdvice(): Reply {
    this.#session.dismissAdvice()
    return { ok: true }
  }

  async setPrefs(p: Partial<Omit<Prefs, 'split'>>): Promise<Reply> {
    if (p.mode && p.mode !== this.#prefs.mode && this.#session.phase !== 'off') return { ok: false, error: 'Режим можно сменить только после отключения' }
    if (p.mode && p.mode !== this.#prefs.mode && this.#session.held) return { ok: false, error: 'Сначала подключитесь снова или снимите защиту' }
    const reload = p.russianDirect !== undefined && p.russianDirect !== this.#prefs.russianDirect
    this.#prefs = {
      mode: p.mode === 'tun' || p.mode === 'proxy' ? p.mode : this.#prefs.mode,
      autoSwitch: typeof p.autoSwitch === 'boolean' ? p.autoSwitch : this.#prefs.autoSwitch,
      russianDirect: typeof p.russianDirect === 'boolean' ? p.russianDirect : this.#prefs.russianDirect,
      split: this.#prefs.split,
    }
    this.#o.store.savePrefs(this.#prefs)
    this.#touch()
    if (reload && this.#session.connected) await this.#session.reload()
    return { ok: true }
  }

  // ───────────── что идёт через VPN ─────────────

  /** Сайты и общее правило меняются на ходу. Программам нужно новое подключение, его предложит окно. */
  async #setSplit(change: Partial<Split>): Promise<Reply> {
    const old = this.#prefs.split
    const split = { ...old, ...change }
    this.#prefs = { ...this.#prefs, split }
    this.#o.store.savePrefs(this.#prefs)
    this.#touch()
    const live = (s: Split) => JSON.stringify([s.rest, s.sites])
    if (live(old) !== live(split) && this.#session.connected) await this.#session.reload()
    return { ok: true }
  }

  setRest(rest: Route): Promise<Reply> {
    return this.#setSplit({ rest })
  }

  async routeSites(text: string, route: Route | null): Promise<Reply> {
    const words = text.split(/[\s,;]+/).filter(Boolean)
    if (!words.length) return { ok: false, error: 'Введите адрес сайта, например site.ru' }
    if (words.length > 500) return { ok: false, error: 'Слишком много адресов за один раз. Добавляйте не больше 500' }
    let sites = this.#prefs.split.sites
    try {
      for (const address of new Set(words.map(parseAddress))) {
        const known = sites.some((s) => s.address === address)
        if (!route) sites = sites.filter((s) => s.address !== address)
        else sites = known ? sites.map((s) => (s.address === address ? { address, route } : s)) : [{ address, route }, ...sites]
      }
    } catch (e) {
      return { ok: false, error: e instanceof AddressError ? e.message : 'Не удалось прочитать адрес' }
    }
    return this.#setSplit({ sites })
  }

  async routeApp(path: string, choice: AppChoice | null): Promise<Reply> {
    const route = choice && { route: choice === 'guard' ? ('vpn' as const) : choice, ...(choice === 'guard' ? { guard: true as const } : {}) }
    const { apps } = this.#prefs.split
    const known = apps.find((a) => a.path === path)
    if (!route) return this.#setSplit({ apps: apps.filter((a) => a.path !== path) })
    if (known) return this.#setSplit({ apps: apps.map((a) => (a.path === path ? { path, name: a.name, ...route } : a)) })
    const real = await sys.resolveApp(path)
    if (!real) return { ok: false, error: sys.text.notApp }
    if (real === this.#o.ownApp) return { ok: false, error: 'Для самого «Тоннеля» правило не нужно' }
    const name = this.#apps.get(real)?.name ?? (await sys.displayNames([real]))[0]!
    // Пока узнавали название, список мог измениться.
    const now = this.#prefs.split.apps.filter((a) => a.path !== real)
    return this.#setSplit({ apps: [...now, { path: real, name, ...route }] })
  }

  /** Установленные программы и те, у которых уже есть правило, даже если их удалили. */
  async installedApps(): Promise<InstalledApp[]> {
    const found = await sys.listApps(this.#o.test?.appDirs, this.#o.ownApp ?? null)
    const extra = this.#prefs.split.apps.filter((a) => !found.some((f) => f.path === a.path))
    const list = await Promise.all([...found, ...extra].map(async ({ path, name }): Promise<InstalledApp> => ({ path, name, icon: this.#apps.get(path)?.icon ?? (await this.#icon(path)) ?? null })))
    this.#apps = new Map(list.map((a) => [a.path, a]))
    return list
  }

  async #icon(path: string): Promise<string | null> {
    const file = await sys.iconOf(path).catch(() => null)
    return (file && (await this.#o.icon?.(file).catch(() => null))) ?? null
  }

  async reconnect(): Promise<Reply> {
    if (!this.#session.connected) return { ok: true }
    const id = this.#session.view().server?.id ?? null
    await this.#session.disconnect(true)
    return this.#connect(id && this.#entries.has(id) ? id : null, false, 'again')
  }

  /** Снимает защиту, которая осталась после сбоя. */
  async release(): Promise<Reply> {
    return (await this.#session.release()) ? { ok: true } : { ok: false, error: sys.text.notReleased }
  }

  // ───────────── подбор ─────────────

  /**
   * Проверяет серверы, не трогая подключение: замеры идут отдельным ядром
   * и в режиме «весь трафик» привязаны к сетевой карте, то есть идут мимо своего же туннеля.
   */
  async search(kind: 'scan' | 'quick' = 'quick'): Promise<Reply> {
    if (this.#search || this.#preparing) return { ok: false, error: 'Подбор уже идёт' }
    if (!this.#entries.size) return { ok: false, error: 'Сначала добавьте подписку' }
    // Замер занимает весь канал, и серверы показались бы хуже, чем они есть.
    if (this.#measuring) return { ok: false, error: 'Сначала дождитесь конца замера скорости' }
    this.#cancelSearch = false
    this.#searchNote = null
    this.#preparing = kind
    this.#touch()
    const list = [...this.#entries.values()]
    const settings: Settings = { ...DEFAULT_SETTINGS, thresholdMs: 800, concurrency: 16, maxRps: 40, connectTimeoutMs: 3000, httpsUrl: this.#endpoint.url.href, ...this.#o.test?.timing }
    const hosts = this.#session.hosts
    const iface = this.#session.bindTo
    const core = new CoreProcess(this.#o.coreBinary, buildProbeConfig(iface, hosts), this.#session.mainPorts)
    try {
      for (const e of list) Object.assign(e.state, { status: 'idle', statusDetail: undefined, screening: null, series: null })
      await core.start(list.map((e) => ({ id: e.id, outbound: bindOutbound(e.outbound, iface) })))
      if (this.#cancelSearch) {
        await core.stop()
        return { ok: true }
      }
      const runner = new Runner(
        list.map((e) => e.state),
        { mode: kind, settings, method: 'https', endpoint: '', profileKey: 'tonnel', ...(this.#o.test?.finalMs ? { finalMs: this.#o.test.finalMs } : {}) },
        {
          createRoute: (id) => new HttpRoute(core.route(id), this.#endpoint, settings),
          coreError: (id, since) => core.lastError(id, since),
          checkInternet: async () => true,
          onNode: () => this.#touch(),
          onRun: () => {
            // Пауза движка рассчитана на человека у экрана. Здесь её снимаем сами, когда связь вернётся.
            if (runner.view().pause && !this.#cancelSearch) setTimeout(() => runner.resume(), 3000)
            this.#touch()
          },
        },
      )
      core.once('exit', () => runner.coreDied())
      this.#runner = runner
      const done = runner.run()
      this.#search = { kind, core, done }
      this.#preparing = null
      await done
      const finished = runner.view().phase === 'finished'
      this.#collect(list, finished, kind)
      if (finished && kind === 'quick') {
        this.#session.forgive()
        // При смене сервера запасные и так выберутся заново.
        if (!this.#moves) void this.#session.refreshReserves()
      }
      return { ok: true }
    } catch {
      this.#searchNote = { text: 'Подбор не удался. Повторите', bad: true }
      return { ok: false, error: 'Подбор не удался. Повторите' }
    } finally {
      await core.stop()
      for (const e of list) Object.assign(e.state, { status: 'idle', statusDetail: undefined, screening: null, series: null })
      this.#runner = null
      this.#search = null
      this.#preparing = null
      this.#touch()
    }
  }

  /** Подбор закончился, и дальше сервер сменится. */
  get #moves() {
    const best = this.#searchNote?.bestId
    return this.#thenConnect && !!best && best !== this.#session.view().server?.id
  }

  async searchAndConnect(): Promise<Reply> {
    if (this.#search || this.#preparing) return { ok: false, error: 'Подбор уже идёт' }
    this.#thenConnect = true
    const r = await this.search()
    const best = this.#moves ? this.#searchNote!.bestId! : null
    this.#thenConnect = false
    return r.ok && best ? this.#connect(best, false, 'best') : r
  }

  async stopSearch(): Promise<Reply> {
    this.#cancelSearch = true
    this.#runner?.stop()
    await this.#search?.done.catch(() => {})
    return { ok: true }
  }

  // ───────────── скорость ─────────────

  get #measuring() {
    return this.#speed !== null && ['down', 'up'].includes(this.#speed.view.stage)
  }

  async measureSpeed(): Promise<Reply> {
    if (this.#measuring) return { ok: false, error: 'Замер уже идёт' }
    if (this.#search || this.#preparing) return { ok: false, error: 'Сначала дождитесь конца подбора сервера' }
    const { phase, access } = this.#session
    if (phase !== 'off' && (phase !== 'on' || !access)) return { ok: false, error: 'Подождите, пока подключение установится' }
    const stop = new AbortController()
    const view: SpeedView = { stage: 'down', down: null, up: null, progress: 0, at: Date.now(), error: null }
    const run = (this.#speed = { view, via: this.#session.view().server?.id ?? null, stop, done: Promise.resolve() })
    const set = (v: Partial<SpeedView>) => {
      Object.assign(view, v)
      this.#touch()
    }
    const work = async (busy: AbortSignal) => {
      try {
        const r = await measureSpeed({
          access, endpoint: this.#speedEndpoint, signal: AbortSignal.any([stop.signal, busy]), limits: this.#o.test?.speedLimits,
          onProgress: (p) => set({ stage: p.stage, progress: p.progress, ...(p.mbps === null ? {} : { [p.stage]: p.mbps }) }),
        })
        set({ stage: 'done', ...r, progress: 1, at: Date.now() })
      } catch (e) {
        // Остановил человек: возвращаемся к кнопке, будто и не начинали.
        if (stop.signal.aborted) this.#speed = this.#speed === run ? null : this.#speed
        else set({ stage: 'failed', down: null, up: null, at: Date.now(), error: this.#speedProblem(e, access !== null) })
      }
    }
    run.done = access ? this.#session.whileBusy(work) : work(stop.signal)
    this.#touch()
    await run.done
    this.#touch()
    return { ok: true }
  }

  #speedProblem(e: unknown, vpn: boolean): string {
    if (e instanceof SpeedError && e.kind === 'limit') return 'Сервис замера просит подождать. Повторите позже'
    return vpn ? 'Измерить не удалось. Повторите или выберите другой сервер' : 'Не удалось. Включите VPN и повторите'
  }

  async stopSpeed(): Promise<Reply> {
    if (this.#measuring) {
      const { stop, done } = this.#speed!
      stop.abort()
      await done
    }
    return { ok: true }
  }

  /** Что известно о сервере по идущей или только что законченной проверке. Во время серии показатели растут вместе с ней. */
  #measured(e: Entry, at: number): Quality | null {
    const { series: s, screening, status } = e.state
    if (['connect-error', 'auth-error', 'endpoint-error'].includes(status)) {
      return { tier: 'scan', ok: false, median: null, p95: null, jitter: null, failurePct: 100, score: null, at, reason: e.state.statusDetail ?? 'Не отвечает' }
    }
    if (s && s.state === 'complete') {
      const m = computeMetrics(s.probes, s.planned, 800)
      const bad = exclusionReason(s, m, null)
      return { tier: s.short ? 'short' : 'final', ok: bad === null, median: m.median, p95: m.p95, jitter: m.jitter, failurePct: m.failurePct ?? 100, jumps: m.jumps, trail: trail(s.probes, m.median), score: m.score, at, ...(bad ? { reason: bad } : {}) }
    }
    if (!screening || screening.probes.length < 3) return null
    // Серия ещё идёт: отклик уже честный, а о ровности судить рано.
    const live = s && s.state === 'running' && s.probes.length >= 3 ? s : null
    const probes = live ? live.probes : screening.probes
    const m = computeMetrics(probes, live ? live.planned : 3, 800)
    const ok = screeningVerdict(screening.probes, 800).verdict !== 'insufficient'
    return { tier: 'scan', ok, median: m.median, p95: null, jitter: null, failurePct: live ? 0 : (m.failurePct ?? 100), ...(live ? {} : { trail: trail(probes, m.median) }), score: null, at, ...(s?.note ? { reason: s.note } : {}) }
  }

  /** Сохраняет оценки. До кого очередь не дошла, у тех остаются прежние. */
  #collect(list: Entry[], finished: boolean, kind: 'scan' | 'quick') {
    if (!this.#secrets) return
    const at = Date.now()
    for (const e of list) {
      const x = this.#measured(e, at)
      if (x) this.#secrets.quality[e.fp] = x
    }
    this.#save()
    const alive = list.filter((e) => this.#quality(e)?.ok).length
    if (!finished) this.#searchNote = null
    else if (!alive) this.#searchNote = { text: 'Ни один сервер не ответил. Проверьте интернет или обновите подписку', bad: true }
    else if (kind === 'quick') {
      const best = this.#ordered()[0]!
      const now = this.#session.view().server
      this.#searchNote = { text: now && now.id !== best.id && !this.#thenConnect ? `Сейчас стабильнее всех «${best.name}»` : `Стабильнее всех «${best.name}»`, bad: false, bestId: best.id }
    }
  }

  // ───────────── сон, выход ─────────────

  wake() {
    this.#runner?.interrupt('sleep')
    void this.#session.wake()
  }

  /** keepGuard — приложение сейчас запустится снова, например после обновления, и защиту снимать нельзя. */
  async shutdown(keepGuard = false) {
    this.#cancelSearch = true
    this.#runner?.stop()
    await this.stopSpeed()
    await Promise.all([this.#session.disconnect(keepGuard), this.#search?.done.catch(() => {})])
    await this.#search?.core.stop()
    if (this.#timer) clearTimeout(this.#timer)
    if (this.#clock) clearInterval(this.#clock)
  }

  killSync() {
    this.#session.killSync()
    this.#search?.core.killSync()
  }

  /** Короткое сообщение вверху списка: например, чем закончилось обновление. */
  say(text: string, bad = false) {
    this.#searchNote = { text, bad }
    this.#touch()
  }

  /** Подключается к тому же серверу, что и до перезапуска. */
  async resume() {
    const last = [...this.#entries.values()].find((e) => e.fp === this.#secrets?.last)
    if (last) await this.#connect(last.id, false, 'again')
  }

  refreshView() {
    this.#touch()
  }

  // ───────────── состояние ─────────────

  #touch() {
    this.#timer ??= setTimeout(() => {
      this.#timer = null
      this.#o.onState(this.state())
    }, 120)
  }

  #searchView(): SearchView | null {
    if (this.#preparing) return { kind: this.#preparing, stage: 'preparing', progress: 0, etaMs: null, done: 0, total: this.#entries.size }
    const v = this.#runner?.view()
    if (!v || !this.#search) return null
    const stage = v.phase === 'screening' ? 'screening' : v.phase === 'detail' ? 'short' : v.phase === 'final' ? 'final' : v.phase === 'paused' ? 'paused' : 'preparing'
    return { kind: this.#search.kind, stage, progress: v.progress, etaMs: v.etaMs, ...(stage === 'screening' ? { done: v.screened, total: v.total } : { done: v.detailDone, total: v.detailTotal }) }
  }

  state(): AppState {
    const s = this.#secrets
    const active = this.#search !== null
    const now = Date.now()
    let place = 0
    const { site, support, ...plan } = s?.plan ?? { site: null, support: null }
    const servers = this.#ordered().map((e): ServerView => {
      const old = this.#quality(e)
      // Порядок строк во время проверки не меняем: щелчок по строке подключает, и она не должна убегать из-под курсора.
      const live = active ? this.#measured(e, now) : null
      // Включённый и запасные проверяются постоянно, и о них известно свежее, чем при подборе. На место в списке это не влияет.
      const seen = active ? null : this.#session.rating(e.id)
      const watched = seen && !(old && old.at > seen.at) ? { ...seen, score: null } : null
      const quality = live ?? watched ?? old
      const st = e.state.status
      const testing = active && ['queued', 'connecting', 'screening', 'detail', 'detail-queued'].includes(st)
      const progress = st === 'connecting' ? 0 : st === 'screening' ? (e.state.screening?.probes.length ?? 0) / 3 : st === 'detail' && e.state.series ? e.state.series.probes.length / e.state.series.planned : null
      const { score: _score, ...view } = quality ?? { score: null }
      return {
        id: e.id, name: e.name, protocol: `${PROTOCOL[e.protocol]}${e.security === 'Reality' ? ' Reality' : ''}`,
        place: old?.ok ? ++place : null, quality: quality ? (view as ServerView['quality']) : null, testing: testing ? { progress } : null, stale: active && !live && old !== null, failed: this.#failed(e),
      }
    })
    return structuredClone({
      version: this.#o.version,
      os: this.#o.test?.os ?? sys.os,
      testMode: this.#o.testMode,
      source: s && this.#entries.size ? { name: s.name, updatedAt: s.updatedAt, canRefresh: s.url !== null, ...this.#summary, busy: this.#sourceBusy, error: this.#sourceError, saved: this.#saved, plan: s.plan ? (plan as PlanView) : null, link: site ? 'site' : support ? 'support' : null } : null,
      locked: this.#o.store.locked,
      servers,
      connection: this.#session.view(),
      search: this.#searchView(),
      searchNote: this.#searchNote,
      speed: this.#speed && this.#speed.via === (this.#session.view().server?.id ?? null) ? this.#speed.view : null,
      history: this.#historyView(),
      prefs: this.#prefs,
      update: this.#o.updater?.view() ?? null,
    })
  }

  /** Отчёт для разбора неполадок. В нём нет ни ссылок, ни ключей, ни адресов серверов, ни вашего адреса. */
  report(): string {
    const s = this.state()
    const c = s.connection
    const time = (t: number) => new Date(t).toISOString().slice(11, 19)
    const ok = c.pings.filter((p) => p.ms !== null)
    return [
      `Тоннель ${s.version}, ${process.platform} ${os.release()} ${process.arch}`,
      `Режим: ${s.prefs.mode}, автопереключение: ${s.prefs.autoSwitch}, российские сайты напрямую: ${s.prefs.russianDirect}`,
      `Остальное: ${s.prefs.split.rest}, правил для сайтов: ${s.prefs.split.sites.length}, для программ: ${s.prefs.split.apps.length}${c.appsOutdated ? ', ждут переподключения' : ''}`,
      `Защищено программ: ${guarded(s.prefs.split).length}, защита: ${c.guard ? `${c.guard.state}${c.guard.all ? ', закрыто всё' : ''}` : 'нет'}`,
      `Состояние: ${c.phase}${c.error ? `, ошибка: ${c.error.text}` : ''}`,
      `Серверов: ${s.servers.length}, отвечают: ${s.servers.filter((x) => x.quality?.ok).length}, пропущено: ${s.source?.skipped ?? 0}`,
      `Провайдер сообщил: остаток ${s.source?.plan?.used != null ? 'да' : 'нет'}, срок ${s.source?.plan?.expire != null ? 'да' : 'нет'}, обновление трафика ${s.source?.plan?.refill != null ? 'да' : 'нет'}`,
      `Проверок: ${c.pings.length}, без ответа: ${c.pings.length - ok.length}`,
      '',
      ...c.log.map((l) => `${time(l.at)} ${l.text.replace(/«[^»]*»/g, '«сервер»')}`),
    ].join('\n')
  }
}
