import { expect, test } from 'vitest'
import type { Sample } from '../../src/main/vpn/advice.ts'
import { rate, RATE_MIN } from '../../src/main/vpn/rating.ts'
import { steadiness } from '../../src/shared/groups.ts'

const samples = (list: (number | null)[], shaky: number[] = []): Sample[] => list.map((ms, i) => ({ t: i * 15_000, ms, shaky: shaky.includes(i) }))
const calm = (n: number) => Array.from({ length: n }, (_, i) => 80 + (i % 3))
const word = (s: Sample[]) => steadiness(rate(s)!)?.text

test('пока ответов мало или сервер молчит, оценки нет', () => {
  expect(rate(samples(calm(RATE_MIN - 1)))).toBeNull()
  expect(rate(samples([...calm(30), null, null]))).toBeNull()
  expect(rate(samples(calm(RATE_MIN)))).toMatchObject({ ok: true, median: 81, failurePct: 0 })
})

test('один потерянный ответ сразу виден на графике, а сервер ещё не молчит', () => {
  expect(rate(samples([...calm(30), null]))!.trail!.at(-1)).toEqual([1, null])
})

test('ровный остаётся ровным после одного скачка или одной второй попытки', () => {
  expect(word(samples(calm(20)))).toBe('ровно')
  expect(word(samples([...calm(10), 400, ...calm(10)]))).toBe('ровно')
  expect(word(samples(calm(20), [7]))).toBe('ровно')
})

test('повторные скачки и потери видны, а старые ответы забываются', () => {
  const jumpy = calm(20).map((v, i) => (i % 5 === 2 ? 400 : v))
  expect(word(samples(jumpy))).toBe('сильно скачет')
  expect(word(samples(calm(20), [3, 9, 15]))).not.toBe('ровно')
  expect(word(samples([...jumpy, ...calm(45)]))).toBe('ровно')
})
