import { randomUUID } from 'node:crypto'
import dns from 'node:dns/promises'
import https from 'node:https'
import os from 'node:os'
import { JUMP_MS, median } from '../../shared/metrics.ts'
import { guarded, type Split } from '../../shared/split.ts'
import type { HistoryEnd } from '../../shared/history.ts'
import type { ConnectionView, LogEntry, Ping, QualityView, Traffic, VpnMode, VpnPhase } from '../../shared/vpn.ts'
import { CoreProcess, reservePorts, type Outbound, type RouteAccess } from '../core/coreProcess.ts'
import { processesOf, usesWebKit, WEBKIT } from '../mac/apps.ts'
import type { Guard } from '../mac/guard.ts'
import { barrierUp, type Hold } from '../mac/hold.ts'
import {
  currentDns, defaultInterface, dnsScripts, findOtherVpn, hasGlobalIpv6, interfaceTo, listServices, proxyApplyScript, proxyRestoreScript, readProxy, servicesWithTunnelDns,
} from '../mac/network.ts'
import { MacError, run } from '../mac/shell.ts'
import { releaseScript, runAsAdmin, startTun, tunIsUp, type TunHandle } from '../mac/tun.ts'
import type { Endpoint } from '../probe/tunnel.ts'
import { ADVICE_MS, advise, health, troubleOf, type Advice } from './advice.ts'
import { bindOutbound, buildProbeConfig, buildTunnelConfig, DIRECT_ID, directOutbound, hostNames, STATS_ID, statsOutbound, UPSTREAM_DNS, type LocalPorts, type ProcessRules, type TunnelPlan } from './config.ts'
import { lostInRow, rate, RATE_MIN, SILENT_RUN } from './rating.ts'
import { faults, silentQuality, type Fault } from './reserve.ts'
import { readTraffic } from './traffic.ts'
import { compileSites } from './split.ts'
import { fetchThrough, reachable, Watch } from './watch.ts'

export interface Candidate {
  id: string
  name: string
  outbound: Outbound
}

export interface SessionDeps {
  coreBinary: string
  /** Сумма ядра, записанная при сборке. null при запуске из исходников. */
  coreSha256: string | null
  guard: Guard
  hold: Hold
  /** Все серверы, лучшие впереди. */
  candidates(): Candidate[]
  settings(): { autoSwitch: boolean; russianDirect: boolean; split: Split }
  /** Адрес, по которому проверяются серверы. */
  endpoint: Endpoint
  /** Адреса, по которым видно, есть ли интернет мимо VPN. */
  internet: Endpoint[]
  /** Отвечает, под каким адресом нас видно. */
  whoami: Endpoint
  upstreamDns?: string[]
  onChange(): void
  /** Обычный отклик сервера при подборе. null, если подробно его не проверяли. */
  tested(id: string): number | null
  /** Последняя проверка или работа показали, что сервер плох. В запас такого берём, только когда лучше никого нет. */
  poor(id: string): boolean
  /** Идёт подбор: запасных он выберет сам, а до тех пор их не меняем. */
  searching(): boolean
  /** За сколько судить о сервере, прежде чем предложить другой. Меняет только стенд. */
  adviceMs?: number
  /** Сервер подвёл во время работы: дело было в нём, а не в интернете. */
  onFailure(id: string): void
  /** Заработал другой сервер. end — почему закончил прежний, если подвёл он. */
  onServer(server: Candidate, how: 'connected' | 'switched' | 'replaced', end?: HistoryEnd): void
  /** VPN выключен. end — если не человеком. */
  onOff(end?: HistoryEnd): void
  /** Важное событие, о котором стоит сообщить, даже если окно закрыто. */
  notify(text: string): void
}

const ACTIVE_EVERY = 2000
const RESERVE_EVERY = 5000
/** Вместе с включённым под наблюдением пять серверов. */
const RESERVES = 4
/** Включённый медлит: чаще этого запасные ради сравнения не тревожим. */
const COMPARE_EVERY = 4000
/** Заменённый запасной столько не возвращается, если есть кем его заменить. */
const BENCH_MS = 60 * 60_000
/** Подходящей замены не нашлось: до следующей попытки ждём. */
const RENEW_PAUSE = 60_000
/** Сколько серверов пробуем сверх нужного: первые в списке тоже могут молчать. */
const RENEW_EXTRA = 3
/** Предлагаем другой сервер не чаще раза в полчаса, а после отказа молчим час. */
const ADVICE_PAUSE = 30 * 60_000
const ADVICE_REFUSED = 60 * 60_000
const HISTORY = 90
/** Столько новых серверов пробуем при подключении и при поиске замены, прежде чем сдаться. */
const MAX_TRIED = 15
/** Подпись сети, которой не бывает: заставляет проверить сеть ещё раз. */
const UNKNOWN_NETWORK = '?'

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })

export class SessionError extends Error {
  /** Подключиться можно и так: предупреждение, а не запрет. */
  canForce = false
}

/** Подключение: от нажатия кнопки до отключения. Само следит за сервером и меняет его. */
export class Session {
  #d: SessionDeps
  #phase: VpnPhase = 'off'
  #mode: VpnMode = 'proxy'
  #error: ConnectionView['error'] = null
  #since: number | null = null
  #core: CoreProcess | null = null
  /** Второе ядро: проверяет запасных, выбранных уже после подключения. Через него не идёт ничего, кроме проверок. */
  #side: { core: CoreProcess; stop: AbortController } | null = null
  /** Третье ядро, на несколько секунд: проверяет, отвечают ли те, кого берём на место плохих запасных. */
  #trial: CoreProcess | null = null
  /** Раньше этого времени замену не ищем. Infinity: уже ищем. */
  #renewAt = 0
  /** Заменённые запасные: до какого времени не брать обратно и что о них известно. */
  #bench = new Map<string, { until: number; quality: QualityView | null }>()
  #abort = new AbortController()
  /** Живёт столько же, сколько текущий запуск ядра. */
  #run = new AbortController()
  #ports: LocalPorts = {}
  #iface: string | null = null
  #localDns: string[] = []
  #hosts: Record<string, string[]> = {}
  #active: Candidate | null = null
  #reserves: Candidate[] = []
  #watches = new Map<string, Watch>()
  /** Последние оценки включённого и запасных. Переживают перезапуск ядра, пока не наберутся новые. */
  #rated = new Map<string, QualityView>()
  #pings: Ping[] = []
  /** С этого времени ответы говорят о нынешнем сервере: до него был другой сервер, другая сеть или обрыв. */
  #judgeFrom = 0
  #advice: Advice | null = null
  /** До этого времени новых предложений не показываем. Переживает переподключение. */
  #quietUntil = 0
  /** О перебоях этого сервера уже сообщили: второй раз за тот же запуск не нужно. */
  #blamed = false
  #exit: ConnectionView['exit'] = null
  #traffic: Traffic | null = null
  /** Сколько прошло через прежние запуски ядра: после перезапуска оно считает с нуля. */
  #earlier: Traffic = { down: 0, up: 0 }
  #tun: TunHandle | null = null
  /** Какие программы знает туннель. Поменять их на ходу нельзя: для этого нужен пароль. */
  #tunApps = ''
  /** Программы, которые нельзя выпускать без VPN, в текущем подключении. */
  #guarded: string[] = []
  /** Запасные маршруты не встали: при сбое программы окажутся без защиты. */
  #unprotected = false
  /** Защита стоит без VPN: прошлое подключение прервалось. Здесь названия защищённых программ. */
  #held: string[] | null = null
  #holdTimer: NodeJS.Timeout | null = null
  #log: LogEntry[] = []
  #dead = new Map<string, number>()
  #lock: Promise<unknown> = Promise.resolve()
  #network = ''
  /** Замер скорости занимает весь канал. Проверки в это время идут, но по ним не судим и в историю их не пишем. */
  #busy: AbortController | null = null
  /** Когда в последний раз проверяли запасные. Ноль: проверить при первой возможности. */
  #reservesAt = 0
  /** Адрес компьютера в сети, через которую идёт интернет. */
  #address = ''

  constructor(deps: SessionDeps) {
    this.#d = deps
  }

  // ───────────── наружу ─────────────

  get phase() {
    return this.#phase
  }

  /** Порт общего входа, если он выбран: другим ядрам и проверкам его занимать нельзя. */
  get mainPorts(): number[] {
    return [this.#ports.http, this.#ports.link?.port].filter((p) => p !== undefined)
  }

  get connected() {
    return this.#phase !== 'off' && this.#phase !== 'starting' && this.#phase !== 'stopping'
  }

  /** Сетевая карта, к которой нужно привязать посторонние замеры, чтобы они не ушли в туннель. */
  get bindTo(): string | null {
    return this.#tun ? this.#iface : null
  }

  /** Вход в активный сервер для запросов самого приложения. */
  get access(): RouteAccess | null {
    return this.connected && this.#core && this.#active ? this.#core.route(this.#active.id) : null
  }

  /**
   * Замер скорости забивает канал, и отклик растёт не по вине сервера. Пока он идёт, медленные ответы не считаются.
   * Если сервер замолчал совсем, замер прерывается, и дальше всё решается как обычно.
   */
  async whileBusy<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const busy = (this.#busy = new AbortController())
    try {
      return await work(busy.signal)
    } finally {
      this.#busy = null
      this.#judgeFrom = Date.now()
    }
  }

  get hosts() {
    return this.#hosts
  }

  view(): ConnectionView {
    const reserve = (c: Candidate) => {
      const w = this.#watches.get(c.id)
      // Один потерянный ответ виден точкой на графике, молчащим сервер от этого ещё не стал.
      const ms = w && lostInRow(w.history) < SILENT_RUN ? (w.history.findLast((p) => p.ms !== null)?.ms ?? null) : null
      return { id: c.id, name: c.name, ms, checked: !!w?.last }
    }
    return {
      phase: this.#phase, mode: this.#mode, error: this.#error, since: this.#since, server: this.#active ? { id: this.#active.id, name: this.#active.name } : null,
      reserves: this.#reserves.map(reserve), advice: this.#adviceView(), pings: this.#pings, exit: this.#exit, traffic: this.#traffic, log: this.#log,
      appsOutdated: this.#tun !== null && this.connected && this.#appRules() !== this.#tunApps,
      guard: this.#guardView(),
    }
  }

  /** Оценка по регулярным проверкам. null, если сервер не под наблюдением или судить о нём рано. */
  rating(id: string): QualityView | null {
    const active = this.#active?.id === id
    if (!this.connected) return null
    if (!active && !this.#reserves.some((c) => c.id === id)) return this.#benched(id)?.quality ?? null
    // Пока связь прервана, пропавшие ответы говорят не о сервере.
    const now = this.#phase === 'on' ? rate(this.#seen(active ? this.#pings : (this.#watches.get(id)?.history ?? []))) : null
    if (now) this.#rated.set(id, now)
    return now ?? this.#rated.get(id) ?? null
  }

  #adviceView(): ConnectionView['advice'] {
    const to = this.#advice && this.#reserves.find((c) => c.id === this.#advice!.id)
    return to && this.#phase === 'on' ? { id: to.id, name: to.name, why: this.#advice!.why } : null
  }

  #guardView(): ConnectionView['guard'] {
    if (this.#held) return { state: 'held', all: !this.#d.hold.read().tunnels.some(tunIsUp), apps: this.#held }
    return this.#tun && this.#guarded.length ? { state: this.#unprotected ? 'failed' : 'on', all: false, apps: this.#guarded } : null
  }

  #appRules = () => JSON.stringify(this.#d.settings().split.apps.map((a) => [a.path, a.route, !!a.guard]).sort())

  async #processes(): Promise<ProcessRules> {
    const { split } = this.#d.settings()
    const guard = guarded(split)
    const of = (list: typeof guard) => list.flatMap((a) => processesOf(a)).sort()
    const web = await Promise.all(guard.map((a) => usesWebKit(a.path)))
    return { vpn: of(split.apps.filter((a) => a.route === 'vpn' && !a.guard)), direct: of(split.apps.filter((a) => a.route === 'direct')), guard: of(guard), shared: web.includes(true) ? [WEBKIT] : [] }
  }

  // ───────────── защита без VPN ─────────────

  get held() {
    return this.#held !== null
  }

  /** Смотрит, не осталась ли защита от прерванного подключения. Вызывается, только когда VPN выключен. */
  async checkHold(): Promise<void> {
    const held = (await barrierUp()) ? this.#d.hold.read().apps : null
    if (this.#tun) return
    const changed = JSON.stringify(held) !== JSON.stringify(this.#held)
    this.#held = held
    if (!held && this.#holdTimer) this.#holdTimer = (clearInterval(this.#holdTimer), null)
    if (held && !this.#holdTimer) {
      this.#holdTimer = setInterval(() => {
        if (this.#phase === 'off') void this.checkHold().then(() => this.#d.onChange())
      }, 3000)
      this.#holdTimer.unref()
    }
    if (changed) this.#d.onChange()
  }

  /** Стоят ли запасные маршруты. Без них падение туннеля открыло бы путь мимо VPN, и об этом нужно сказать. */
  async #checkBarrier() {
    if (!this.#guarded.length) return
    const bad = !(await barrierUp())
    if (bad && !this.#unprotected) {
      this.#note('Защита программ не включилась: при сбое VPN они могут выйти в интернет напрямую', 'bad')
      this.#d.notify('Защита программ не включилась. Переподключитесь')
    }
    this.#unprotected = bad
  }

  /** Снимает защиту после сбоя. */
  release(): Promise<boolean> {
    return this.#exclusive(async () => {
      if (this.#phase !== 'off' || !this.#held) return true
      this.#d.hold.stop()
      const gone = async () => {
        for (let i = 0; i < 20; i++) {
          if (!(await barrierUp())) return true
          await new Promise((r) => setTimeout(r, 300))
        }
        return false
      }
      // Тот, кто держал защиту, мог сам исчезнуть. Тогда её снимает администратор.
      if (!(await gone())) await runAsAdmin(releaseScript(), undefined, 'Чтобы снять защиту и вернуть интернет, macOS просит пароль администратора.').catch(() => {})
      await this.checkHold()
      if (!this.#held) this.#note('Защита снята, программы выходят в интернет без VPN', 'warn')
      return !this.#held
    })
  }

  #set(phase: VpnPhase) {
    this.#phase = phase
    this.#d.onChange()
  }

  #note(text: string, tone: LogEntry['tone'] = 'info') {
    this.#log = [{ at: Date.now(), text, tone }, ...this.#log].slice(0, 50)
    this.#d.onChange()
  }

  /** Операции идут строго по одной: смена сервера не должна столкнуться с отключением. */
  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#lock.then(work, work)
    this.#lock = next.catch(() => {})
    return next
  }

  // ───────────── подключение ─────────────

  connect(mode: VpnMode, preferId: string | null, force = false): Promise<boolean> {
    if (this.#phase !== 'off') return Promise.resolve(false)
    this.#abort = new AbortController()
    this.#error = null
    this.#mode = mode
    this.#pings = []
    this.#exit = null
    this.#traffic = null
    this.#earlier = { down: 0, up: 0 }
    this.#dead.clear()
    this.#rated.clear()
    this.#active = this.#d.candidates().find((c) => c.id === preferId) ?? null
    this.#set('starting')
    return this.#exclusive(async () => {
      try {
        await this.#connect(mode, preferId, force)
        this.#since = Date.now()
        this.#d.onServer(this.#active!, 'connected')
        this.#set('on')
        this.#note(`Подключено: ${this.#active!.name}`, 'good')
        void this.#observe()
        void this.#identify()
        return true
      } catch (e) {
        const stopped = this.#abort.signal.aborted
        // Если защита уже стояла, неудачное подключение её не снимает.
        await this.#teardown(this.#held !== null)
        await this.checkHold()
        this.#active = null
        this.#reserves = []
        if (!stopped) {
          const known = e instanceof SessionError || e instanceof MacError
          this.#error = { text: known ? e.message : 'Не удалось подключиться', canForce: e instanceof SessionError && e.canForce }
          this.#note(this.#error.text, 'bad')
        }
        this.#set('off')
        return false
      }
    })
  }

  #check() {
    if (this.#abort.signal.aborted) throw new SessionError('Отменено')
  }

  async #connect(mode: VpnMode, preferId: string | null, force: boolean) {
    // Сначала только читаем. В системе ничего не меняется, пока сервер не ответил.
    const services = await listServices()
    if (!services.length) throw new SessionError('В macOS нет ни одного включённого сетевого подключения')
    const before = await Promise.all(services.map(readProxy))
    const other = await findOtherVpn(before, this.#held ? this.#d.hold.read().tunnels : [])
    if (other && !(force && mode === 'proxy')) {
      throw Object.assign(new SessionError('Сейчас включён другой VPN. Отключите его, например в Happ, и повторите'), { canForce: mode === 'proxy' })
    }
    this.#iface = await defaultInterface()
    if (!this.#iface) throw new SessionError('Нет интернета. Проверьте Wi‑Fi или кабель')
    this.#network = signature()
    this.#address = addressOf(this.#iface)
    this.#localDns = mode === 'tun' ? await currentDns() : []

    const [port] = await reservePorts(1)
    this.#ports = mode === 'proxy' ? { http: port! } : { link: { port: port!, ids: { rest: randomUUID(), vpn: randomUUID(), direct: randomUUID(), guard: randomUUID() } } }
    this.#check()

    const all = this.#d.candidates()
    if (!all.length) throw new SessionError('Сначала добавьте подписку')
    if (mode === 'tun') await this.#resolve(all)
    const prefer = all.find((c) => c.id === preferId)
    const order = prefer ? [prefer, ...all.filter((c) => c !== prefer)] : all
    // Выбран конкретный сервер, а менять его запрещено: пробуем только его.
    const list = prefer && !this.#d.settings().autoSwitch ? [prefer] : order.slice(0, MAX_TRIED)
    const found = await this.#pick(list, order)
    this.#check()
    if (!found) {
      const online = await reachable(this.#core!.route(DIRECT_ID), this.#d.internet, this.#abort.signal)
      throw new SessionError(!online ? 'Нет интернета. Проверьте Wi‑Fi или кабель' : list.length === 1 ? `«${list[0]!.name}» не отвечает. Выберите другой сервер` : 'Серверы не отвечают. Обновите подписку или проверьте, не закончилась ли она')
    }
    if (prefer && found !== prefer) this.#note(`«${prefer.name}» не отвечает, выбран «${found.name}»`, 'warn')

    if (mode === 'proxy') {
      this.#d.guard.arm(await proxyRestoreScript(before))
      this.#d.guard.notePids(this.#core!.pid)
      this.#check()
      await run('/bin/sh', ['-c', proxyApplyScript(services, port!)], 30_000)
      const now = await readProxy(services[0]!)
      if (!now.proxies.secureweb.enabled || now.proxies.secureweb.port !== port) throw new MacError('macOS не разрешила изменить настройки прокси. Войдите под администратором или выберите режим «Весь трафик»')
      return
    }

    const dnsPlan = await dnsScripts(services)
    this.#d.guard.arm(dnsPlan.restore)
    this.#d.guard.notePids(this.#core!.pid)
    this.#check()
    const names = guarded(this.#d.settings().split).map((a) => a.name)
    this.#tunApps = this.#appRules()
    const apps = await this.#processes()
    this.#tun = await startTun({ signal: this.#abort.signal, core: this.#d.coreBinary, sha256: this.#d.coreSha256, dir: this.#d.guard.dir, link: this.#ports.link!, ipv6: hasGlobalIpv6(), apps, dns: dnsPlan, hold: this.#d.hold, takeover: this.#held !== null, names })
    this.#guarded = names
    this.#check()
    if (!(await this.#systemWorks())) throw new SessionError(this.#held ? 'Туннель включился, но сайты через него не открываются. Защита осталась включённой' : 'Туннель включился, но сайты через него не открываются. Прежние настройки возвращены')
    await this.#checkBarrier()
    this.#held = null
  }

  /** Обычный запрос компьютера, без прокси: проверяет маршруты, DNS и сервер разом. */
  async #systemWorks(): Promise<boolean> {
    const { url, ca } = this.#d.endpoint
    for (let i = 0; i < 4; i++) {
      this.#check()
      const ok = await new Promise<boolean>((resolve) => {
        const req = https.get(url, { agent: false, timeout: 4000, ...(ca ? { ca } : {}) }, (res) => {
          res.resume()
          resolve(res.statusCode === 204 || res.statusCode === 200)
        })
        req.on('timeout', () => req.destroy())
        req.on('error', () => resolve(false))
      })
      if (ok && (await interfaceTo('1.1.1.1')) === this.#tun?.name) return true
      await sleep(700, this.#abort.signal)
    }
    return false
  }

  /** Имена серверов узнаём, пока туннеля нет. Старый ответ храним: он пригодится, когда спросить уже не у кого. */
  async #resolve(list: Candidate[]) {
    const names = [...new Set(list.flatMap((c) => hostNames(c.outbound)))]
    const one = async (h: string) => {
      const timeout = new Promise<null>((r) => setTimeout(() => r(null), 3000).unref())
      const found = await Promise.race([dns.lookup(h, { all: true, family: 4 }).catch(() => null), timeout])
      if (found?.length) this.#hosts[h] = found.map((a) => a.address)
    }
    await Promise.all(names.map(one))
  }

  /** Проверяет серверы пятёрками и оставляет активным первый ответивший по порядку. Остальные живые становятся запасными. */
  async #pick(list: Candidate[], order: Candidate[]): Promise<Candidate | null> {
    for (let i = 0; i < list.length; i += 1 + RESERVES) {
      this.#check()
      const batch = list.slice(i, i + 1 + RESERVES)
      await this.#launch(batch[0]!, batch.slice(1))
      const results = await Promise.all(batch.map((c) => this.#watches.get(c.id)!.check()))
      batch.forEach((c, k) => (results[k]!.ms === null ? this.#dead.set(c.id, Date.now()) : this.#dead.delete(c.id)))
      const alive = batch.filter((_, k) => results[k]!.ms !== null)
      const winner = alive[0]
      if (!winner) continue
      const spare = this.#spare(winner, [...alive.slice(1), ...order])
      if (winner !== batch[0] || spare.some((c, k) => c !== batch[k + 1])) await this.#launch(winner, spare)
      return winner
    }
    return null
  }

  #benched(id: string) {
    const b = this.#bench.get(id)
    return b && b.until > Date.now() ? b : null
  }

  #spare(active: Candidate, order: Candidate[]): Candidate[] {
    const recent = (c: Candidate) => (this.#dead.get(c.id) ?? 0) > Date.now() - 120_000
    const seen = new Set([active.id])
    return order.filter((c) => !seen.has(c.id) && seen.add(c.id) && !recent(c))
      .sort((a, b) => Number(!!this.#benched(a.id)) - Number(!!this.#benched(b.id))).slice(0, RESERVES)
  }

  /** Перезапускает ядро с другим активным сервером. Порты для системы остаются теми же. */
  async #launch(active: Candidate, reserves: Candidate[]) {
    this.#run.abort()
    this.#run = new AbortController()
    await this.#count()
    this.#earlier = this.#traffic ?? this.#earlier
    const old = this.#core
    this.#core = null
    await Promise.all([old?.stop(), this.#stopSide()])
    const iface = this.#ports.link ? this.#iface : null
    const { split, russianDirect } = this.#d.settings()
    const plan: TunnelPlan = {
      activeId: active.id, ports: this.#ports, iface, hosts: this.#hosts,
      upstreamDns: this.#d.upstreamDns ?? UPSTREAM_DNS, localDns: this.#localDns,
      sites: compileSites(split.sites, russianDirect), rest: split.rest,
    }
    const routes = [active, ...reserves].map((c) => ({ id: c.id, outbound: bindOutbound(c.outbound, iface) }))
    routes.push({ id: DIRECT_ID, outbound: directOutbound(iface) }, { id: STATS_ID, outbound: statsOutbound() })
    for (let attempt = 0; ; attempt++) {
      const core = new CoreProcess(this.#d.coreBinary, (entries) => buildTunnelConfig(entries, plan), this.mainPorts)
      try {
        await core.start(routes)
        this.#core = core
        this.#notePids()
        core.once('exit', () => {
          // Ядро упало само. Поднимаем его с теми же портами: система этого почти не заметит.
          if (this.#core === core && this.connected) void this.#exclusive(async () => {
            if (this.#core !== core || !this.connected) return
            this.#note('Сетевое ядро перезапущено', 'warn')
            await this.#relaunch()
          }).catch(() => {})
        })
        break
      } catch (e) {
        await core.stop()
        if (attempt >= 3 || this.#abort.signal.aborted) {
          // Ядра теперь нет, а туннель стоит. Об этом нужно сказать, а поднимет его #observe.
          if (this.connected && this.#phase !== 'lost') {
            this.#set('lost')
            this.#note('Сетевое ядро не запустилось. Пробую ещё раз', 'bad')
          }
          throw e
        }
        await sleep(150 * (attempt + 1), this.#abort.signal)
      }
    }
    // Сервером снова пользуются: дальше судим о нём по новым ответам.
    this.#bench.delete(active.id)
    this.#active = active
    this.#reserves = reserves
    this.#reservesAt = 0
    this.#judgeFrom = Date.now()
    this.#advice = null
    this.#blamed = false
    this.#watches = new Map([active, ...reserves].map((c) => [c.id, new Watch(this.#core!.route(c.id), this.#d.endpoint, this.#run.signal)]))
    this.#d.onChange()
  }

  /** Все свои ядра: если приложение исчезнет, их закроет сторож. */
  #notePids() {
    this.#d.guard.notePids(this.#core?.pid, this.#side?.core.pid, this.#trial?.pid)
  }

  async #stopSide() {
    const side = this.#side
    this.#side = null
    side?.stop.abort()
    await side?.core.stop()
  }

  /** Подбор проверил всех заново: заменённые прежде запасные снова наравне с остальными. */
  forgive() {
    this.#bench.clear()
  }

  /** Подбор закончился: в запас берём лучших по нему. Связь не прерывается, включённый сервер остаётся прежним. */
  refreshReserves(): Promise<void> {
    return this.#exclusive(async () => {
      if (this.#phase === 'on' && this.#active) await this.#watchReserves(this.#spare(this.#active, this.#d.candidates()))
    })
  }

  /** Меняет запасных, не трогая ядро, через которое идёт трафик. Кого оно не знает, тех проверяет второе. */
  async #watchReserves(next: Candidate[]) {
    const main = this.#core
    if (!main) return
    if (this.#ports.link) await this.#resolve(next)
    const iface = this.#ports.link ? this.#iface : null
    const route = (c: Candidate) => ({ id: c.id, outbound: bindOutbound(c.outbound, iface) })
    const home = (c: Candidate) => [main, this.#side?.core].find((k) => k?.serves(route(c)))
    const before = this.#side
    const kept = new Map(next.flatMap((c) => (home(c) && this.#watches.has(c.id) ? [[c.id, home(c)!] as const] : [])))
    const own = next.filter((c) => !main.serves(route(c)))
    if (own.some((c) => !home(c))) {
      const core = new CoreProcess(this.#d.coreBinary, buildProbeConfig(iface, this.#hosts), this.mainPorts)
      try {
        await core.start(own.map(route))
      } catch {
        await core.stop()
        // Обойдёмся прежними. Без ответа останутся только те, чьё ядро упало, их убираем.
        this.#reserves = this.#reserves.filter(home)
        return this.#d.onChange()
      }
      if (this.#abort.signal.aborted) return core.stop()
      const side = (this.#side = { core, stop: new AbortController() })
      core.once('exit', () => {
        if (this.#side === side && this.connected) void this.#exclusive(async () => {
          if (this.#side === side && this.connected) await this.#watchReserves(this.#reserves)
        }).catch(() => {})
      })
    } else if (!own.length) this.#side = null
    // Ядро могло упасть только что. Его поднимут, а до тех пор обойдёмся без его запасных.
    next = next.filter(home)
    const watches = new Map([[this.#active!.id, this.#watches.get(this.#active!.id)!]])
    for (const c of next) {
      const at = home(c)
      if (!at) continue
      const old = this.#watches.get(c.id)
      if (old && kept.get(c.id) === at) {
        watches.set(c.id, old)
        continue
      }
      const signal = at === main ? this.#run.signal : AbortSignal.any([this.#run.signal, this.#side!.stop.signal])
      const w = new Watch(at.route(c.id), this.#d.endpoint, signal)
      // Сервер тот же, поэтому прежние ответы о нём ещё в силе.
      if (old) Object.assign(w, { last: old.last, history: old.history })
      watches.set(c.id, w)
    }
    this.#watches = watches
    // Кто ушёл из-под наблюдения и вернётся, того оценим заново.
    for (const id of this.#rated.keys()) if (!watches.has(id)) this.#rated.delete(id)
    this.#reserves = next
    this.#reservesAt = 0
    this.#notePids()
    this.#d.onChange()
    if (before && before !== this.#side) {
      before.stop.abort()
      await before.core.stop()
    }
  }

  /** Меняет запасных, которые молчат или сильно скачут. Ждать его нельзя: пока идёт проверка, слежение продолжается. */
  async #renew(now: number) {
    if (now < this.#renewAt || this.#d.searching()) return
    const samples = (c: Candidate) => this.#seen(this.#watches.get(c.id)?.history ?? [])
    const bad = faults(this.#seen(this.#pings), this.#reserves.map((c) => ({ id: c.id, samples: samples(c) })), now, this.#d.adviceMs ?? ADVICE_MS, { active: ACTIVE_EVERY, reserve: RESERVE_EVERY })
    if (!bad.size) return
    this.#renewAt = Infinity
    let done = false
    try {
      done = await this.#replaceReserves(bad)
    } finally {
      this.#renewAt = done ? 0 : Date.now() + RENEW_PAUSE
    }
  }

  async #replaceReserves(bad: Map<string, Fault>): Promise<boolean> {
    const run = this.#run
    const watched = new Set([this.#active!.id, ...this.#reserves.map((c) => c.id)])
    const free = this.#d.candidates().filter((c) => !watched.has(c.id) && !this.#benched(c.id) && (this.#dead.get(c.id) ?? 0) < Date.now() - 120_000)
    // Скачущий хотя бы отвечает, менять его на известного плохого незачем. Вместо молчащего сгодится и такой.
    const good = free.filter((c) => !this.#d.poor(c.id))
    const silent = [...bad.values()].includes('silent')
    const list = [...good, ...(silent ? free.filter((c) => !good.includes(c)) : [])].slice(0, bad.size + RENEW_EXTRA)
    const alive = await this.#tryOut(list)
    if (!alive.length) return false
    return this.#exclusive(async () => {
      // Пока шла проверка, могли сменить сервер, отключиться или начать подбор, а запасной мог ожить.
      if (this.#run !== run || this.#phase !== 'on' || this.#d.searching()) return false
      const taken = new Set([this.#active!.id, ...this.#reserves.map((c) => c.id)])
      const fresh = alive.filter((c) => !taken.has(c.id))
      const swaps: { from: Candidate; to: Candidate; fault: Fault }[] = []
      for (const fault of ['silent', 'rough'] as const) for (const from of this.#reserves) {
        if (bad.get(from.id) !== fault || from.id === this.#advice?.id) continue
        if (fault === 'silent' && !lostInRow(this.#watches.get(from.id)?.history ?? [])) continue
        const i = fresh.findIndex((c) => fault === 'silent' || good.includes(c))
        if (i >= 0) swaps.push({ from, to: fresh.splice(i, 1)[0]!, fault })
      }
      if (!swaps.length) return false
      const at = Date.now()
      const quality = new Map(swaps.map(({ from, fault }) => [from.id, fault === 'silent' ? silentQuality(at) : this.rating(from.id)]))
      // Проверенные временем стоят первыми: при сбое переключаемся на них.
      await this.#watchReserves([...this.#reserves.filter((c) => !quality.has(c.id)), ...swaps.map((s) => s.to)])
      let ok = false
      for (const { from, to, fault } of swaps) {
        if (!this.#reserves.includes(to)) continue
        ok = true
        this.#bench.set(from.id, { until: at + BENCH_MS, quality: quality.get(from.id)! })
        this.#note(`Запасной «${from.name}» ${fault === 'silent' ? 'не отвечает' : 'сильно скачет'}, вместо него «${to.name}»`)
      }
      return ok
    })
  }

  /** Кто из списка отвечает прямо сейчас. Очередь операций не занимает: переключение при сбое важнее. */
  async #tryOut(list: Candidate[]): Promise<Candidate[]> {
    if (!list.length) return []
    const run = this.#run.signal
    if (this.#ports.link) await this.#resolve(list)
    if (run.aborted) return []
    const iface = this.#ports.link ? this.#iface : null
    const core = (this.#trial = new CoreProcess(this.#d.coreBinary, buildProbeConfig(iface, this.#hosts), this.mainPorts))
    const stop = new AbortController()
    try {
      await core.start(list.map((c) => ({ id: c.id, outbound: bindOutbound(c.outbound, iface) })))
      if (run.aborted) return []
      this.#notePids()
      const signal = AbortSignal.any([run, stop.signal])
      const results = await Promise.all(list.map((c) => new Watch(core.route(c.id), this.#d.endpoint, signal).check()))
      if (run.aborted) return []
      // Кто не ответил, того две минуты не пробуем.
      list.forEach((c, i) => results[i]!.ms === null && this.#dead.set(c.id, Date.now()))
      return list.filter((_, i) => results[i]!.ms !== null)
    } catch {
      return []
    } finally {
      stop.abort()
      await core.stop()
      if (this.#trial === core) this.#trial = null
      if (this.#core) this.#notePids()
    }
  }

  async #relaunch() {
    if (this.#active) await this.#launch(this.#active, this.#reserves)
  }

  /** Для команд пользователя и системы: если ядро не запустилось, его поднимет #observe. */
  #tryLaunch = (active: Candidate, reserves: Candidate[]) => this.#launch(active, reserves).then(() => true, () => false)

  /** Прошлый запуск ядра не удался. Пока его нет, трафику некуда идти, поэтому пробуем до победы или отключения. */
  async #revive() {
    const active = this.#active
    if (this.#core || !this.connected || !active) return
    // Помешать мог и один из запасных, поэтому вторая попытка без них.
    await this.#relaunch().catch(() => this.#launch(active, []))
  }

  /** Обновляет счётчик трафика. Если ядро не ответило, остаётся прежнее число. */
  async #count() {
    const core = this.#core
    if (!core?.running) return
    const now = await readTraffic(core.route(STATS_ID), core.tag(DIRECT_ID))
    if (!now || this.#core !== core) return
    // Вычитание прямого трафика может на миг дать меньше прежнего, но назад счётчик не идёт.
    const sum = (k: keyof Traffic) => Math.max(this.#traffic?.[k] ?? 0, this.#earlier[k] + now[k])
    this.#traffic = { down: sum('down'), up: sum('up') }
  }

  /** Под каким адресом нас видно через текущий сервер. Только для показа. */
  async #identify() {
    const core = this.#core
    const active = this.#active
    if (!core || !active) return
    const text = await fetchThrough(core.route(active.id), this.#d.whoami, this.#run.signal)
    if (this.#active !== active || this.#core !== core) return
    const ip = /^ip=(\S+)$/m.exec(text ?? '')?.[1]
    const country = /^loc=([A-Z]{2})$/m.exec(text ?? '')?.[1]
    this.#exit = ip ? { ip, country: country ?? null } : null
    this.#d.onChange()
  }

  // ───────────── наблюдение ─────────────

  /** Слежение не должно оборваться из-за одной ошибки: без него некому вернуть интернет. */
  async #observe() {
    const life = this.#abort.signal
    while (!life.aborted) {
      const started = Date.now()
      if (this.#tun && !tunIsUp(this.#tun.name) && !(await this.#tunnelReturned())) return void this.#lostTunnel()
      if (life.aborted) return
      await this.#look(life, started).catch(() => {})
      await sleep(Math.max(0, (this.#phase === 'on' ? ACTIVE_EVERY : 3000) - (Date.now() - started)), life)
    }
  }

  async #look(life: AbortSignal, started: number) {
    if (signature() !== this.#network) await this.#networkChanged()
    if (life.aborted) return
    if (!this.#core) await this.#exclusive(() => this.#revive())
    if (life.aborted) return

    if (!this.#busy && started - this.#reservesAt >= RESERVE_EVERY) {
      // Включённый проверяется раз в две секунды, и отсчёт от прошлого срока, а не от опоздавшей проверки, сохраняет средний шаг.
      this.#checkReserves(started - this.#reservesAt < 2 * RESERVE_EVERY ? this.#reservesAt + RESERVE_EVERY : started)
    } else if (!this.#busy && this.#phase === 'on') this.#checkReserves(this.#reservesAt, this.#reserves.filter(this.#unknown))
    void this.#count()
    const watch = this.#active && this.#watches.get(this.#active.id)
    if (watch) {
      // Ответ задерживается: смотрим на запасные сразу, пока плохая минута не прошла. Если медлят и они, дело в сети человека.
      const calm = median(this.#seen(this.#pings).flatMap((p) => (p.ms === null ? [] : [p.ms])).sort((a, b) => a - b))
      const late = calm === null || this.#phase !== 'on' ? undefined : setTimeout(() => {
        if (!this.#busy && Date.now() - this.#reservesAt > COMPARE_EVERY) this.#checkReserves(Date.now())
      }, calm + JUMP_MS)
      const wasBusy = this.#busy
      const r = await watch.check().finally(() => clearTimeout(late))
      if (life.aborted) return
      const busy = wasBusy ?? this.#busy
      if (busy && this.#phase === 'on') {
        if (r.ms !== null) return
        // Замолчал совсем. Освобождаем канал, а activeDied спросит сервер ещё раз.
        busy.abort()
        return void (await this.#exclusive(() => this.#activeDied()))
      }
      // Пока шла проверка, сервер могли сменить: старый ответ больше ничего не значит.
      if (watch === this.#watches.get(this.#active!.id)) {
        this.#pings = [...this.#pings, { t: started, ms: r.ms, shaky: r.retried }].slice(-HISTORY)
        if (r.ms !== null) {
          if (this.#phase === 'offline' || this.#phase === 'lost' || this.#phase === 'searching') {
            this.#note(this.#phase === 'offline' ? 'Интернет вернулся' : `«${this.#active!.name}» снова отвечает`, 'good')
            this.#set('on')
            this.#reservesAt = 0
            this.#judgeFrom = Date.now()
          }
          if (this.#phase === 'on') {
            this.#advise(started)
            if (!this.#busy) void this.#renew(started).catch(() => {})
          }
          if (this.#phase === 'on' && this.#shaky()) await this.#exclusive(() => this.#replaceShaky())
        } else {
          // Не ответил ни по старому соединению, ни по новому. Решение примет activeDied после ещё одной попытки.
          await this.#exclusive(() => this.#activeDied())
        }
        this.#d.onChange()
      }
    }
  }

  /** Подробно не проверяли ни при подборе, ни здесь. Таких смотрим чаще, чтобы оценка появилась скорее. */
  #unknown = (c: Candidate) => this.#d.tested(c.id) === null && !this.#rated.has(c.id) && this.#seen(this.#watches.get(c.id)?.history ?? []).length < RATE_MIN

  #checkReserves(at: number, list = this.#reserves) {
    this.#reservesAt = at
    for (const c of list) void this.#watches.get(c.id)?.check().then(() => this.#d.onChange())
  }

  /** Ответы, по которым можно судить о нынешнем сервере и нынешней сети. */
  #seen = (list: Ping[]) => list.filter((p) => p.t >= this.#judgeFrom && !p.switched)

  /** Включённый сервер сбоит, а запасной работает ровно: предлагаем сменить, но сами связь не рвём. */
  #advise(now: number) {
    const active = this.#active!
    const span = this.#d.adviceMs ?? ADVICE_MS
    const mine = health(this.#seen(this.#pings), now, span, ACTIVE_EVERY)
    // После обрыва или замера скорости наблюдение начинается заново. Уже сделанное предложение до тех пор остаётся.
    if (!mine && this.#advice) return
    const tested = this.#d.tested(active.id)
    const reserves = this.#reserves.map((c) => ({ id: c.id, health: health(this.#seen(this.#watches.get(c.id)!.history), now, span, RESERVE_EVERY) }))
    const next = advise(mine, tested, reserves, this.#advice)
    if (next && !this.#blamed && troubleOf(mine!, tested) === 'rough') {
      this.#blamed = true
      this.#d.onFailure(active.id)
    }
    if (next && !this.#advice) {
      if (now < this.#quietUntil) return
      this.#quietUntil = now + ADVICE_PAUSE
      const to = this.#reserves.find((c) => c.id === next.id)!
      const [was, is] = next.why === 'slow' ? ['стал медленнее', 'быстрее'] : ['работает с перебоями', 'стабильнее']
      this.#note(`«${active.name}» ${was}, «${to.name}» сейчас ${is}`, 'warn')
      this.#d.notify(`${active.name} ${was}. ${to.name} сейчас ${is}, можно переключиться`)
    }
    this.#advice = next
  }

  dismissAdvice() {
    if (!this.#advice) return
    this.#advice = null
    this.#quietUntil = Date.now() + ADVICE_REFUSED
    this.#d.onChange()
  }

  /** Сервер отвечает, но слишком часто теряет запросы. */
  #shaky() {
    const last = this.#pings.filter((p) => p.t >= this.#judgeFrom).slice(-20)
    return last.length === 20 && last.filter((p) => p.shaky || p.ms === null).length >= 6
  }

  async #replaceShaky() {
    if (!this.#d.settings().autoSwitch) return
    const good = await this.#aliveReserve()
    if (!good || this.#abort.signal.aborted) return
    await this.#switch(good, 'shaky')
  }

  async #aliveReserve(): Promise<Candidate | null> {
    // Проверяем всех сразу, но ждём только до первого живого: зависший в конце списка не должен задерживать переключение.
    const checks = this.#reserves.map((c) => ({ c, check: this.#watches.get(c.id)!.check() }))
    for (const { c, check } of checks) if ((await check).ms !== null) return c
    return null
  }

  async #activeDied() {
    if (this.#abort.signal.aborted || !this.#active || !this.#core) return
    const active = this.#active
    const [reserve, online, again] = await Promise.all([
      this.#aliveReserve(),
      reachable(this.#core.route(DIRECT_ID), this.#d.internet, this.#run.signal),
      this.#watches.get(active.id)!.check(),
    ])
    if (this.#abort.signal.aborted || again.ms !== null) return
    // Если упало само ядро, проверки не прошли из-за него.
    if (!this.#core?.running) return
    this.#dead.set(active.id, Date.now())
    if (!reserve && !online) {
      if (this.#phase !== 'offline') {
        this.#set('offline')
        this.#note('Пропал интернет. Подключение восстановится само', 'warn')
      }
      return
    }
    if (!this.#d.settings().autoSwitch) {
      if (this.#phase !== 'lost') {
        this.#set('lost')
        this.#note(`«${active.name}» не отвечает. Автопереключение выключено`, 'bad')
        this.#d.notify(`${active.name} не отвечает`)
      }
      return
    }
    if (reserve) return this.#switch(reserve, 'died')

    // Запасные тоже молчат, а интернет есть: ищем дальше по списку.
    const first = this.#phase !== 'searching'
    this.#set('searching')
    const all = this.#d.candidates()
    const rest = this.#spareAll(all)
    const found = await this.#pick(rest.length ? rest.slice(0, MAX_TRIED) : all.slice(0, MAX_TRIED), all).catch(() => null)
    if (this.#abort.signal.aborted) return
    if (found) {
      if (found.id !== active.id) this.#d.onFailure(active.id)
      return this.#switched(found, active, 'died')
    }
    await this.#launch(active, this.#spare(active, all))
    if (first) {
      this.#note('Интернет есть, но серверы не отвечают. Продолжаю искать', 'bad')
      this.#d.notify('Серверы не отвечают. Возможно, пора обновить подписку')
    }
  }

  #spareAll(all: Candidate[]) {
    return all.filter((c) => (this.#dead.get(c.id) ?? 0) < Date.now() - 120_000)
  }

  async #switch(to: Candidate, end: 'died' | 'shaky') {
    this.#set('switching')
    const from = this.#active!
    this.#d.onFailure(from.id)
    const all = this.#d.candidates()
    // Прежний сервер остаётся в запасе последним: вдруг он оживёт раньше остальных.
    const reserves = this.#spare(to, [...this.#reserves.filter((c) => c.id !== to.id), ...all])
    await this.#launch(to, reserves.length ? reserves : [from])
    this.#switched(to, from, end)
  }

  #switched(to: Candidate, from: Candidate, end: 'died' | 'shaky') {
    const why = `«${from.name}» ${end === 'died' ? 'не отвечает' : 'теряет запросы'}`
    if (to.id !== from.id) this.#d.onServer(to, 'replaced', end)
    this.#pings = [...this.#pings, { t: Date.now(), ms: null, shaky: false, switched: true }].slice(-HISTORY)
    this.#exit = null
    this.#set('on')
    this.#note(`${why}, переключено на «${to.name}»`, 'warn')
    this.#d.notify(`Переключено на ${to.name}`)
    void this.#identify()
  }

  async #networkChanged() {
    await sleep(800, this.#abort.signal)
    const iface = await defaultInterface()
    // Адрес уже есть, а пути в интернет ещё нет: он появится без новых примет, поэтому посмотрим ещё раз.
    this.#network = iface ? signature() : UNKNOWN_NETWORK
    if (!iface) {
      if (this.#phase !== 'offline') {
        this.#set('offline')
        this.#note('Пропал интернет. Подключение восстановится само', 'warn')
      }
      return
    }
    // Рядом появилась виртуальная машина или второй адаптер, а путь в интернет прежний: соединения не трогаем.
    if (iface === this.#iface && addressOf(iface) === this.#address) return
    await this.#exclusive(async () => {
      if (this.#abort.signal.aborted || !this.connected) return
      this.#address = addressOf(iface)
      this.#iface = iface
      if (this.#ports.link) this.#localDns = await currentDns()
      this.#note('Сеть изменилась, подключение обновлено')
      await this.#relaunch()
      await this.#checkBarrier()
    })
  }

  /**
   * Туннель упал. Его поднимет часть с правами администратора, и выключать VPN рано: туннель вернулся бы уже без приложения
   * и увёл бы весь трафик в пустоту. Если есть кого защищать, до тех пор интернет закрыт для всех, иначе идёт без VPN.
   */
  async #tunnelReturned(): Promise<boolean> {
    const keep = this.#guarded.length > 0
    this.#set(keep ? 'offline' : 'lost')
    this.#note(keep ? 'Туннель перезапускается. Интернет ненадолго закрыт, чтобы защитить программы' : 'Туннель перезапускается. Несколько секунд сайты могут видеть ваш настоящий адрес', 'warn')
    for (let i = 0; i < (keep ? 60 : 40); i++) {
      await sleep(250, this.#abort.signal)
      if (this.#abort.signal.aborted || (this.#tun && tunIsUp(this.#tun.name))) return true
    }
    return false
  }

  async #lostTunnel() {
    const keep = this.#guarded.length > 0
    await this.#exclusive(async () => {
      if (this.#phase === 'off' || this.#abort.signal.aborted) return
      this.#abort.abort()
      const clean = await this.#teardown(keep)
      await this.checkHold()
      this.#finish(clean || this.#held ? 'Туннель закрылся, VPN выключен. Подключитесь снова' : 'Туннель закрылся с ошибкой. Если сайты не открываются, завершите «Тоннель» и запустите снова', 'lost')
      this.#d.notify('Туннель закрылся, VPN выключен')
    })
  }

  // ───────────── команды ─────────────

  /** Пользователь выбрал другой сервер, не отключаясь. */
  switchTo(id: string): Promise<boolean> {
    return this.#exclusive(async () => {
      if (!this.connected || this.#active?.id === id) return false
      const to = this.#d.candidates().find((c) => c.id === id)
      if (!to) return false
      this.#set('switching')
      const back = this.#active!
      const reserves = this.#reserves
      if (this.#ports.link) await this.#resolve([to])
      if (!(await this.#tryLaunch(to, this.#spare(to, this.#d.candidates())))) return false
      const ok = (await this.#watches.get(to.id)!.check()).ms !== null
      if (this.#abort.signal.aborted) return false
      if (!ok) {
        this.#dead.set(to.id, Date.now())
        if (!(await this.#tryLaunch(back, reserves.filter((c) => c.id !== to.id)))) return false
        this.#set('on')
        this.#note(`«${to.name}» не отвечает, остаёмся на «${back.name}»`, 'warn')
        return false
      }
      this.#dead.delete(to.id)
      this.#pings = []
      this.#exit = null
      this.#d.onServer(to, 'switched')
      this.#set('on')
      this.#note(`Переключено на «${to.name}»`, 'good')
      void this.#identify()
      return true
    })
  }

  /** Изменились настройки или список серверов: ядру нужна новая конфигурация. */
  reload(): Promise<void> {
    return this.#exclusive(async () => {
      if (!this.connected || !this.#active) return
      const all = this.#d.candidates()
      const active = all.find((c) => c.id === this.#active!.id) ?? this.#active
      if (this.#ports.link) await this.#resolve(all)
      await this.#tryLaunch(active, this.#spare(active, all))
    })
  }

  /** Компьютер проснулся: старые соединения мертвы, хотя сервер, скорее всего, жив. */
  wake(): Promise<void> {
    if (!this.connected) return Promise.resolve()
    return this.#exclusive(async () => {
      if (!this.connected) return
      const iface = await defaultInterface()
      this.#iface = iface ?? this.#iface
      this.#network = iface ? signature() : UNKNOWN_NETWORK
      this.#address = addressOf(this.#iface)
      if (this.#active && !(await this.#tryLaunch(this.#active, this.#reserves))) return
      this.#note('Компьютер проснулся, подключение обновлено')
      await this.#checkBarrier()
    })
  }

  /** keepGuard — не снимать защиту: сразу после этого приложение подключится снова. */
  disconnect(keepGuard = false): Promise<void> {
    if (this.#phase === 'off') return Promise.resolve()
    this.#abort.abort()
    this.#run.abort()
    this.#set('stopping')
    return this.#exclusive(async () => {
      if (this.#phase === 'off') return
      const clean = await this.#teardown(keepGuard)
      await this.checkHold()
      this.#finish(clean ? null : 'Не удалось вернуть сетевые настройки. Откройте «Системные настройки» → «Сеть» и проверьте прокси и DNS')
      this.#note('Отключено')
    })
  }

  #finish(error: string | null, end?: HistoryEnd) {
    this.#d.onOff(end)
    this.#since = null
    this.#active = null
    this.#reserves = []
    this.#watches.clear()
    this.#exit = null
    this.#error = error ? { text: error, canForce: false } : null
    this.#set('off')
  }

  /** Сначала возвращаем систему, потом гасим ядро: иначе был бы миг, когда трафику некуда идти. */
  async #teardown(keepGuard = false): Promise<boolean> {
    this.#run.abort()
    let clean = true
    // DNS вернула часть с правами администратора. Проверяем, а не делаем второй раз: обычному пользователю это запрещено.
    let restored = false
    if (this.#tun) {
      clean = await (keepGuard && this.#guarded.length ? this.#tun.hold() : this.#tun.stop())
      this.#tun = null
      this.#guarded = []
      this.#unprotected = false
      restored = clean && (await servicesWithTunnelDns().catch(() => ['?'])).length === 0
    }
    clean = (await this.#d.guard.disarm(restored)) && clean
    const core = this.#core
    this.#core = null
    await Promise.all([core?.stop(), this.#stopSide(), this.#trial?.stop()])
    return clean
  }

  killSync() {
    this.#core?.killSync()
    this.#side?.core.killSync()
    this.#trial?.killSync()
  }
}

const addressOf = (iface: string | null) => (iface ? (os.networkInterfaces()[iface] ?? []).filter((a) => a.family === 'IPv4').map((a) => a.address).join() : '')

function signature(): string {
  const list = Object.entries(os.networkInterfaces()).flatMap(([name, l]) =>
    /^(utun|awdl|llw|lo)/.test(name) ? [] : (l ?? []).filter((a) => !a.internal && a.family === 'IPv4' && !a.address.startsWith('169.254')).map((a) => `${name}|${a.address}`),
  )
  return list.sort().join(',')
}
