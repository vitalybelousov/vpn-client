import { countriesOf, type Country } from './filter.ts'
// Точки и пояса взяты из базы часовых поясов IANA (zone.tab и её старые названия), середины стран посчитаны по той же карте, что в окне.
// Пояса, по которому страну однозначно не назвать, здесь нет: тогда окно её и не называет.
import data from './places.json' with { type: 'json' }

/** Точка на карте. id — номер страны на ней, у самых маленьких пустой: контура у них нет. */
export interface Place {
  code: string
  id: string
  lon: number
  lat: number
}

const countries = data.countries as unknown as Record<string, [string, number, number]>
const zones = data.zones as unknown as Record<string, [string, number, number]>
const has = (o: object, key: string) => Object.hasOwn(o, key)

export function placeOf(code: string | null): Place | null {
  if (!code || !has(countries, code)) return null
  const [id, lon, lat] = countries[code]!
  return { code, id, lon, lat }
}

/** Где стоит компьютер: по его часовому поясу, без запросов в сеть. */
export function homeOf(zone: string): Place | null {
  if (!has(zones, zone)) return null
  const [code, lon, lat] = zones[zone]!
  return { code, id: placeOf(code)?.id ?? '', lon, lat }
}

const codeOf = (c: Country) => [...c.flag].map((x) => String.fromCharCode(x.codePointAt(0)! - 0x1f1e6 + 65)).join('')

/** Страна сервера. Если в названии их несколько или ни одной, ждём, откуда его видят сайты. */
export function serverCountry(name: string, exit: string | null): string | null {
  const list = countriesOf(name)
  return list.length === 1 ? codeOf(list[0]!) : exit
}
