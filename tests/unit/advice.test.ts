import { expect, test } from 'vitest'
import { advise, health, troubleOf, type Health, type Sample } from '../../src/main/vpn/advice.ts'

const WINDOW = 180_000
const samples = (n: number, every: number, f: (i: number) => number | null): Sample[] => Array.from({ length: n }, (_, i) => ({ t: i * every, ms: f(i), shaky: false }))
const active = (f: (i: number) => number | null) => health(samples(90, 2000, f), WINDOW, WINDOW, 2000)
const h = (median: number, jumps = 0, lost = 0): Health => ({ median, jumps, lost })
const r = (id: string, x: Health | null) => ({ id, health: x })

test('о сервере судим только после полного времени наблюдения', () => {
  expect(health([], WINDOW, WINDOW, 2000)).toBeNull()
  expect(health(samples(40, 2000, () => 60), 80_000, WINDOW, 2000)).toBeNull()
  expect(health(samples(90, 2000, () => null), WINDOW, WINDOW, 2000)).toBeNull()
  expect(health(samples(12, 15_000, () => 60), WINDOW, WINDOW, 15_000)).toEqual(h(60))
  // Три ответа за всё время ни о чём не говорят.
  expect(health(samples(3, 60_000, () => 60), WINDOW, WINDOW, 15_000)).toBeNull()
})

test('один скачок до 478 мс и два всплеска не повод для предложения', () => {
  const one = active((i) => (i === 40 ? 478 : 89))!
  expect(one).toEqual(h(89, 1))
  expect(advise(one, 58, [r('a', h(82))])).toBeNull()
  const bursts = active((i) => ([20, 21, 22, 60, 62].includes(i) ? 300 : 89))!
  expect(bursts.jumps).toBe(3)
  expect(advise(bursts, 58, [r('a', h(82))])).toBeNull()
})

test('повторные скачки, потери и сильное замедление — повод', () => {
  expect(troubleOf(active((i) => (i % 15 === 7 ? 400 : 60))!, 60)).toBe('rough')
  expect(troubleOf(active((i) => (i % 30 === 7 ? null : 60))!, 60)).toBe('rough')
  expect(troubleOf(h(130), 60)).toBe('slow')
  expect(troubleOf(h(89), 58)).toBeNull()
  // Без подробной проверки сравнивать отклик не с чем.
  expect(troubleOf(h(400), null)).toBeNull()
})

test('запасной, который скачет больше половины времени, ровным не считается', () => {
  expect(health(samples(12, 15_000, (i) => (i % 3 ? 400 : 60)), WINDOW, WINDOW, 15_000)).toEqual(h(400, 4))
})

test('предлагаем самого быстрого из ровных и только если он заметно лучше', () => {
  const bad = h(60, 6)
  expect(advise(bad, 60, [r('скачет', h(50, 2)), r('дальше', h(120)), r('ближе', h(90)), r('новый', null)])).toEqual({ id: 'ближе', why: 'rough' })
  expect(advise(bad, 60, [r('очень далёкий', h(300))])).toBeNull()
  expect(advise(h(130), 60, [r('чуть быстрее', h(110))])).toBeNull()
  expect(advise(h(130), 60, [r('быстрее', h(70))])).toEqual({ id: 'быстрее', why: 'slow' })
  expect(advise(bad, 60, [])).toBeNull()
})

test('скачут почти все: дело в сети, предложения нет', () => {
  expect(advise(h(60, 6), 60, [r('a', h(60, 3)), r('b', h(70, 0, 2)), r('c', h(80, 1)), r('d', h(70))])).toBeNull()
})

test('одна вторая попытка у запасного прощается, но из двух похожих берём того, кто не терял', () => {
  expect(advise(h(60, 6), 60, [r('a', h(70, 0, 1))])).toEqual({ id: 'a', why: 'rough' })
  expect(advise(h(60, 6), 60, [r('a', h(70, 0, 1)), r('b', h(90))])).toEqual({ id: 'b', why: 'rough' })
})

test('предложение не мигает, но уходит, когда сервер выровнялся или запасной испортился', () => {
  const now = { id: 'a', why: 'rough' as const }
  expect(advise(h(60, 2), 60, [r('a', h(80)), r('b', h(70))], now)).toEqual(now)
  expect(advise(h(60, 1), 60, [r('a', h(80))], now)).toBeNull()
  expect(advise(h(60, 6), 60, [r('a', null), r('b', h(70))], now)).toEqual(now)
  expect(advise(h(60, 6), 60, [r('a', h(80, 1)), r('b', h(90)), r('c', h(95))], now)).toEqual({ id: 'b', why: 'rough' })
})
