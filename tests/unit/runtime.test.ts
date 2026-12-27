import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { cleanupLeftovers } from '../../src/main/core/runtimeDir.ts'
import { Runner, type NodeState, type RunnerDeps } from '../../src/main/engine/runner.ts'
import { RateLimiter } from '../../src/main/engine/limiter.ts'
import { HttpResponseReader } from '../../src/main/probe/httpReader.ts'
import type { ProbeOutcome, ProbeRoute } from '../../src/main/probe/route.ts'
import { RouteError } from '../../src/main/probe/tunnel.ts'
import { DEFAULT_SETTINGS } from '../../src/shared/types.ts'
import { coreBinary } from '../lab/lab.ts'

const alive = (pid: number) => {
  try {
    // В контейнере осиротевший процесс остаётся «зомби», пока его не заберёт init.
    if (process.platform === 'linux' && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))) return false
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('после аварии приложения следующий запуск убирает своё ядро и каталог, чужое не трогает', async () => {
  // Каталоги другого пользователя этого компьютера: их трогать нельзя, поэтому в счёт не идут.
  const others = readdirSync(os.tmpdir()).filter((n) => n.startsWith('tonnel-'))
  const code = `
    import { CoreProcess } from ${JSON.stringify(pathToFileURL(path.resolve('src/main/core/coreProcess.ts')).href)}
    const c = new CoreProcess(${JSON.stringify(coreBinary())})
    await c.start([{ id: 'x', outbound: { protocol: 'blackhole', settings: {} } }])
    console.log(c.pid)
    setInterval(() => {}, 1000)`
  const owner = spawn(process.execPath, ['--input-type=module-typescript', '--no-warnings', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] })
  const pid = await new Promise<number>((r) => owner.stdout.once('data', (b) => r(Number(String(b)))))
  expect(alive(pid)).toBe(true)
  // Живой владелец: ничего не трогаем.
  expect(cleanupLeftovers().processes).toBe(0)
  expect(alive(pid)).toBe(true)

  // Чужой процесс, на который случайно указывает старая метка.
  const stranger = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'])
  const dir = mkdtempSync(path.join(os.tmpdir(), 'tonnel-'))
  writeFileSync(path.join(dir, 'core.json'), JSON.stringify({ pid: stranger.pid, owner: 999_999_9 }))

  const gone = new Promise((r) => owner.once('exit', r))
  owner.kill('SIGKILL')
  await gone
  const r = cleanupLeftovers()
  expect(r).toMatchObject({ processes: 1 })
  await new Promise((d) => setTimeout(d, 200))
  expect(alive(pid)).toBe(false)
  expect(alive(stranger.pid!)).toBe(true)
  expect(existsSync(dir)).toBe(false)
  expect(readdirSync(os.tmpdir()).filter((n) => n.startsWith('tonnel-')).sort()).toEqual(others.sort())
  stranger.kill('SIGKILL')
})

test('разбор ответа: по частям, chunked, 1xx, закрытие, мусор', () => {
  const read = (parts: string[]) => {
    const r = new HttpResponseReader()
    let last: unknown
    for (const p of parts) last = r.push(Buffer.from(p))
    return last
  }
  expect(read(['HTTP/1.1 204 No Con', 'tent\r\nX: 1\r\n', '\r\n'])).toEqual({ status: 204, keepAlive: true })
  expect(read(['HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nab'])).toBe('more')
  expect(read(['HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nab', 'cde'])).toEqual({ status: 200, keepAlive: true })
  expect(read(['HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n', '0\r\n\r\n'])).toEqual({ status: 200, keepAlive: true })
  expect(read(['HTTP/1.1 103 Early Hints\r\n\r\nHTTP/1.1 204 X\r\nConnection: close\r\n\r\n'])).toEqual({ status: 204, keepAlive: false })
  expect(read(['HTTP/1.1 200 OK\r\n\r\nabc'])).toEqual({ status: 200, keepAlive: false })
  expect(read(['SSH-2.0-x\r\n\r\n'])).toBe('bad')
  expect(read([`HTTP/1.1 200 OK\r\nContent-Length: 99999999\r\n\r\n`])).toBe('bad')
})

test('общая частота запросов ограничена, пачек нет', async () => {
  const l = new RateLimiter(50)
  const s = new AbortController().signal
  const t: number[] = []
  await Promise.all(Array.from({ length: 10 }, async () => (await l.acquire(s), t.push(performance.now()))))
  t.sort((a, b) => a - b)
  for (let i = 1; i < t.length; i++) expect(t[i]! - t[i - 1]!).toBeGreaterThan(14)
  expect(l.slowDown(0.5)).toBe(true)
  expect(l.rps).toBe(25)
  expect(l.slowDown(0.5)).toBe(false)
})

/** Искусственные маршруты: проверяем реакцию на обрыв сети без настоящего обрыва. */
function fakeRunner(online: { value: boolean }, ids = ['a', 'b', 'c']) {
  const nodes: NodeState[] = ids.map((id) => ({ id, name: id, status: 'idle', screening: null, series: null }))
  class Fake implements ProbeRoute {
    ready = false
    async connect() {
      await new Promise((r) => setTimeout(r, 2))
      if (!online.value) throw new RouteError('connect', 'x')
      this.ready = true
      return { connectMs: 2, warmupMs: 1 }
    }
    async probe(): Promise<ProbeOutcome> {
      await new Promise((r) => setTimeout(r, 2))
      if (!online.value) return ((this.ready = false), { status: 'error', ms: null })
      return { status: 'ok', ms: 2 }
    }
    close() {
      this.ready = false
    }
  }
  const deps: RunnerDeps = { createRoute: () => new Fake(), coreError: () => null, checkInternet: async () => online.value, onNode: () => {}, onRun: () => {} }
  const settings = { ...DEFAULT_SETTINGS, samples: 30 as const, intervalMs: 220, maxRps: 1000 }
  return { nodes, runner: new Runner(nodes, { mode: 'full', settings, method: 'https', endpoint: '', profileKey: 'k' }, deps) }
}

test('пропал интернет: пауза, затем начатые серии повторяются', async () => {
  const online = { value: true }
  const { nodes, runner } = fakeRunner(online)
  const done = runner.run()
  await new Promise((r) => setTimeout(r, 700))
  online.value = false
  const end = performance.now() + 8000
  while (runner.view().phase !== 'paused' && performance.now() < end) await new Promise((r) => setTimeout(r, 20))
  expect(runner.view().pause?.reason).toBe('offline')
  online.value = true
  runner.resume()
  await done
  for (const n of nodes) {
    expect(n.status).toBe('done')
    expect(n.series!.probes).toHaveLength(30)
    expect(n.series!.probes.every((p) => p.status === 'ok')).toBe(true)
  }
})

test('прогноз появляется только после реальных замеров', async () => {
  const { runner } = fakeRunner({ value: true })
  expect(runner.view().etaMs).toBeNull()
  const done = runner.run()
  await new Promise((r) => setTimeout(r, 20))
  expect(runner.view().etaMs).toBeNull()
  await new Promise((r) => setTimeout(r, 1800))
  expect(runner.view().etaMs).toBeGreaterThan(0)
  await done
  expect(runner.view()).toMatchObject({ phase: 'finished', etaMs: null, progress: 1 })
})
