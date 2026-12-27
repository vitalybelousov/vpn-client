import { expect, test } from 'vitest'
import { POPUP_WIDTH, popupBounds } from '../../src/main/popup.ts'

const area = { x: 0, y: 25, width: 1440, height: 800 }

test('окошко стоит под значком по центру', () => {
  const b = popupBounds({ x: 900, y: 0, width: 30, height: 24 }, area, 400)
  expect(b).toEqual({ x: 915 - POPUP_WIDTH / 2, y: 29, width: POPUP_WIDTH, height: 400 })
})
test('у правого края экрана окошко не обрезается', () => {
  const b = popupBounds({ x: 1420, y: 0, width: 30, height: 24 }, area, 400)
  expect(b.x + b.width).toBeLessThanOrEqual(1440)
})
test('на втором экране слева координаты отрицательные', () => {
  const b = popupBounds({ x: -200, y: -300, width: 30, height: 24 }, { x: -1920, y: -275, width: 1920, height: 1055 }, 400)
  expect(b.x).toBe(-345)
  expect(b.y).toBe(-271)
})
test('на низком экране окошко не выше экрана', () => {
  const b = popupBounds({ x: 900, y: 0, width: 30, height: 24 }, { ...area, height: 300 }, 400)
  expect(b.y + b.height).toBeLessThanOrEqual(325)
})
