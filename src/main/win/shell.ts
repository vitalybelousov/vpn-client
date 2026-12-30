import { execFile } from 'node:child_process'
import path from 'node:path'
import type { Output } from '../mac/shell.ts'

/** Системные программы вызываем по полному пути: одноимённая программа из чужой папки не подставится. */
export const tool = (name: string) => path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name)
export const POWERSHELL = tool('WindowsPowerShell\\v1.0\\powershell.exe')

/** Текст скрипта идёт через ввод: так у него нет предела длины и русские буквы доходят без потерь. */
export const PS_ARGS = ['-NoProfile', '-NonInteractive', '-Command', '& ([scriptblock]::Create((New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)).ReadToEnd()))']

/** Строка для PowerShell. Он считает кавычками и типографские, поэтому удваиваем все. */
export const psq = (s: string) => `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`

export function run(file: string, args: string[], timeoutMs = 10_000, o: { signal?: AbortSignal | undefined; input?: string } = {}): Promise<Output> {
  return new Promise((resolve) => {
    const p = execFile(file, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, ...(o.signal ? { signal: o.signal } : {}) }, (e, stdout, stderr) => {
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, stdout, stderr })
    })
    p.stdin?.on('error', () => {})
    p.stdin?.end(o.input ?? '')
  })
}

export const powershell = (script: string, timeoutMs = 30_000, signal?: AbortSignal) =>
  run(POWERSHELL, PS_ARGS, timeoutMs, { signal, input: `$ProgressPreference='SilentlyContinue'\n[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false\n${script}` })
