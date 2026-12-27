import { expect, test } from 'vitest'
import { parseSource } from '../../src/main/import/parse.ts'
import { parsePlan } from '../../src/main/import/plan.ts'
import { expireLine, planWarnings, refillLine, trafficLine, volume, type PlanView } from '../../src/shared/plan.ts'

const GB = 1024 ** 3
const now = new Date(2026, 11, 27, 12, 0).getTime()
const at = (days: number) => now + days * 86_400_000
const plan = (p: Partial<PlanView>): PlanView => ({ used: null, total: null, expire: null, refill: null, ...p })
/** В русских числах стоят неразрывные пробелы. */
const text = (s: string | null | undefined) => s?.replace(/[\u00a0\u202f]/g, ' ')

test('ответ провайдера: секунды и миллисекунды, пустые поля, мусор', () => {
  expect(parsePlan({ 'subscription-userinfo': 'upload=1; download=2; total=10; expire=1790951622' })).toMatchObject({ used: 3, total: 10, expire: 1790951622000 })
  expect(parsePlan({ 'subscription-userinfo': 'upload=0;download=5;total=0;expire=0' })).toMatchObject({ used: 5, total: 0, expire: null })
  expect(parsePlan({ 'subscription-userinfo': 'download=5; total=; expire=1790951622000' })).toMatchObject({ used: 5, total: null, expire: 1790951622000 })
  expect(parsePlan({ 'subscription-refill-date': '1790951622' })).toMatchObject({ used: null, refill: 1790951622000 })
  expect(parsePlan({ 'subscription-refill-date': '2027-01-01T00:00:00Z' })!.refill).toBe(Date.UTC(2027, 0, 1))
  expect(parsePlan({ 'subscription-userinfo': 'download=-5; total=NaN; expire=скоро' })).toBeNull()
  expect(parsePlan({})).toBeNull()
})

test('ссылка провайдера открывается только по https', () => {
  for (const bad of ['http://lk.example', 'javascript:alert(1)', 'file:///etc/passwd', 'tg://resolve?domain=x', 'https://u:p@lk.example', 'мусор']) expect(parsePlan({ 'support-url': bad })).toBeNull()
  expect(parsePlan({ 'support-url': 'https://t.me/example' })!.support).toBe('https://t.me/example')
})

test('те же сведения читаются из текста подписки, в том числе в base64', () => {
  const body = '#subscription-userinfo: upload=0; download=7; total=9\n# Support-Url: https://lk.example/help\ntrojan://p@h.example:443#Один'
  for (const t of [body, Buffer.from(body).toString('base64')]) expect(parsePlan(parseSource(t).meta)).toMatchObject({ used: 7, total: 9, support: 'https://lk.example/help' })
})

test('строки для окна', () => {
  expect(text(volume(1.5 * 1024 * GB))).toBe('1,5 ТБ')
  expect(text(volume(300 * 1024 ** 2))).toBe('300 МБ')
  expect(text(trafficLine(plan({ used: 38 * GB, total: 100 * GB }))!.text)).toBe('Осталось 62 ГБ из 100 ГБ')
  expect(text(trafficLine(plan({ used: 38 * GB, total: 0 }))!.text)).toBe('Без ограничений, потрачено 38 ГБ')
  expect(trafficLine(plan({ used: 101 * GB, total: 100 * GB }))).toMatchObject({ text: expect.stringMatching(/закончился/), warn: true })
  expect(expireLine(plan({ expire: at(18) }), now)).toEqual({ text: 'до 14 января, ещё 18 дней', warn: false })
  expect(expireLine(plan({ expire: at(1) }), now)).toEqual({ text: 'до 28 декабря, ещё 1 день', warn: true })
  expect(expireLine(plan({ expire: at(0.1) }), now)!.text).toBe('до 27 декабря, последний день')
  expect(expireLine(plan({ expire: at(-2) }), now)!.text).toBe('подписка закончилась 25 декабря')
  expect(expireLine(plan({ expire: new Date(2099, 0, 1).getTime() }), now)!.text).toBe('до 1 января 2099')
  expect(refillLine(plan({ refill: at(5) }), now)).toBe('Трафик обновится 1 января')
  expect(refillLine(plan({ refill: at(-5) }), now)).toBeNull()
})

test('предупреждение: за неделю и меньше 10%, по одному разу, после продления снова', () => {
  const low = plan({ used: 91 * GB, total: 100 * GB, expire: at(7) })
  const one = planWarnings(low, {}, now)
  expect(one.texts.map(text)).toEqual(['Подписка закончится через 7 дней, 3 января', 'Осталось меньше 10% трафика: 9 ГБ из 100 ГБ'])
  expect(planWarnings(low, one.warned, at(1)).texts).toEqual([])
  expect(planWarnings(plan({ used: 90 * GB, total: 100 * GB, expire: at(8) }), {}, now)).toEqual({ texts: [], warned: {} })
  const renewed = planWarnings(plan({ used: 0, total: 100 * GB, expire: at(37) }), one.warned, at(1))
  expect(renewed).toEqual({ texts: [], warned: {} })
  expect(planWarnings(low, renewed.warned, now).texts).toHaveLength(2)
  expect(planWarnings(null, {}, now).texts).toEqual([])
})
