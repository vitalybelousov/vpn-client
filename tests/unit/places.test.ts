import { expect, test } from 'vitest'
import { homeOf, placeOf, serverCountry } from '../../src/shared/places.ts'

test('место узнаём по часовому поясу, и по старому названию тоже', () => {
  expect(homeOf('Europe/Istanbul')).toEqual({ code: 'TR', id: '792', lon: 29, lat: 41 })
  expect(homeOf('Asia/Calcutta')).toEqual(homeOf('Asia/Kolkata'))
  expect(homeOf('Europe/Kiev')?.code).toBe('UA')
})

test('страну, которой не знаем, не называем', () => {
  for (const zone of ['UTC', 'Etc/GMT+3', 'Europe/Simferopol', '', 'constructor']) expect(homeOf(zone)).toBeNull()
  for (const code of ['ZZ', '', 'toString', null]) expect(placeOf(code)).toBeNull()
})

test('у каждого пояса macOS есть место на карте', () => {
  const lost = Intl.supportedValuesOf('timeZone').filter((z) => z.includes('/') && !z.startsWith('Etc/') && !homeOf(z))
  expect(lost).toEqual(['Europe/Simferopol'])
})

test('страна сервера: по названию, а если оно не говорит точно, то по выходу', () => {
  expect(serverCountry('🇫🇮 Быстрый', 'DE')).toBe('FI')
  expect(serverCountry('Германия 2', null)).toBe('DE')
  expect(serverCountry('🇷🇺→🇩🇪 Мост', null)).toBeNull()
  expect(serverCountry('🇷🇺→🇩🇪 Мост', 'DE')).toBe('DE')
  expect(serverCountry('Авто', 'NL')).toBe('NL')
})
