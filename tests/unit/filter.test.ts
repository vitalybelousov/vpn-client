import { expect, test } from 'vitest'
import { countriesOf, countryList } from '../../src/shared/filter.ts'

const names = (s: string) => countriesOf(s).map((c) => c.name)

test('страна видна по флагу', () => {
  expect(countriesOf('🇫🇮 РосВПН | Финляндия')).toEqual([{ name: 'Финляндия', flag: '🇫🇮' }])
  expect(names('🇬🇧 VPNUS')).toEqual(['Великобритания'])
  expect(names('🇺🇸 быстрый')).toEqual(['США'])
})

test('без флага страна видна по слову', () => {
  expect(names('Быстрый | Германия 2')).toEqual(['Германия'])
  expect(names('Netherlands-01')).toEqual(['Нидерланды'])
  expect(names('Голландия')).toEqual(['Нидерланды'])
  expect(names('США, Нью-Йорк')).toEqual(['США'])
  expect(names('Южная Корея')).toEqual(['Южная Корея'])
})

test('чего в названии нет, то не выдумываем', () => {
  expect(names('Авто')).toEqual([])
  expect(names('Обход 🚀 №3')).toEqual([])
  expect(names('Омания')).toEqual([])
  expect(names('de-fra-1.example')).toEqual([])
})

test('сервер с двумя флагами есть в обеих странах, повтор считается один раз', () => {
  expect(names('🇷🇺→🇩🇪 Мост')).toEqual(['Россия', 'Германия'])
  expect(names('🇩🇪🇩🇪 Двойной')).toEqual(['Германия'])
  expect(names('🇷🇺🇩🇪 Слитно')).toEqual(['Россия', 'Германия'])
})

test('список стран по алфавиту с числом серверов', () => {
  const l = countryList([{ name: '🇨🇭 А' }, { name: '🇫🇮 Б' }, { name: 'Финляндия В' }, { name: 'Авто' }])
  expect(l.map((c) => [c.name, c.count])).toEqual([['Финляндия', 2], ['Швейцария', 1]])
})
