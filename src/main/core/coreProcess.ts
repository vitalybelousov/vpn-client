import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer, type Server } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { classifyCoreError, type CoreError } from './coreErrors.ts'
import { createRuntimeDir, removeRuntimeDir, writePidFile, childEnv } from './runtimeDir.ts'

/** Outbound ядра без тега. Содержит секреты: не логировать и не отдавать в renderer. */
export interface Outbound {
  protocol: string
  settings: Record<string, unknown>
  streamSettings?: Record<string, unknown>
}

export interface CoreRoute {
  id: string
  outbound: Outbound
}

export interface RouteAccess {
  id: string
  host: '127.0.0.1'
  port: number
  user: string
  pass: string
}

export interface CoreEntry extends CoreRoute {
  tag: number
  access: RouteAccess
}

const token = () => randomBytes(16).toString('hex')

/**
 * Резервирует свободные порты на loopback. Держим их открытыми до конца подбора, чтобы не получить повтор.
 * Порты из avoid не отдаём, даже если сейчас они свободны.
 */
export async function reservePorts(count: number, avoid: readonly number[] = []): Promise<number[]> {
  const servers: Server[] = []
  const ports: number[] = []
  try {
    while (ports.length < count) {
      const server = await new Promise<Server>((resolve, reject) => {
        const s = createServer()
        s.once('error', reject)
        s.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => resolve(s))
      })
      servers.push(server)
      const { port } = server.address() as { port: number }
      if (!avoid.includes(port)) ports.push(port)
    }
    return ports
  } finally {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
  }
}

export function buildCoreConfig(entries: CoreEntry[]): Record<string, unknown> {
  return {
    log: { loglevel: 'info', access: 'none', dnsLog: false },
    // Панели управления, API и статистики нет. Каждый вход слушает только loopback
    // и закрыт случайным паролем на один прогон.
    inbounds: entries.map((e) => ({
      tag: `in-${e.tag}`,
      listen: '127.0.0.1',
      port: e.access.port,
      protocol: 'http',
      settings: { accounts: [{ user: e.access.user, pass: e.access.pass }], allowTransparent: false },
    })),
    // Прямого выхода (freedom) в конфигурации нет вообще. Первый outbound выбирается
    // для трафика без правила, поэтому здесь стоит blackhole.
    outbounds: [
      { tag: 'block', protocol: 'blackhole' },
      ...entries.map((e) => ({ ...e.outbound, tag: `out-${e.tag}` })),
    ],
    routing: {
      domainStrategy: 'AsIs',
      rules: entries.map((e) => ({ type: 'field', inboundTag: [`in-${e.tag}`], outboundTag: `out-${e.tag}` })),
    },
    // Нулевые uplinkOnly/downlinkOnly: обрыв на стороне сервера сразу виден как обрыв, а не как тайм-аут.
    policy: { levels: { '0': { handshake: 8, connIdle: 600, uplinkOnly: 0, downlinkOnly: 0 } } },
  }
}

const START_TIMEOUT = 15_000

export class CoreStartError extends Error {}

/**
 * Один процесс ядра на прогон. Для каждого сервера свой вход 127.0.0.1:порт,
 * жёстко привязанный правилом к единственному выходу. Общего переключателя нет.
 */
export class CoreProcess extends EventEmitter<{ exit: [] }> {
  #binary: string
  #build: (entries: CoreEntry[]) => Record<string, unknown>
  #avoid: readonly number[]
  #child: ChildProcess | null = null
  #dir: string | null = null
  #entries = new Map<string, CoreEntry>()
  #byTag = new Map<string, string>()
  #sessions = new Map<string, string>()
  #errors = new Map<string, CoreError & { at: number }>()
  #stopping = false

  /**
   * avoid: порты общего входа. Пока ядро перезапускается, такой порт свободен, и система может выдать его под проверку
   * сервера. Ядро ставит SO_REUSEPORT, поэтому запустится без ошибки, а соединения разойдутся по двум входам.
   */
  constructor(binary: string, build: (entries: CoreEntry[]) => Record<string, unknown> = buildCoreConfig, avoid: readonly number[] = []) {
    super()
    this.#avoid = avoid
    this.#binary = binary
    this.#build = build
  }

  get pid() {
    return this.#child?.pid
  }

  get running() {
    return this.#child !== null && this.#child.exitCode === null && this.#child.signalCode === null
  }

  route(id: string): RouteAccess {
    const e = this.#entries.get(id)
    if (!e) throw new Error('Маршрут не найден')
    return e.access
  }

  /** Работает ли маршрут с этими же настройками. */
  serves({ id, outbound }: CoreRoute): boolean {
    return this.running && JSON.stringify(this.#entries.get(id)?.outbound) === JSON.stringify(outbound)
  }

  /** Номер маршрута в настройках ядра. */
  tag(id: string): number {
    return this.#entries.get(id)!.tag
  }

  get ports() {
    return [...this.#entries.values()].map((e) => e.access.port)
  }

  /** Последняя ошибка маршрута из журнала ядра, не старше since (performance.now). */
  lastError(id: string, since = 0): CoreError | null {
    const e = this.#errors.get(id)
    return e && e.at >= since ? { code: e.code, message: e.message } : null
  }

  async start(routes: CoreRoute[]): Promise<void> {
    if (this.#child) throw new Error('Ядро уже запущено')
    let failure = ''
    // Порт могли занять между подбором и запуском, поэтому берём новые и пробуем снова.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.#stopping) throw new CoreStartError('Запуск отменён')
      const ports = await reservePorts(routes.length, this.#avoid)
      this.#entries.clear()
      this.#byTag.clear()
      routes.forEach((r, i) => {
        const tag = i + 1
        this.#entries.set(r.id, {
          ...r,
          tag,
          access: { id: r.id, host: '127.0.0.1', port: ports[i]!, user: token(), pass: token() },
        })
        this.#byTag.set(`out-${tag}`, r.id)
      })
      const result = await this.#launch()
      if (result === 'ready') return
      failure = result
      await this.#kill()
      if (!/listen|address already in use|Only one usage|access permissions/i.test(result)) break
    }
    throw new CoreStartError(
      /listen|address already in use|Only one usage/i.test(failure)
        ? 'Не удалось занять локальные порты для ядра'
        : 'Ядро не запустилось',
    )
  }

  #launch(): Promise<'ready' | string> {
    this.#dir = createRuntimeDir()
    const child = spawn(this.#binary, ['run', '-config', 'stdin:', '-format', 'json'], {
      cwd: this.#dir,
      env: childEnv(this.#dir),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.#child = child
    if (child.pid) writePidFile(this.#dir, child.pid)

    // Конфигурация уходит в ядро через stdin и на диск не попадает.
    child.stdin!.on('error', () => {})
    child.stdin!.end(JSON.stringify(this.#build([...this.#entries.values()])))

    return new Promise((resolve) => {
      let settled = false
      const done = (r: string) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(r)
      }
      const timer = setTimeout(() => done('timeout'), START_TIMEOUT)
      const onLine = (line: string) => {
        if (!settled) {
          if (/core: Xray .* started/.test(line)) return done('ready')
          if (/Failed to start/i.test(line)) return done(line)
        }
        this.#onLog(line)
      }
      for (const stream of [child.stdout!, child.stderr!]) {
        const decoder = new StringDecoder('utf8')
        let rest = ''
        stream.on('data', (chunk: Buffer) => {
          rest += decoder.write(chunk)
          const lines = rest.split('\n')
          rest = lines.pop()!.slice(-65536)
          for (const l of lines) onLine(l)
        })
      }
      child.once('error', (e) => done(`spawn: ${e.message}`))
      child.once('exit', () => {
        done('exit')
        this.#cleanupDir()
        if (!this.#stopping && this.#child === child) this.emit('exit')
      })
    })
  }

  #onLog(line: string) {
    const session = /\] \[(\d+)\] (.*)$/.exec(line)
    if (!session) return
    const [, sid, text] = session as unknown as [string, string, string]
    const detour = /taking detour \[(out-\d+)\]/.exec(text)
    if (detour) {
      const node = this.#byTag.get(detour[1]!)
      if (node) this.#sessions.set(sid, node)
      if (this.#sessions.size > 4000) this.#sessions.delete(this.#sessions.keys().next().value!)
      return
    }
    const node = this.#sessions.get(sid)
    if (node && /fail|error|REALITY|invalid|closed|EOF/i.test(text) && !/retrying|dialing/i.test(text)) {
      const err = classifyCoreError(text)
      const prev = this.#errors.get(node)
      // «Соединение закрыто» — следствие. Не затираем им уже найденную точную причину.
      if (prev && prev.at > performance.now() - 3000 && (err.code === 'unknown' || err.code === 'closed')) return
      this.#errors.set(node, { ...err, at: performance.now() })
    }
  }

  #cleanupDir() {
    if (this.#dir) removeRuntimeDir(this.#dir)
    this.#dir = null
  }

  async #kill() {
    const child = this.#child
    if (!child) return
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const exited = new Promise<void>((r) => child.once('exit', () => r()))
      child.kill('SIGTERM')
      const force = setTimeout(() => child.kill('SIGKILL'), 1500)
      await exited
      clearTimeout(force)
    }
    this.#child = null
    this.#sessions.clear()
    this.#errors.clear()
    this.#cleanupDir()
  }

  async stop() {
    this.#stopping = true
    await this.#kill()
    this.#entries.clear()
    this.#byTag.clear()
  }

  /** Для аварийного выхода приложения: без ожидания. */
  killSync() {
    this.#stopping = true
    this.#child?.kill('SIGKILL')
    this.#cleanupDir()
  }
}

/** Проверяет конфигурации самим ядром. Возвращает id неприемлемых узлов с причиной. */
export async function findRejectedRoutes(binary: string, routes: CoreRoute[]): Promise<Map<string, string>> {
  const rejected = new Map<string, string>()
  let rest = routes
  while (rest.length) {
    const bad = await testOnce(binary, rest)
    if (!bad) break
    const victim = rest[bad.index]
    if (!victim) {
      // Ядро не назвало конкретный узел: делим список, пока не найдём виновника.
      if (rest.length === 1) {
        rejected.set(rest[0]!.id, bad.reason)
        break
      }
      const mid = Math.ceil(rest.length / 2)
      for (const half of [rest.slice(0, mid), rest.slice(mid)]) {
        for (const [id, reason] of await findRejectedRoutes(binary, half)) rejected.set(id, reason)
      }
      break
    }
    rejected.set(victim.id, bad.reason)
    rest = rest.filter((r) => r !== victim)
  }
  return rejected
}

function testOnce(binary: string, routes: CoreRoute[]): Promise<{ index: number; reason: string } | null> {
  const config = {
    log: { loglevel: 'warning', access: 'none' },
    outbounds: [
      { tag: 'block', protocol: 'blackhole' },
      ...routes.map((r, i) => ({ ...r.outbound, tag: `out-${i}` })),
    ],
  }
  return new Promise((resolve, reject) => {
    const dir = createRuntimeDir()
    const child = spawn(binary, ['run', '-test', '-config', 'stdin:', '-format', 'json'], {
      cwd: dir,
      env: childEnv(dir),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    if (child.pid) writePidFile(dir, child.pid)
    let out = ''
    const add = (b: Buffer) => (out = (out + b.toString('utf8')).slice(-65536))
    child.stdout.on('data', add)
    child.stderr.on('data', add)
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(config))
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
    child.once('error', (e) => {
      clearTimeout(timer)
      removeRuntimeDir(dir)
      reject(new CoreStartError(`Не удалось запустить ядро (${(e as NodeJS.ErrnoException).code ?? 'ошибка'})`))
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      removeRuntimeDir(dir)
      if (code === 0) return resolve(null)
      const m = /outbound (?:config|handler|detour)?[^>]*tag:? ?"?(?:out-)(\d+)/i.exec(out) ?? /\bout-(\d+)\b/.exec(out)
      resolve({ index: m ? Number(m[1]) : -1, reason: describeConfigError(out) })
    })
  })
}

function describeConfigError(text: string): string {
  if (/cipher|unknown method|not supported.*method/i.test(text)) return 'Ядро не поддерживает этот метод шифрования'
  if (/uuid|invalid.*"?id"?/i.test(text)) return 'Некорректный UUID'
  if (/publicKey|"password"|x25519|shortId|REALITY/i.test(text)) return 'Некорректные параметры Reality'
  if (/flow/i.test(text)) return 'Неподдерживаемое значение flow'
  if (/encryption/i.test(text)) return 'Неподдерживаемое шифрование VLESS'
  if (/has been removed/i.test(text)) return 'Параметр больше не поддерживается ядром'
  if (/TLS config/i.test(text)) return 'Некорректные параметры TLS'
  if (/transport|stream settings/i.test(text)) return 'Неподдерживаемые параметры транспорта'
  return 'Ядро не приняло конфигурацию'
}
