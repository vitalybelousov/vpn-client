import { realpathSync, statSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AppRule } from '../../shared/split.ts'
import type { FoundApp } from '../mac/apps.ts'
import { SystemError } from '../mac/shell.ts'
import { powershell, psq } from './shell.ts'

const { basename, dirname, join } = path.win32

/** Программы из Microsoft Store после каждого обновления лежат в новой папке, поэтому помним не путь, а имя пакета. */
const STORE = 'appx:'
export const APP_PATH = /^(?:[A-Z]:\\.+\.exe|appx:[\w.-]+_[a-z0-9]{13})$/i

/** Ярлыки умеет читать Electron. Функцию передаёт index.ts, без неё в списке будут только программы из Microsoft Store. */
export const shortcuts: { read: ((lnk: string) => string) | null } = { read: null }

const env = (name: string) => process.env[name] ?? ''
const same = (a: string, b: string) => a !== '' && a.toLowerCase() === b.toLowerCase()
const within = (p: string, dir: string) => dir !== '' && p.toLowerCase().startsWith(`${dir.toLowerCase()}\\`)

/** Рядом с программой лежат её помощники, поэтому правило действует на всю папку. Но не на общую вроде «Загрузок». */
export function scopeOf(exe: string, home = os.homedir()): string {
  const dir = dirname(exe)
  const shared = [home, env('ProgramFiles'), env('ProgramFiles(x86)'), env('LOCALAPPDATA'), env('APPDATA'), join(env('LOCALAPPDATA') || '\\', 'Programs')].some((d) => same(dir, d))
    || within(`${dir}\\`, env('SystemRoot') || 'C:\\Windows') || /^[A-Z]:\\?$/i.test(dir)
    || /^(desktop|downloads|documents|рабочий стол|загрузки|документы|office\d+)$/i.test(basename(dir))
  return shared ? exe : `${dir}\\`
}

interface Package { id: string; name: string; dir: string }

/** Установленные из Microsoft Store программы, которые видны в меню «Пуск». */
async function packages(only?: string): Promise<Package[]> {
  const r = await powershell(`$ErrorActionPreference='Stop'
$n=@{}
${only ? '' : `Get-StartApps | Where-Object { $_.AppID -match '!' } | ForEach-Object { $k=($_.AppID -split '!')[0]; if (!$n[$k]) { $n[$k]=$_.Name } }`}
$l=@(Get-AppxPackage | Where-Object { $_.InstallLocation -and ${only ? `$_.PackageFamilyName -eq ${psq(only)}` : `$n[$_.PackageFamilyName] -and !$_.IsFramework -and "$($_.SignatureKind)" -ne 'System'`} } | ForEach-Object { @{ id=$_.PackageFamilyName; name="$($n[$_.PackageFamilyName])"; dir=$_.InstallLocation } })
ConvertTo-Json -Compress -InputObject $l`)
  if (r.code !== 0) throw new SystemError('Windows не отдала список программ. Повторите подключение')
  return JSON.parse(r.stdout.trim() || '[]') as Package[]
}

/** Какие программы запускает пакет. Нужны и имена: пакет может обновиться, пока VPN включён, и папка станет другой. */
async function executables(dir: string): Promise<string[]> {
  const xml = await readFile(path.join(dir, 'AppxManifest.xml'), 'utf8').catch(() => '')
  return [...new Set([...xml.matchAll(/<(?:\w+:)?Application\b[^>]*\bExecutable="([^"]+\.exe)"/gi)].map((m) => m[1]!))]
}

/** Файл программы, каким его видит система: ярлыки и ссылки раскрыты. null, если это не программа. */
export async function resolveApp(p: string): Promise<string | null> {
  if (p.startsWith(STORE)) return APP_PATH.test(p) ? p : null
  try {
    const file = /\.lnk$/i.test(p) ? shortcuts.read!(p) : p
    // Именно native: он возвращает буквы в том же регистре, что и ядро, а сравнивает оно с учётом регистра.
    const real = realpathSync.native(file)
    return APP_PATH.test(real) && statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

export const displayNames = async (paths: string[]) => paths.map((p) => (p.startsWith(STORE) ? p.slice(STORE.length).replace(/_[^_]*$/, '') : basename(p).replace(/\.exe$/i, '')))

export const APP_DIRS = [env('ProgramData'), env('APPDATA')].filter(Boolean).map((d) => join(d, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))

/** Не программы, а их служебные ярлыки. */
const SERVICE = /uninst|удал|деинстал|readme|справка|\bhelp\b|website|веб-сайт/i
/** Сайт, установленный как программа, открывает тот же браузер. */
const PROXY = /^(chrome|msedge|brave|vivaldi)_proxy\.exe$/i

/** То же, что в меню «Пуск»: ярлыки и программы из Microsoft Store. Самого «Тоннеля» в списке нет. */
export async function listApps(dirs = APP_DIRS, own: string | null = null): Promise<FoundApp[]> {
  const found = new Map<string, FoundApp>()
  const scan = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await scan(p)
      else if (/\.lnk$/i.test(e.name) && shortcuts.read) {
        const name = e.name.replace(/\.lnk$/i, '')
        const exe = await resolveApp(p)
        if (!exe || same(exe, own ?? '') || SERVICE.test(name) || PROXY.test(basename(exe)) || within(exe, env('SystemRoot'))) continue
        if (!found.has(exe.toLowerCase())) found.set(exe.toLowerCase(), { path: exe, name })
      }
    }
  }
  const [store] = await Promise.all([packages().catch(() => []), (async () => { for (const d of dirs) await scan(d) })()])
  return [...found.values(), ...store.map((s) => ({ path: STORE + s.id, name: s.name }))].sort((a, b) => a.name.localeCompare(b.name, 'ru'))
}

/** Файл, из которого взять значок. */
export async function iconOf(p: string): Promise<string | null> {
  if (!p.startsWith(STORE)) return p
  const [found] = await packages(p.slice(STORE.length)).catch(() => [])
  const exe = found && (await executables(found.dir))[0]
  return exe ? path.join(found.dir, exe) : null
}

/** По чему ядро узнаёт программу: папка, если на конце косая черта, иначе файл или имя процесса. */
export async function processesOf(app: Pick<AppRule, 'path'>): Promise<string[]> {
  if (!app.path.startsWith(STORE)) return [scopeOf(app.path)]
  const found = await packages(app.path.slice(STORE.length))
  return (await Promise.all(found.map(async (f) => [`${f.dir}\\`, ...(await executables(f.dir)).map((e) => basename(e))]))).flat()
}

/** Общий процесс Windows, который показывает сайты внутри многих программ. */
const WEBVIEW = 'msedgewebview2.exe'

async function hasWebView(dir: string, depth: number): Promise<boolean> {
  const items = await readdir(dir, { withFileTypes: true }).catch(() => [])
  if (items.some((e) => /^webview2loader\.dll$/i.test(e.name))) return true
  if (depth > 0) for (const e of items) if (e.isDirectory() && (await hasWebView(path.join(dir, e.name), depth - 1))) return true
  return false
}

/** Чьи соединения открывает не сама программа, а общий процесс: закрывать нужно и его. */
export async function sharedProcesses(apps: Pick<AppRule, 'path'>[]): Promise<string[]> {
  for (const a of apps) {
    const dirs = a.path.startsWith(STORE) ? (await packages(a.path.slice(STORE.length))).map((p) => p.dir) : [dirname(a.path)]
    for (const d of dirs) if (await hasWebView(d, 3)) return [WEBVIEW]
  }
  return []
}
