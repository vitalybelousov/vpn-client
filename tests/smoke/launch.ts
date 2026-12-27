import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'

export interface Launched {
  page: Page
  browser: Browser
  child: ChildProcess
  output(): string
  userData: string
  temp: string
  quit(): Promise<void>
  cleanup(): void
}

const freePort = () =>
  new Promise<number>((r) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo
      s.close(() => r(port))
    })
  })

/** Запускает настоящее окно приложения (из исходников или из установленной сборки) и подключается к нему. */
export async function launch(test: Record<string, unknown>, command: string, args: string[] = [], opts: { silent?: boolean; profile?: string } = {}): Promise<Launched> {
  // Кириллица и пробелы, как в имени пользователя Windows. Временная папка приложения тоже внутри.
  const userData = mkdtempSync(path.join(os.tmpdir(), 'тн Ян '))
  const temp = path.join(userData, 'вр ф')
  mkdirSync(temp)
  const file = path.join(userData, 'test.json')
  writeFileSync(file, JSON.stringify(test))
  const port = await freePort()
  const flags = [...args, '--test-mode', `--remote-debugging-port=${port}`]
  if (process.platform === 'linux') flags.push('--disable-gpu')
  const env = { ...process.env, TONNEL_TEST: file, TONNEL_USER_DATA: opts.profile ?? path.join(userData, 'Профиль'), TEMP: temp, TMP: temp, TMPDIR: temp }
  delete (env as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE
  const child = spawn(command, flags, { env, stdio: opts.silent ? 'ignore' : ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout?.on('data', (b) => (out = (out + b).slice(-4000)))
  child.stderr?.on('data', (b) => (out = (out + b).slice(-4000)))

  let browser: Browser | null = null
  for (const end = Date.now() + 60_000; !browser; ) {
    if (child.exitCode !== null) throw new Error(`Приложение завершилось с кодом ${child.exitCode}\n${out}`)
    if (Date.now() > end) throw new Error(`Приложение не открылось\n${out}`)
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5000 }).catch(() => null)
    if (!browser) await new Promise((r) => setTimeout(r, 300))
  }
  let page: Page | undefined
  for (const end = Date.now() + 30_000; !page; ) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith('app://ui/index.html'))
    if (Date.now() > end) throw new Error(`Окно не найдено\n${out}`)
    if (!page) await new Promise((r) => setTimeout(r, 200))
  }
  return {
    page, browser, child, userData, temp,
    output: () => out,
    quit: async () => {
      const gone = child.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => child.once('exit', () => r()))
      const session = await browser!.newBrowserCDPSession().catch(() => null)
      await session?.send('Browser.close').catch(() => {})
      const forced = setTimeout(() => child.kill(), 10_000)
      await gone
      clearTimeout(forced)
    },
    cleanup: () => rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }),
  }
}
