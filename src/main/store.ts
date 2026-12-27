import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Warned } from '../shared/plan.ts'
import type { Plan } from './import/plan.ts'

export interface Cipher {
  available(): boolean
  encrypt(text: string): Buffer
  decrypt(data: Buffer): string
  /** Файл зашифрован прежним способом, его пора пересохранить. */
  outdated?(data: Buffer): boolean
}

export interface Quality {
  /** scan — три пробы, short — короткий тест, final — минута наравне с другими лучшими. */
  tier: 'scan' | 'short' | 'final'
  ok: boolean
  median: number | null
  p95: number | null
  jitter: number | null
  failurePct: number
  score: number | null
  at: number
  reason?: string
}

export interface Secrets {
  /** Адрес подписки. null, если серверы вставлены списком. */
  url: string | null
  name: string
  kind: 'url' | 'text' | 'file' | 'clipboard'
  /** Последний удачно прочитанный список. По нему приложение открывается без интернета. */
  body: string
  updatedAt: number
  /** Результаты проверок по отпечатку сервера. */
  quality: Record<string, Quality>
  last: string | null
  /** Остаток и срок. Поля нет, если подписку сохранила версия, которая их не читала. */
  plan?: Plan | null
  warned?: Warned
}

export interface Prefs {
  mode: 'proxy' | 'tun'
  autoSwitch: boolean
  russianDirect: boolean
}

export const DEFAULT_PREFS: Prefs = { mode: 'proxy', autoSwitch: true, russianDirect: false }

/** Замена файла целиком: при сбое на диске останется либо старый, либо новый. */
function writeAtomic(file: string, data: string | Buffer) {
  const tmp = `${file}.new`
  writeFileSync(tmp, data, { mode: 0o600 })
  renameSync(tmp, file)
}

/** Подписка хранится зашифрованной ключом из «Связки ключей», настройки — обычным файлом: секретов в них нет. */
export class Store {
  #secret: string
  #prefs: string
  #cipher: Cipher
  /** Файл есть, но прочитать его не вышло: например, доступ к «Связке ключей» не дали. */
  locked = false

  constructor(dir: string, cipher: Cipher) {
    this.#secret = path.join(dir, 'subscription.bin')
    this.#prefs = path.join(dir, 'settings.json')
    this.#cipher = cipher
  }

  load(): Secrets | null {
    let raw: Buffer
    try {
      raw = readFileSync(this.#secret)
    } catch {
      return null
    }
    try {
      const d = JSON.parse(this.#cipher.decrypt(raw)) as Secrets
      if (typeof d.body !== 'string') return null
      const s = { ...d, quality: d.quality ?? {}, last: d.last ?? null }
      if (this.#cipher.outdated?.(raw)) this.save(s)
      return s
    } catch {
      this.locked = true
      return null
    }
  }

  /** false, если надёжно сохранить нельзя. Открытым текстом ключи не пишем. */
  save(s: Secrets): boolean {
    try {
      if (!this.#cipher.available()) return false
      writeAtomic(this.#secret, this.#cipher.encrypt(JSON.stringify(s)))
      this.locked = false
      return true
    } catch {
      return false
    }
  }

  clear() {
    rmSync(this.#secret, { force: true })
  }

  loadPrefs(): Prefs {
    try {
      const d = JSON.parse(readFileSync(this.#prefs, 'utf8')) as Partial<Prefs>
      return { mode: d.mode === 'tun' ? 'tun' : 'proxy', autoSwitch: d.autoSwitch !== false, russianDirect: d.russianDirect === true }
    } catch {
      return { ...DEFAULT_PREFS }
    }
  }

  savePrefs(p: Prefs) {
    try {
      writeAtomic(this.#prefs, JSON.stringify(p))
    } catch {
      // Настройки проживут до закрытия приложения.
    }
  }
}
