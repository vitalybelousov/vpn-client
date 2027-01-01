export const POPUP_WIDTH = 320
const GAP = 4

interface Box { x: number; y: number; width: number; height: number }

/** Место окошка: по центру под значком, а если панель задач внизу, то над ней. Всегда целиком на том же экране. */
export function popupBounds(icon: Box, area: Box, height: number): Box {
  const h = Math.min(height, area.height - GAP * 2)
  const clamp = (v: number, from: number, to: number) => Math.round(Math.max(from, Math.min(v, to)))
  return {
    x: clamp(icon.x + icon.width / 2 - POPUP_WIDTH / 2, area.x + GAP, area.x + area.width - POPUP_WIDTH - GAP),
    y: clamp(icon.y + icon.height + GAP, area.y + GAP, area.y + area.height - h - GAP),
    width: POPUP_WIDTH,
    height: h,
  }
}
