import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { expect, test } from 'vitest'
import { Store, type HistoryRecord } from '../../src/main/store.ts'
import { closed, HISTORY_MS, historyDays, historyText, opened, pruned, todayMs, type HistoryView } from '../../src/shared/history.ts'

const M = 60_000, H = 60 * M
const noon = new Date(2026, 5, 15, 12).getTime()
const rec = (fp: string, at: number, to: number | null = null, why: HistoryRecord['why'] = 'user'): HistoryRecord => ({ fp, name: fp, at, to, why })
const view = (at: number, to: number | null): HistoryView => ({ id: 'n1', name: 'А', at, to, why: 'user' })

test('новый сервер закрывает прежнюю запись и помнит, почему тот закончил', () => {
  const l = opened([rec('а', noon)], rec('б', noon + H, null, 'replaced'), 'died')
  expect(l.map((x) => [x.fp, x.to])).toEqual([['б', null], ['а', noon + H]])
  expect(historyText(l[1]!)).toBe('Перестал отвечать')
})

test('перезапуск приложения не рвёт запись, а новое нажатие начинает новую', () => {
  const before = [rec('а', noon, noon + H)]
  expect(opened(before, rec('а', noon + H + 5000, null, 'again'))).toEqual([rec('а', noon)])
  expect(opened(before, rec('а', noon + H + 5000))).toHaveLength(2)
  expect(opened(before, rec('а', noon + 2 * H, null, 'again'))).toHaveLength(2)
})

test('старше недели не храним, включённый остаётся', () => {
  const now = noon + HISTORY_MS + 2 * H
  expect(pruned([rec('в', noon), rec('б', noon, noon + 3 * H), rec('а', noon, noon + H)], now).map((x) => x.fp)).toEqual(['в', 'б'])
})

test('запись не может закончиться раньше, чем началась', () => {
  expect(closed([rec('а', noon)], 0)[0]!.to).toBe(noon)
})

test('сегодня считается с полуночи', () => {
  const midnight = new Date(2026, 5, 15).getTime()
  expect(todayMs([view(noon - H, null), view(midnight - 2 * H, midnight + H)], noon)).toBe(2 * H)
})

test('между записями видно, когда VPN был выключен', () => {
  const days = historyDays([view(noon - H, noon - 30 * M), view(noon - 20 * H, noon - 3 * H), view(noon - 20 * H - 5000, noon - 20 * H - 1000)], noon)
  expect(days.map((d) => [d.title, d.rows.map((r) => [r.item !== null, r.ms])])).toEqual([
    ['Сегодня', [[false, 30 * M], [true, 30 * M], [false, 2 * H]]],
    ['Вчера', [[true, 17 * H], [true, 4000]]],
  ])
})

test('история хранится зашифрованной и удаляется вместе с подпиской', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'история '))
  const flip = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a))
  const store = new Store(dir, { available: () => true, encrypt: (t) => flip(Buffer.from(t)), decrypt: (b) => flip(b).toString() })
  expect(store.loadHistory()).toEqual({ items: [], seen: 0 })
  store.saveHistory({ items: [rec('Секретный', noon)], seen: noon })
  expect(readFileSync(path.join(dir, 'history.bin')).includes('Секретный')).toBe(false)
  expect(store.loadHistory()).toEqual({ items: [rec('Секретный', noon)], seen: noon })
  store.clear()
  expect(store.loadHistory().items).toEqual([])
  writeFileSync(path.join(dir, 'history.bin'), 'мусор')
  expect(store.loadHistory().items).toEqual([])
})
