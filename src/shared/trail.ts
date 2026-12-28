/** Последние ответы сервера для маленького графика: доля времени от 0 до 1 и отклик, null — ответ потерян. */
export type Trail = [x: number, ms: number | null][]

/** Больше точек на графике в строке сливаются. */
export const TRAIL_MAX = 25

/**
 * Сжимает ответы до TRAIL_MAX точек. Раскладываем по времени, а не по номеру: запасные проверяются то чаще, то реже.
 * Из соседних берём самый далёкий от обычного, а потерянный важнее любого, чтобы сбой на графике не пропал.
 */
export function trail(list: { at: number; ms: number | null }[], median: number | null): Trail {
  if (!list.length) return []
  const from = list[0]!.at
  const span = list.at(-1)!.at - from || 1
  const far = (ms: number | null) => (ms === null ? Infinity : Math.abs(ms - (median ?? 0)))
  const cells: Trail = []
  let last = -1
  for (const { at, ms } of list) {
    const x = Math.min(1, Math.max(0, (at - from) / span))
    const cell = list.length > TRAIL_MAX ? Math.min(TRAIL_MAX - 1, Math.floor(x * TRAIL_MAX)) : last + 1
    const point: Trail[number] = [Math.round(x * 1000) / 1000, ms === null ? null : Math.round(ms)]
    if (cell !== last) cells.push(point)
    else if (far(ms) > far(cells.at(-1)![1])) cells[cells.length - 1] = point
    last = cell
  }
  return cells
}
