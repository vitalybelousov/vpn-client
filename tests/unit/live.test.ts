import { expect, test } from 'vitest'
import { bytes, jitterWord, pingStats } from '../../src/shared/live.ts'
import type { Ping } from '../../src/shared/vpn.ts'
import { vpnTraffic } from '../../src/main/vpn/traffic.ts'

const pings = (list: (number | null | 'смена')[], step = 2000): Ping[] =>
  list.map((v, i) => (v === 'смена' ? { t: i * step, ms: null, shaky: false, switched: true } : { t: i * step, ms: v, shaky: false }))

test('пинг: средний, максимальный и скачки', () => {
  expect(pingStats([])).toBeNull()
  expect(pingStats(pings([null, null]))).toBeNull()
  expect(pingStats(pings([50, 60]))).toEqual({ mean: 55, max: 60, jitter: null })
  expect(pingStats(pings([50, 60, 50, 60, 50, 60]))).toEqual({ mean: 55, max: 60, jitter: 10 })
})

test('скачки не считаются через пропавший ответ, новое соединение и долгий перерыв', () => {
  expect(pingStats(pings([50, 50, 50, 50, null, 500, 500, 500, 500]))!.jitter).toBe(0)
  const shaky = pings([50, 50, 50, 50, 50, 50, 500])
  shaky[6]!.shaky = true
  expect(pingStats(shaky)).toMatchObject({ jitter: 0, max: 500 })
  expect(pingStats(pings([50, 60, 70, 80, 90, 100, 110], 20_000))!.jitter).toBeNull()
})

test('после смены сервера и за пределами трёх минут старые ответы не учитываются', () => {
  expect(pingStats(pings([900, 900, 'смена']))).toBeNull()
  expect(pingStats(pings([900, 900, 'смена', 40, 42]))).toMatchObject({ mean: 41, max: 42 })
  expect(pingStats([{ t: 0, ms: 900, shaky: false }, { t: 200_000, ms: 40, shaky: false }])).toMatchObject({ mean: 40, max: 40 })
})

test('слова о ровности', () => {
  expect([0, 10, 11, 30, 31, 60, 61].map(jitterWord)).toEqual(['ровно', 'ровно', 'почти ровно', 'почти ровно', 'скачет', 'скачет', 'сильно скачет'])
})

test('объём трафика пишется коротко и без «1 024 МБ»', () => {
  const plain = (n: number) => bytes(n).replace(/\s/g, ' ')
  expect([0, 512, 1023, 5000, 1.5 * 2 ** 20, 250.4 * 2 ** 20, 1023 * 2 ** 20, 1.26 * 2 ** 30, 3 * 2 ** 50].map(plain)).toEqual(['0 Б', '512 Б', '1 КБ', '5 КБ', '1,5 МБ', '250 МБ', '1 ГБ', '1,3 ГБ', '3 072 ТБ'])
})

test('трафик: прямые сайты вычитаются, проверки интернета самим приложением на счёт не влияют', () => {
  const c = (downlink: number, uplink: number) => ({ downlink, uplink })
  expect(vpnTraffic({ inbound: { main: c(1000, 100) }, outbound: {} }, 4)).toEqual({ down: 1000, up: 100 })
  expect(vpnTraffic({ inbound: { main: c(1000, 100), 'in-4': c(50, 5) }, outbound: { 'out-1': c(9000, 900), 'out-4': c(350, 35) } }, 4)).toEqual({ down: 700, up: 70 })
  expect(vpnTraffic({ inbound: { main: c(10, 1), 'in-4': c(50, 5) }, outbound: { 'out-4': c(40, 4) } }, 4)).toEqual({ down: 10, up: 1 })
  expect(vpnTraffic({ inbound: { main: c(10, 1) }, outbound: { 'out-4': c(40, 4) } }, 4)).toEqual({ down: 0, up: 0 })
})
