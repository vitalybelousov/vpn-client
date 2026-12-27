import { expect, test } from 'vitest'
import { groupServers, levelLabel, levelOf, LEVELS } from '../../src/shared/groups.ts'
import type { QualityView, ServerView } from '../../src/shared/vpn.ts'

const q = (tier: QualityView['tier'], median: number | null, p95: number | null = median === null ? null : median + 5, ok = median !== null): QualityView => ({ tier, ok, median, p95: tier === 'scan' ? null : p95, jitter: tier === 'scan' ? null : 1, failurePct: 0, jumps: 0, at: 0 })
const s = (id: string, quality: QualityView | null = null, more: Partial<ServerView> = {}): ServerView => ({ id, name: id, protocol: 'VLESS', place: null, quality, testing: null, stale: false, failed: false, ...more })
const run = (progress: number | null) => ({ testing: { progress } })
const show = (g: ReturnType<typeof groupServers>) => g.map((x) => [x.title, x.items.map((i) => i.id).join('')])

test('включённый и запасные стоят отдельно, и фильтр их не прячет', () => {
  const all = [s('а'), s('б'), s('в'), s('г')]
  expect(show(groupServers(all, [all[0]!, all[3]!], 'в', ['б', 'нет'], null))).toEqual([['Включён и запасные', 'вб'], ['Остальные', 'аг']])
})

test('без VPN сверху лучшие из последней проверки', () => {
  const all = [s('а', q('final', 50)), s('б', q('short', 60)), s('в', q('final', 70))]
  expect(show(groupServers(all, all, null, [], null))).toEqual([['Лучшие по последней проверке', 'ав'], ['Остальные', 'б']])
  expect(show(groupServers([s('а')], [s('а')], null, [], null))).toEqual([['Все серверы', 'а']])
})

test('остальные: сначала ровные, внутри по отклику, подведшие и непроверенные ниже', () => {
  const all = [s('т', q('scan', null)), s('н'), s('о', q('scan', 20)), s('п', q('short', 30), { failed: true }), s('к', q('final', 50, 120)), s('ч', q('final', 73, 98)), s('б', q('short', 85)), s('а', q('final', 77))]
  expect(show(groupServers(all, all, null, [], null).slice(1))).toEqual([['Остальные', 'бпонт']])
  expect(show(groupServers(all, all, 'н', [], null))[1]).toEqual(['Остальные', 'абчкпот'])
})

test('на первом шаге ответившие поднимаются вверх, быстрые впереди', () => {
  const all = [s('о', q('scan', 90), { ...run(null), stale: true }), s('и', null, run(0.3)), s('м', q('scan', null)), s('д', q('scan', 120)), s('б', q('scan', 40)), s('в', q('scan', 30))]
  expect(show(groupServers(all, all, 'в', ['д'], 'screening'))).toEqual([['Сейчас включён', 'в'], ['Отвечают', 'бд'], ['Проверяются', 'и'], ['Ждут очереди', 'о'], ['Не отвечают', 'м']])
})

test('на следующих шагах сверху те, кто прошёл дальше', () => {
  const short = [s('м', q('scan', null)), s('п', q('scan', 200)), s('ж', q('scan', 50), run(null)), s('и', q('scan', 60), run(0.5)), s('г', q('short', 80)), s('с', q('short', 10), { stale: true })]
  expect(show(groupServers(short, short, null, [], 'short'))).toEqual([['Быстрые, проверяю дальше', 'гиж'], ['Не прошли дальше', 'спм']])
  const final = [s('к', q('short', 20)), s('л', q('scan', 90), run(0.5)), s('н', q('final', 40))]
  expect(show(groupServers(final, final, null, [], 'final'))).toEqual([['Лучшие, проверяю минуту', 'нл'], ['Не прошли дальше', 'к']])
})

test('у каждого сервера ровно один вариант стабильности', () => {
  expect([q('final', 50), q('final', 50, 75), q('final', 50, 120), q('final', 50, 300), q('short', 50, 60, false), q('scan', null), q('scan', 50), null].map((x) => levelOf({ quality: x }))).toEqual(['steady', 'almost', 'rough', 'bad', 'bad', 'silent', 'unknown', 'unknown'])
})

test('подпись говорит, что выбрано', () => {
  expect(levelLabel(LEVELS.map((l) => l.id))).toBe('Любая стабильность')
  expect(levelLabel(['almost', 'steady'])).toBe('Ровно и ещё 1')
  expect(levelLabel(['rough'])).toBe('Скачет')
  expect(levelLabel([])).toBe('Ничего не выбрано')
})
