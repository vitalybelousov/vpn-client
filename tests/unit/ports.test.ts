import { expect, test, vi } from 'vitest'
import { CoreProcess, reservePorts, type CoreEntry } from '../../src/main/core/coreProcess.ts'

/** Порты, которые «система» выдаст по очереди. */
const next = vi.hoisted(() => [] as number[])
vi.mock('node:net', () => ({
  createServer: () => {
    const port = next.shift()
    return {
      once() {},
      listen: (_: unknown, ready: () => void) => queueMicrotask(ready),
      address: () => ({ port }),
      close: (done: () => void) => done(),
    }
  },
}))

test('занятый общим входом порт не отдаётся, даже если система его предлагает', async () => {
  next.splice(0, Infinity, 5000, 5001, 5002)
  expect(await reservePorts(2, [5000])).toEqual([5001, 5002])
})

test('ядро не берёт порт общего входа под проверку серверов', async () => {
  next.splice(0, Infinity, 5001, 5000, 5002)
  let entries: CoreEntry[] = []
  // Само ядро здесь не нужно: смотрим только, какие порты попали в настройки.
  const core = new CoreProcess('/нет/такого/ядра', (e) => ((entries = e), {}), [5000])
  await expect(core.start(['a', 'b'].map((id) => ({ id, outbound: { protocol: 'blackhole', settings: {} } })))).rejects.toThrow('Ядро не запустилось')
  expect(entries.map((e) => e.access.port)).toEqual([5001, 5002])
  await core.stop()
})
