import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Приватный временный каталог процесса ядра. Конфигурации в нём нет (она идёт через stdin),
// лежит только файл с номером процесса, чтобы после сбоя закрыть собственные остатки.
const PREFIX = 'tonnel-'
const PID_FILE = 'core.json'
export const CORE_NAME = 'tonnel-core'

export function createRuntimeDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), PREFIX))
  if (process.platform !== 'win32') chmodSync(dir, 0o700)
  return dir
}

export function removeRuntimeDir(dir: string) {
  try {
    // На Windows каталог освобождается не сразу после завершения процесса.
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  } catch {
    // Останется до следующего запуска: его уберёт cleanupLeftovers.
  }
}

export function writePidFile(dir: string, pid: number) {
  writeFileSync(path.join(dir, PID_FILE), JSON.stringify({ pid, owner: process.pid }), { mode: 0o600 })
}

/** Чистое окружение: без переменных прокси, чтобы ядро не свернуло на чужой маршрут. */
export function childEnv(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const keep = ['SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG', 'PATH', 'Path', 'WINEPREFIX', 'WINEDEBUG', 'SSL_CERT_FILE', 'SSL_CERT_DIR']
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k]
  env.XRAY_LOCATION_ASSET = dir
  return env
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Имя исполняемого файла процесса. Наше ядро переименовано, поэтому xray из Happ сюда не попадёт. */
function isOurCore(pid: number): boolean {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000 }).toString()
      return out.toLowerCase().includes(`"${CORE_NAME}.exe"`)
    }
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { timeout: 5000 }).toString().includes(CORE_NAME)
  } catch {
    return false
  }
}

/** Убирает каталоги и процессы, оставшиеся после аварийного завершения этого приложения. */
export function cleanupLeftovers(): { dirs: number; processes: number } {
  const result = { dirs: 0, processes: 0 }
  const tmp = os.tmpdir()
  let names: string[] = []
  try {
    names = readdirSync(tmp).filter((n) => n.startsWith(PREFIX))
  } catch {
    return result
  }
  for (const name of names) {
    const dir = path.join(tmp, name)
    try {
      const st = statSync(dir)
      if (!st.isDirectory()) continue
      if (process.getuid && st.uid !== process.getuid()) continue
      let info: { pid?: number; owner?: number } | null = null
      try {
        info = JSON.parse(readFileSync(path.join(dir, PID_FILE), 'utf8'))
      } catch {
        // Каталог без метки не наш или ещё создаётся: свежий не трогаем.
        if (Date.now() - st.mtimeMs < 60_000) continue
        if (readdirSync(dir).length > 0) continue
      }
      if (info) {
        if (info.owner && info.owner !== process.pid && alive(info.owner)) continue
        if (info.owner === process.pid) continue
        if (info.pid && alive(info.pid) && isOurCore(info.pid)) {
          process.kill(info.pid, 'SIGKILL')
          result.processes++
        }
      }
      removeRuntimeDir(dir)
      result.dirs++
    } catch {
      // Чужой или занятый каталог пропускаем.
    }
  }
  return result
}
