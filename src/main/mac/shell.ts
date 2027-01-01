import { execFile } from 'node:child_process'

export interface Output {
  code: number
  stdout: string
  stderr: string
}

/** Кавычки для /bin/sh: внутри одинарных кавычек оболочка не раскрывает ничего. */
export const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

export function run(file: string, args: string[], timeoutMs = 10_000, signal?: AbortSignal): Promise<Output> {
  return new Promise((resolve) => {
    // UTF-8 нужен названиям сетей на русском. На язык ответов этих утилит он не влияет: macOS пишет их по-английски.
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024, ...(signal ? { signal } : {}), env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', HOME: process.env.HOME ?? '/' } }, (e, stdout, stderr) => {
      const code = e ? (typeof e.code === 'number' ? e.code : -1) : 0
      resolve({ code, stdout, stderr })
    })
  })
}

/** Команда не выполнилась. Текст для пользователя, без подробностей системы. */
export class SystemError extends Error {
  /** Пользователь сам закрыл окно с паролем. */
  cancelled = false
}
