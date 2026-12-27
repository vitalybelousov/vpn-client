import type * as Fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import type { RouteAccess } from '../core/coreProcess.ts'
import { openTunnel, parseEndpoint } from '../probe/tunnel.ts'
import { newer, openUpdate, UpdateError } from './format.ts'

/**
 * Открытый репозиторий с обновлениями. Лежат там только latest.json с номером версии и подписанные файлы.
 * Сайту мы не доверяем: подменить обновление без закрытого ключа нельзя, самое большее — спрятать новое.
 */
export const UPDATE_URL = 'https://raw.githubusercontent.com/vitalybelousov/vpn-client/main/'

const EVERY_MS = 4 * 3600_000
const RETRY_MS = 5 * 60_000
const TICK_MS = 5000
const MAX_FILE = 300 << 20

export type CheckResult = 'found' | 'latest'

export interface RemoteOptions {
  url: string
  /** Папка обновлений. Дальше файл подхватывает Updater, как и положенный руками. */
  dir: string
  version: string
  key: string
  ca?: string[] | undefined
  fs: typeof Fs
  /** Вход в подключённый сервер. Так обновление скачается и там, где GitHub не открывается. null: идём напрямую. */
  access(): RouteAccess | null
  /** Версия, которая уже скачана и ждёт установки. */
  offered(): string | null
  /** Новый файл лежит в папке. */
  onFile(): void
}

export class Remote {
  #o: RemoteOptions
  #busy: Promise<CheckResult> | null = null
  #nextAt = 0
  /** Прошлая проверка не удалась без VPN. Как только он включится, стоит попробовать снова. */
  #waitsForVpn = false
  #timer: NodeJS.Timeout | null = null
  #abort = new AbortController()

  constructor(o: RemoteOptions) {
    this.#o = o
  }

  start(delayMs = 15_000) {
    this.#nextAt = Date.now() + delayMs
    // Короткий шаг вместо одного длинного таймера: после сна компьютера срок проверяется по часам.
    this.#timer = setInterval(() => this.tick(), TICK_MS)
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer)
    this.#abort.abort()
  }

  tick() {
    if (this.#busy || (Date.now() < this.#nextAt && !(this.#waitsForVpn && this.#o.access()))) return
    // Сама по себе проверка молчит об ошибках: человек её не запускал.
    this.check().catch(() => {})
  }

  check(): Promise<CheckResult> {
    return (this.#busy ??= this.#check().then(
      (r) => {
        this.#nextAt = Date.now() + EVERY_MS
        this.#waitsForVpn = false
        return r
      },
      (e) => {
        this.#nextAt = Date.now() + RETRY_MS
        throw e
      },
    ).finally(() => (this.#busy = null)))
  }

  async #check(): Promise<CheckResult> {
    const { url, version, dir, fs, key } = this.#o
    const access = this.#o.access()
    this.#waitsForVpn = !access
    let latest: string
    try {
      latest = String((JSON.parse((await this.#get(new URL('latest.json', url), access, 64 << 10, 20_000)).toString()) as { version?: unknown }).version)
    } catch (e) {
      if (e instanceof UpdateError) throw e
      throw new UpdateError('Не удалось прочитать список обновлений')
    }
    if (!/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(latest)) throw new UpdateError('Не удалось прочитать список обновлений')
    if (!newer(latest, version)) return 'latest'
    const offered = this.#o.offered()
    if (offered && !newer(latest, offered)) return 'found'

    const name = `Tonnel-${latest}.tonnelupdate`
    const body = await this.#get(new URL(name, url), access, MAX_FILE, 10 * 60_000)
    if (openUpdate(body, key).header.version !== latest) throw new UpdateError('В файле обновления другая версия')
    fs.mkdirSync(dir, { recursive: true })
    const part = path.join(dir, `.${name}.part`)
    fs.writeFileSync(part, body)
    fs.renameSync(part, path.join(dir, name))
    this.#o.onFile()
    return 'found'
  }

  async #get(url: URL, access: RouteAccess | null, maxBytes: number, timeoutMs: number): Promise<Buffer> {
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(timeoutMs)])
    const ca = this.#o.ca
    const lost = () => new UpdateError(access ? 'Сервер обновлений не ответил. Повторите позже' : 'Сервер обновлений не ответил. Проверьте интернет или включите VPN и повторите')
    const socket = access ? await openTunnel(access, parseEndpoint(url.href, 'https', ca), 10_000, signal).catch(() => Promise.reject(lost())) : null
    return new Promise<Buffer>((resolve, reject) => {
      const req = https.get(url, { agent: false, signal, ca, headers: { 'User-Agent': 'Tonnel', 'Accept-Encoding': 'identity' }, ...(socket ? { createConnection: () => socket } : {}) }, (res) => {
        const stop = (e: UpdateError) => {
          reject(e)
          req.destroy()
        }
        if (res.statusCode === 404) return stop(new UpdateError('Репозиторий с обновлениями пуст или недоступен'))
        if (res.statusCode !== 200) return stop(new UpdateError(`Сервер обновлений ответил кодом ${res.statusCode}`))
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size > maxBytes) return stop(new UpdateError('Файл обновления слишком большой'))
          chunks.push(c)
        })
        res.on('error', () => stop(lost()))
        res.on('end', () => (res.complete ? resolve(Buffer.concat(chunks)) : stop(lost())))
      })
      req.on('error', () => reject(lost()))
    }).finally(() => socket?.destroy())
  }
}
