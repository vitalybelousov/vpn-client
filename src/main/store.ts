import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { HistoryItem } from '../shared/history.ts'
import type { Warned } from '../shared/plan.ts'
import { NO_SPLIT, type AppRule, type Route, type SiteRule, type Split } from '../shared/split.ts'
import type { Trail } from '../shared/trail.ts'
import type { Plan } from './import/plan.ts'
import { sys } from './system.ts'
import { parseAddress } from './vpn/split.ts'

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
  /** Больших скачков за проверку. Поля нет, если проверяла прежняя версия. */
  jumps?: number
  /** Последние ответы для графика. Поля нет, если проверяла прежняя версия или сервер не ответил. */
  trail?: Trail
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
  /** Когда сервер в последний раз подвёл во время работы, по отпечатку. */
  failed?: Record<string, number>
  /** Остаток и срок. Поля нет, если подписку сохранила версия, которая их не читала. */
  plan?: Plan | null
  warned?: Warned
}

/** Запись истории. Сервер узнаём по отпечатку. */
export type HistoryRecord = HistoryItem & { fp: string }

export interface History {
  items: HistoryRecord[]
  /** Когда приложение в последний раз было живо: по этому времени закрываем запись, оборванную аварией. */
  seen: number
}

export interface Prefs {
  mode: 'proxy' | 'tun'
  autoSwitch: boolean
  russianDirect: boolean
  /** Какие сайты и программы идут через VPN, а какие мимо. */
  split: Split
}

export const DEFAULT_PREFS: Prefs = { mode: 'proxy', autoSwitch: true, russianDirect: false, split: NO_SPLIT }

/** Файл настроек могли поправить руками. Негодные правила пропускаем: из-за одного ядро не приняло бы всю конфигурацию. */
function readSplit(v: unknown): Split {
  const d = (v && typeof v === 'object' ? v : {}) as Partial<Record<keyof Split, unknown>>
  const list = (x: unknown) => (Array.isArray(x) ? x : []).filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && (r.route === 'vpn' || r.route === 'direct'))
  const sites = list(d.sites).flatMap((r): SiteRule[] => {
    try {
      return [{ address: parseAddress(String(r.address)), route: r.route as Route }]
    } catch {
      return []
    }
  })
  const apps = list(d.apps).flatMap((r): AppRule[] => (typeof r.path === 'string' && sys.appPath.test(r.path) && typeof r.name === 'string' ? [{ path: r.path, name: r.name, route: r.route as Route, ...(r.guard === true && r.route === 'vpn' ? { guard: true as const } : {}) }] : []))
  return { rest: d.rest === 'direct' ? 'direct' : 'vpn', apps, sites }
}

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
  #history: string
  #cipher: Cipher
  /** Файл есть, но прочитать его не вышло: например, доступ к «Связке ключей» не дали. */
  locked = false

  constructor(dir: string, cipher: Cipher) {
    this.#secret = path.join(dir, 'subscription.bin')
    this.#prefs = path.join(dir, 'settings.json')
    this.#history = path.join(dir, 'history.bin')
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
    rmSync(this.#history, { force: true })
  }

  /** История лежит отдельно от подписки: она пишется каждую минуту, и повредить подписку при этом нельзя. */
  loadHistory(): History {
    try {
      const d = JSON.parse(this.#cipher.decrypt(readFileSync(this.#history))) as History
      const items = d.items.filter((x) => typeof x.at === 'number' && typeof x.name === 'string' && typeof x.fp === 'string')
      return { items, seen: Number(d.seen) || 0 }
    } catch {
      return { items: [], seen: 0 }
    }
  }

  saveHistory(h: History) {
    try {
      if (this.#cipher.available()) writeAtomic(this.#history, this.#cipher.encrypt(JSON.stringify(h)))
    } catch {
      // История проживёт до закрытия приложения.
    }
  }

  loadPrefs(): Prefs {
    try {
      const d = JSON.parse(readFileSync(this.#prefs, 'utf8')) as Partial<Prefs>
      return { mode: d.mode === 'tun' ? 'tun' : 'proxy', autoSwitch: d.autoSwitch !== false, russianDirect: d.russianDirect === true, split: readSplit(d.split) }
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
