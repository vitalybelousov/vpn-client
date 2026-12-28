import { expect, test } from 'vitest'
import { trail, TRAIL_MAX } from '../../src/shared/trail.ts'

const even = (list: (number | null)[], step = 500) => list.map((ms, i) => ({ at: i * step, ms }))

test('несколько ответов остаются как есть', () => {
  expect(trail([], null)).toEqual([])
  expect(trail(even([80.4]), 80)).toEqual([[0, 80]])
  expect(trail(even([80.4, 91, null]), 85)).toEqual([[0, 80], [0.5, 91], [1, null]])
})

test('скачок и потерянный ответ не пропадают при сжатии', () => {
  const list: (number | null)[] = Array.from({ length: 130 }, () => 80)
  list[42] = 240
  list[43] = 30
  list[93] = null
  const t = trail(even(list), 80)
  expect(t).toHaveLength(TRAIL_MAX)
  expect(t.filter(([, ms]) => ms === 240)).toHaveLength(1)
  expect(t.filter(([, ms]) => ms === null)).toHaveLength(1)
})

test('частые и редкие проверки ложатся по времени', () => {
  const often = Array.from({ length: 20 }, (_, i) => ({ at: i * 2000, ms: 80 }))
  const rare = Array.from({ length: 25 }, (_, i) => ({ at: 40_000 + i * 15_000, ms: 80 }))
  const t = trail([...often, ...rare], 80)
  expect(t.filter(([x]) => x < 0.1).length).toBeLessThanOrEqual(3)
  expect(t.length).toBeGreaterThan(15)
  expect(t.map(([x]) => x)).toEqual([...t.map(([x]) => x)].sort((a, b) => a - b))
})
