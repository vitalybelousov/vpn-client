import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { run } from './shell.ts'

export interface HoldRecord {
  /** Туннели, которые могут держать защиту. Обычно один, при новом подключении недолго бывает два. */
  tunnels: string[]
  /** Названия защищённых программ. */
  apps: string[]
}

/** Последний из запасных маршрутов, см. barrierRoutes. netstat пишет его как «128.0/1». */
export const parseBarrier = (text: string) => /^128(?:\.0)*\/1\s.*\blo\d*\s*$/m.test(text)

/** Стоят ли запасные маршруты, то есть закрыт ли путь мимо туннеля. */
export async function barrierUp(): Promise<boolean> {
  return parseBarrier((await run('/usr/sbin/netstat', ['-rn', '-f', 'inet'], 5000)).stdout)
}

/**
 * Папка, через которую приложение просит часть с правами администратора снять защиту или остаться на страже.
 * Лежит отдельно от сеанса: его после аварии убирает сторож, а защита должна пережить и приложение, и сторожа.
 */
export class Hold {
  readonly dir: string

  constructor(userData: string) {
    this.dir = path.join(userData, 'protection')
  }

  #record = () => path.join(this.dir, 'state.json')
  stopFile = (tunnel: string) => path.join(this.dir, `stop-${tunnel}`)
  holdFile = (tunnel: string) => `${this.stopFile(tunnel)}.hold`

  read(): HoldRecord {
    try {
      const d = JSON.parse(readFileSync(this.#record(), 'utf8')) as Partial<Record<keyof HoldRecord, unknown>>
      const list = (v: unknown) => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string')
      return { tunnels: list(d.tunnels).filter((t) => /^(utun|tonnel)\d+$/.test(t)), apps: list(d.apps) }
    } catch {
      return { tunnels: [], apps: [] }
    }
  }

  write(r: HoldRecord) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    writeFileSync(this.#record(), JSON.stringify(r), { mode: 0o600 })
  }

  /** Просит снять защиту все туннели из записи. */
  stop() {
    if (existsSync(this.dir)) for (const t of this.read().tunnels) writeFileSync(this.stopFile(t), '')
  }

  /** Просит туннель больше не ждать приложение, а держать защиту самому. */
  hold(tunnel: string) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    writeFileSync(this.holdFile(tunnel), '')
  }

  clear() {
    if (existsSync(this.dir)) for (const f of readdirSync(this.dir)) rmSync(path.join(this.dir, f), { force: true })
  }
}
