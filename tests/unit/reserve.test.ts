import { expect, test } from 'vitest'
import type { Sample } from '../../src/main/vpn/advice.ts'
import { faults } from '../../src/main/vpn/reserve.ts'

const NOW = 600_000, SPAN = 180_000, EVERY = { active: 2000, reserve: 5000 }
/** Ответы запасного раз в пять секунд, последний только что. */
const list = (f: (i: number) => number | null, n = 60): Sample[] => Array.from({ length: n }, (_, i) => ({ t: NOW - (n - 1 - i) * 5000, ms: f(i), shaky: false }))
const active = Array.from({ length: 90 }, (_, i) => ({ t: NOW - (89 - i) * 2000, ms: 60, shaky: false }))
const good = list((i) => 80 + (i % 3))
const jumpy = list((i) => (i % 5 === 2 ? 400 : 80))
const run = (r: Record<string, Sample[]>, a = active) => Object.fromEntries(faults(a, Object.entries(r).map(([id, samples]) => ({ id, samples })), NOW, SPAN, EVERY))

test('молчащего меняем через полминуты, но не за короткий провал', () => {
  expect(run({ a: list((i) => (i >= 54 ? null : 80)), b: good, c: good, d: good })).toEqual({ a: 'silent' })
  expect(run({ a: list((i) => (i >= 57 ? null : 80)), b: good, c: good, d: good })).toEqual({})
  // Ни разу не ответил с самого начала.
  expect(run({ a: list(() => null, 6), b: good })).toEqual({ a: 'silent' })
  expect(run({ a: [], b: good })).toEqual({})
})

test('включённый отвечает, поэтому молчащих меняем, сколько бы их ни было', () => {
  const dead = list(() => null)
  expect(run({ a: dead, b: dead, c: dead, d: good })).toEqual({ a: 'silent', b: 'silent', c: 'silent' })
})

test('сильно скачет — меняем, а один скачок, короткий всплеск и малое время наблюдения прощаем', () => {
  expect(run({ a: jumpy, b: good, c: good, d: good })).toEqual({ a: 'rough' })
  expect(run({ a: list((i) => (i === 40 ? 900 : 80)), b: good })).toEqual({})
  expect(run({ a: list((i) => (i >= 40 && i < 45 ? 400 : 80)), b: good })).toEqual({})
  expect(run({ a: jumpy.slice(-25), b: good })).toEqual({})
})

test('скачет большинство: виновата сеть, никого не меняем', () => {
  expect(run({ a: jumpy, b: jumpy, c: jumpy, d: good })).toEqual({})
  expect(run({ a: jumpy, b: jumpy, c: good, d: good })).toEqual({ a: 'rough', b: 'rough' })
  const rough = active.map((s, i) => (i % 15 === 7 ? { ...s, ms: 400 } : s))
  expect(run({ a: jumpy, b: jumpy, c: good, d: good }, rough)).toEqual({})
})
