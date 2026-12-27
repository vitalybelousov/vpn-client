import type * as Fs from 'node:fs'
import path from 'node:path'
import type { UpdateView } from '../../shared/vpn.ts'
import { newer, openUpdate, UpdateError } from './format.ts'
import { assemble, cleanupOld, replaceApp, type Swapped } from './install.ts'

export const UPDATE_EXT = '.tonnelupdate'

export interface UpdaterOptions {
  /** Папка, куда складываются обновления. Приложение само замечает новые. */
  dir: string
  /** Путь к Tonnel.app. null при запуске из исходников. */
  app: string | null
  version: string
  key: string
  fs: typeof Fs
  onChange(): void
}

type Offer = { file: string; version: string; notes: string[] }

export class Updater {
  #o: UpdaterOptions
  #offer: Offer | null = null
  #installing = false
  #error: string | null = null
  #seen = new Map<string, string>()
  #timer: NodeJS.Timeout | null = null

  constructor(o: UpdaterOptions) {
    this.#o = o
  }

  view(): UpdateView | null {
    if (!this.#offer) return this.#error ? { version: null, notes: [], installing: false, error: this.#error } : null
    return { version: this.#offer.version, notes: this.#offer.notes, installing: this.#installing, error: this.#error }
  }

  start() {
    const { fs, app, dir } = this.#o
    if (app) cleanupOld(fs, app)
    try {
      fs.mkdirSync(dir, { recursive: true })
    } catch {
      return
    }
    this.scan()
    this.#timer = setInterval(() => this.scan(), 5000)
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer)
  }

  /** Находит в папке самую новую версию. Недокачанные и чужие файлы молча пропускает. */
  scan() {
    if (this.#installing) return
    const { fs, dir, version } = this.#o
    let names: string[]
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith(UPDATE_EXT) && !n.startsWith('.'))
    } catch {
      return
    }
    let best: Offer | null = this.#offer && fs.existsSync(this.#offer.file) ? this.#offer : null
    for (const n of names) {
      const file = path.join(dir, n)
      try {
        const st = fs.statSync(file)
        const stamp = `${st.size}|${st.mtimeMs}`
        if (this.#seen.get(file) === stamp) continue
        const { header } = openUpdate(fs.readFileSync(file), this.#o.key)
        this.#seen.set(file, stamp)
        if (!newer(header.version, version)) fs.rmSync(file, { force: true })
        else if (!best || newer(header.version, best.version)) best = { file, version: header.version, notes: header.notes }
      } catch {
        // Файл ещё копируется или повреждён. Посмотрим на следующем круге.
      }
    }
    if (best?.version !== this.#offer?.version || best?.file !== this.#offer?.file) {
      this.#offer = best
      this.#error = null
      this.#o.onChange()
    }
  }

  /** Пользователь открыл файл обновления сам. */
  open(file: string): boolean {
    try {
      const { header } = openUpdate(this.#o.fs.readFileSync(file), this.#o.key)
      if (!newer(header.version, this.#o.version)) throw new UpdateError(header.version === this.#o.version ? `Версия ${header.version} уже установлена` : `Установлена версия новее: ${this.#o.version}`)
      this.#offer = { file, version: header.version, notes: header.notes }
      this.#error = null
      this.#o.onChange()
      return true
    } catch (e) {
      this.#error = e instanceof UpdateError ? e.message : 'Не удалось прочитать файл обновления'
      this.#o.onChange()
      return false
    }
  }

  dismissError() {
    this.#error = null
    this.#o.onChange()
  }

  /** Заменяет приложение. Возвращает, что перезапускать, или null, если не вышло: причина уже в view(). */
  async install(): Promise<(Swapped & { version: string }) | null> {
    const { fs, app, dir } = this.#o
    const offer = this.#offer
    if (!offer || this.#installing) return null
    this.#installing = true
    this.#error = null
    this.#o.onChange()
    // Даём окну показать, что началась установка: сборка занимает главный процесс на пару секунд.
    await new Promise((r) => setTimeout(r, 200))
    try {
      if (!app) throw new UpdateError('Обновляется только установленное приложение')
      if (app.includes('/AppTranslocation/')) throw new UpdateError('Перетащите Tonnel в «Программы», откройте оттуда и повторите')
      const u = openUpdate(fs.readFileSync(offer.file), this.#o.key)
      try {
        const done = replaceApp(fs, app, u)
        fs.rmSync(offer.file, { force: true })
        return { ...done, version: offer.version }
      } catch (e) {
        if (e instanceof UpdateError || !['EACCES', 'EPERM', 'EROFS'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        // macOS не пускает в «Программы». Новая версия уже почти готова: собираем её в своей папке, останется перетащить.
        const ready = path.join(dir, 'Tonnel.app')
        fs.rmSync(ready, { recursive: true, force: true })
        assemble(fs, app, u, ready)
        throw new UpdateError(`macOS не дала заменить приложение. Новая версия лежит в папке ${path.basename(dir)}: закройте Тоннель и перетащите её в «Программы»`)
      }
    } catch (e) {
      this.#error = e instanceof UpdateError ? e.message : 'Обновиться не получилось. Прежняя версия на месте'
      return null
    } finally {
      this.#installing = false
      this.#o.onChange()
    }
  }
}
