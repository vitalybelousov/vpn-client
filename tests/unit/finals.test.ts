import { expect, test } from 'vitest'
import { Runner, type NodeState } from '../../src/main/engine/runner.ts'
import { DEFAULT_SETTINGS } from '../../src/shared/types.ts'

const settings = { ...DEFAULT_SETTINGS, intervalMs: 20, concurrency: 8, maxRps: 1000 }

/** Отклик зависит от сервера и номера пробы, ждать его по-настоящему не нужно. */
async function search(ms: (id: string, n: number) => number, ids: string[]) {
  const nodes: NodeState[] = ids.map((id) => ({ id, name: id, status: 'idle', screening: null, series: null }))
  const count = new Map<string, number>()
  const runner = new Runner(nodes, { mode: 'quick', settings, method: 'https', endpoint: '', profileKey: 'k', finalMs: 1200 }, {
    createRoute: (id) => ({
      ready: true,
      connect: async () => ({ connectMs: 1, warmupMs: 1 }),
      probe: async () => {
        const n = (count.get(id) ?? 0) + 1
        count.set(id, n)
        return { status: 'ok' as const, ms: ms(id, n) }
      },
      close() {},
    }),
    coreError: () => null, checkInternet: async () => true, onNode() {}, onRun() {},
  })
  await runner.run()
  expect(runner.view()).toMatchObject({ phase: 'finished', progress: 1 })
  return { finals: nodes.filter((n) => n.series?.state === 'complete' && !n.series.short).map((n) => n.id) }
}

const base = (id: string) => 50 + Number(id.slice(1))
const ids = ['s1', 's2', 's3', 's4', 's5', 's6', 's7']

test('кто скакал в минутном финале, уступает место следующему ровному', async () => {
  // Короткий тест занимает пробы с 4-й по 33-ю. Скачки у s2 начинаются позже, поэтому он их прошёл незаметно.
  const r = await search((id, n) => (id === 's2' && n > 35 && n % 6 === 0 ? 400 : base(id)), ids)
  expect(r.finals).toEqual(['s1', 's2', 's3', 's4', 's5', 's6'])
}, 60_000)

test('все ровные: лишняя минута не нужна', async () => {
  expect((await search(base, ids)).finals).toEqual(['s1', 's2', 's3', 's4', 's5'])
}, 60_000)
