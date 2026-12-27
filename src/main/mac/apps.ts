import { open, readdir, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AppRule } from '../../shared/split.ts'
import { run } from './shell.ts'

/** Safari macOS хранит отдельно от остальных программ и показывает среди них сама. */
export const APP_DIRS = ['/Applications', path.join(os.homedir(), 'Applications'), '/System/Applications', '/System/Cryptexes/App/System/Applications']

export interface FoundApp {
  path: string
  name: string
}

const fileName = (p: string) => path.basename(p).replace(/\.app$/i, '')

/** Папка программы, какой её видит система: ссылки раскрыты. null, если это не программа. */
export async function resolveApp(p: string): Promise<string | null> {
  try {
    const real = await realpath(p)
    return /\.app$/i.test(real) && (await stat(real)).isDirectory() ? real : null
  } catch {
    return null
  }
}

/** Названия, как их показывает Finder: «Календарь», а не Calendar. Если Spotlight выключен, остаются имена папок. */
export async function displayNames(paths: string[]): Promise<string[]> {
  const plain = paths.map(fileName)
  if (!paths.length) return plain
  const r = await run('/usr/bin/mdls', ['-raw', '-name', 'kMDItemDisplayName', ...paths], 5000)
  const names = r.stdout.replace(/\0$/, '').split('\0')
  if (r.code !== 0 || names.length !== paths.length) return plain
  return names.map((n, i) => (n.trim() && n !== '(null)' ? n.trim().replace(/\.app$/i, '') : plain[i]!))
}

/** Установленные программы: сами папки и один уровень вложенных, например «Утилиты». Самого «Тоннеля» в списке нет. */
export async function listApps(dirs = APP_DIRS, own: string | null = null): Promise<FoundApp[]> {
  const found = new Set<string>()
  const scan = async (dir: string, deep: boolean): Promise<void> => {
    const items = await readdir(dir, { withFileTypes: true }).catch(() => [])
    await Promise.all(items.map(async (e) => {
      if (e.name.startsWith('.')) return
      const p = path.join(dir, e.name)
      if (/\.app$/i.test(e.name)) {
        const real = await resolveApp(p)
        if (real && real !== own) found.add(real)
      } else if (deep && e.isDirectory()) await scan(p, false)
    }))
  }
  await Promise.all(dirs.map((d) => scan(d, true)))
  const paths = [...found]
  const names = await displayNames(paths)
  return paths.map((p, i) => ({ path: p, name: names[i]! })).sort((a, b) => a.name.localeCompare(b.name, 'ru'))
}

/**
 * По чему ядро узнаёт программу. Обычно хватает её папки: вспомогательные процессы лежат внутри.
 * Исключения: сайты в Safari открывает общий системный процесс, а Steam держит себя и игры в отдельной папке.
 */
export function processesOf(app: Pick<AppRule, 'path'>, home = os.homedir()): string[] {
  const own = `${app.path}/`
  const name = fileName(app.path)
  if (name === 'Safari') return [own, WEBKIT]
  if (name === 'Steam') return [own, `${home}/Library/Application Support/Steam/`]
  return [own]
}

/** Общий процесс macOS, который открывает сайты внутри Safari и многих других программ. */
export const WEBKIT = 'com.apple.WebKit.Networking'

/** Список библиотек стоит в начале исполняемого файла, а если файл сразу для двух процессоров, то в начале каждой половины. */
async function linksWebKit(file: string): Promise<boolean> {
  const f = await open(file, 'r').catch(() => null)
  if (!f) return false
  try {
    const read = async (at: number, size: number) => {
      const b = Buffer.alloc(size)
      return b.subarray(0, (await f.read(b, 0, size, at)).bytesRead)
    }
    const head = await read(0, 4096)
    const parts = head.length >= 8 && head.readUInt32BE(0) === 0xcafebabe ? Array.from({ length: Math.min(head.readUInt32BE(4), 4) }, (_, i) => head.readUInt32BE(8 + i * 20 + 8)) : [0]
    for (const at of parts) if ((await read(at, 64 * 1024)).includes('/WebKit.framework/')) return true
    return false
  } catch {
    return false
  } finally {
    await f.close()
  }
}

/**
 * Показывает ли программа сайты средствами macOS. Тогда её соединения открывает общий процесс, и закрывать нужно и его.
 * Программам на Electron он не нужен: у них своя сетевая часть внутри.
 */
export async function usesWebKit(app: string): Promise<boolean> {
  const inside = path.join(app, 'Contents')
  const files = (await readdir(path.join(inside, 'MacOS')).catch(() => [])).map((f) => path.join(inside, 'MacOS', f))
  const frameworks = (await readdir(path.join(inside, 'Frameworks')).catch(() => [])).filter((f) => f.endsWith('.framework') && f !== 'Electron Framework.framework')
  files.push(...frameworks.map((f) => path.join(inside, 'Frameworks', f, path.basename(f, '.framework'))))
  for (const f of files) if (await linksWebKit(f)) return true
  return false
}
