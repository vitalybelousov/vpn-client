import type * as Fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { q } from '../mac/shell.ts'
import { sha256, UpdateError, unpackParts, type UpdateHeader } from './format.ts'

type FileSystem = Pick<typeof Fs, 'readdirSync' | 'readFileSync' | 'writeFileSync' | 'mkdirSync' | 'chmodSync' | 'symlinkSync' | 'renameSync' | 'rmSync' | 'existsSync'>

/** Имя внутри приложения не может указывать наружу, даже если перечень подписан. */
function inside(root: string, rel: string): string {
  const full = path.resolve(root, rel)
  if (path.isAbsolute(rel) || !full.startsWith(root + path.sep)) throw new UpdateError('В обновлении неверный путь')
  return full
}

function* walk(fs: FileSystem, dir: string): Generator<string> {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) yield* walk(fs, p)
    else if (e.isFile()) yield p
  }
}

/** Собирает новую версию рядом: новые файлы из обновления, остальные из установленного приложения. Каждый сверяется с перечнем. */
export function assemble(fs: FileSystem, current: string, u: { header: UpdateHeader; payload: Buffer }, dest: string) {
  const fresh = unpackParts(u)
  const have = new Map<string, string>()
  for (const f of walk(fs, current)) have.set(sha256(fs.readFileSync(f)), f)
  try {
    fs.mkdirSync(dest)
    for (const f of u.header.files) {
      const to = inside(dest, f.path)
      fs.mkdirSync('dir' in f ? to : path.dirname(to), { recursive: true })
      // Пустые папки языков тоже нужны: по ним macOS понимает, на каких языках говорит приложение.
      if ('dir' in f) continue
      if ('link' in f) {
        inside(dest, path.relative(dest, path.resolve(path.dirname(to), f.link)))
        fs.symlinkSync(f.link, to)
        continue
      }
      const from = have.get(f.sha256)
      const data = fresh.get(f.sha256) ?? (from ? fs.readFileSync(from) : null)
      if (!data || sha256(data) !== f.sha256) throw new UpdateError('Обновление не подходит к установленной версии. Скачайте приложение целиком')
      fs.writeFileSync(to, data)
      fs.chmodSync(to, f.mode & 0o755)
    }
  } catch (e) {
    fs.rmSync(dest, { recursive: true, force: true })
    throw e
  }
}

const OLD = '.Tonnel-old-'
const NEXT = '.Tonnel-next-'

export interface Swapped {
  app: string
  old: string
}

/** Ставит новую версию на место прежней. Либо получается целиком, либо всё остаётся как было. */
export function replaceApp(fs: FileSystem, app: string, u: { header: UpdateHeader; payload: Buffer }): Swapped {
  const id = randomBytes(4).toString('hex')
  const folder = path.dirname(app)
  const next = path.join(folder, `${NEXT}${id}.app`)
  const old = path.join(folder, `${OLD}${id}.app`)
  assemble(fs, app, u, next)
  try {
    fs.renameSync(app, old)
  } catch (e) {
    fs.rmSync(next, { recursive: true, force: true })
    throw e
  }
  try {
    fs.renameSync(next, app)
  } catch (e) {
    fs.renameSync(old, app)
    fs.rmSync(next, { recursive: true, force: true })
    throw e
  }
  return { app, old }
}

/** Остатки прерванного обновления. */
export function cleanupOld(fs: FileSystem, app: string) {
  const folder = path.dirname(app)
  try {
    for (const n of fs.readdirSync(folder)) if (/^\.Tonnel-(old|next)-[0-9a-f]{8}\.app$/.test(n)) fs.rmSync(path.join(folder, n), { recursive: true, force: true })
  } catch {
    // Чужая папка без прав на запись: мусору там взяться неоткуда.
  }
}

/**
 * Ждёт, пока прежняя версия закроется, и открывает новую. Если та за полминуты не сообщила,
 * что запустилась, возвращает прежнюю: остаться без VPN-клиента хуже, чем без обновления.
 */
export function relaunchScript(s: Swapped, pid: number, mark: string): string {
  const bad = s.old.replace(OLD, NEXT)
  return `trap '' HUP INT
rm -f ${q(mark)}
while kill -0 ${pid} 2>/dev/null; do sleep 0.2; done
/usr/bin/open ${q(s.app)}
n=0
while [ ! -e ${q(mark)} ] && [ "$n" -lt 100 ]; do sleep 0.3; n=$((n+1)); done
if [ -e ${q(mark)} ]; then
  rm -rf ${q(s.old)}
else
  mv ${q(s.app)} ${q(bad)} && mv ${q(s.old)} ${q(s.app)} && /usr/bin/open ${q(s.app)}
  rm -rf ${q(bad)}
fi
`
}
