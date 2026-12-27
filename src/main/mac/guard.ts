import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { CORE_NAME } from '../core/runtimeDir.ts'
import { q, run } from './shell.ts'

/**
 * Сторож. Обычный процесс без особых прав, живёт отдельно от приложения.
 * Если приложение исчезнет, не попрощавшись, сторож вернёт сетевые настройки и закроет ядро.
 *
 * Каталог сеанса лежит в данных приложения, а не во временных файлах: если пропадёт питание,
 * при следующем запуске по нему видно, что осталось исправить.
 */
export class Guard {
  readonly dir: string

  constructor(userData: string) {
    this.dir = path.join(userData, 'session')
  }

  #file = (name: string) => path.join(this.dir, name)

  /** Остался ли незакрытый сеанс после аварии. */
  get dirty() {
    return existsSync(this.#file('restore.sh'))
  }

  /** Записывает, как всё вернуть, и только потом разрешает что-либо менять. */
  arm(restore: string) {
    rmSync(this.dir, { recursive: true, force: true })
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    writeFileSync(this.#file('restore.sh'), `${restore || ':'}\n`, { mode: 0o600 })
    const script = `trap '' HUP INT
while kill -0 ${process.pid} 2>/dev/null; do
  [ -e ${q(this.#file('done'))} ] && exit 0
  sleep 1
done
[ -e ${q(this.#file('done'))} ] && exit 0
[ -e ${q(this.#file('restore.sh'))} ] || exit 0
/bin/sh ${q(this.#file('restore.sh'))}
for P in $(cat ${q(this.#file('core.pid'))} 2>/dev/null); do
  ps -p "$P" -o command= | grep -q ${q(CORE_NAME)} && kill -9 "$P"
done
rm -rf ${q(this.dir)}
`
    // Своя группа процессов: сигнал приложению сторожа не заденет.
    spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore', cwd: '/' }).unref()
  }

  /** Ядра перезапускаются при смене сервера и запасных, сторож должен знать все текущие. */
  notePids(...pids: (number | undefined)[]) {
    const known = pids.filter((p) => p !== undefined)
    if (known.length && existsSync(this.dir)) writeFileSync(this.#file('core.pid'), known.join('\n'), { mode: 0o600 })
  }

  /** Возвращает настройки и отпускает сторожа. */
  async disarm(alreadyRestored = false): Promise<boolean> {
    if (!existsSync(this.dir)) return true
    let ok = true
    if (this.dirty && !alreadyRestored) ok = (await run('/bin/sh', [this.#file('restore.sh')], 20_000)).code === 0
    // После аварии прежний сторож может одновременно с нами всё вернуть и убрать каталог. Значит, чинить уже нечего.
    if (!existsSync(this.dir)) return true
    if (!ok) return false
    try {
      writeFileSync(this.#file('done'), '')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw e
    }
    rmSync(this.#file('restore.sh'), { force: true })
    return true
  }
}
