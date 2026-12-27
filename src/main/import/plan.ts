import type { PlanView } from '../../shared/plan.ts'

/** Сведения о подписке. Ссылки остаются в главном процессе: в них может быть личный ключ. */
export interface Plan extends PlanView {
  site: string | null
  support: string | null
}

/** Одни панели присылают это заголовками ответа, другие строками «#имя: значение» перед списком серверов. */
export const PLAN_KEYS = ['subscription-userinfo', 'subscription-refill-date', 'profile-web-page-url', 'support-url'] as const
export type PlanMeta = Partial<Record<(typeof PLAN_KEYS)[number], string>>

const LINE = new RegExp(`^#\\s*(${PLAN_KEYS.join('|')})\\s*:\\s*(.+)$`, 'i')

export function planLine(line: string): PlanMeta {
  const m = LINE.exec(line)
  return m ? { [m[1]!.toLowerCase()]: m[2]!.trim() } : {}
}

const amount = (v: string | undefined): number | null => {
  const n = v && /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN
  return Number.isSafeInteger(Math.round(n)) ? Math.round(n) : null
}

/** Дата в секундах, изредка в миллисекундах или строкой 2027-01-01. Ноль означает «без срока». */
const date = (v: string | undefined): number | null => {
  if (v && /^\d{4}-\d\d-\d\d/.test(v)) return Date.parse(v) || null
  const n = amount(v)
  if (!n) return null
  const ms = n > 1e11 ? n : n * 1000
  return ms < 8.64e15 ? ms : null
}

/** Ссылку пришлёт провайдер, а откроет браузер, поэтому принимаем только обычный https. */
const link = (v: string | undefined): string | null => {
  if (!v || v.length > 2000) return null
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null
  } catch {
    return null
  }
}

export function parsePlan(meta: PlanMeta): Plan | null {
  const info: Record<string, string> = {}
  for (const part of (meta['subscription-userinfo'] ?? '').split(/[;,]/)) {
    const [k, v] = part.split('=')
    if (k && v !== undefined) info[k.trim().toLowerCase()] = v.trim()
  }
  const up = amount(info.upload), down = amount(info.download)
  const plan: Plan = {
    used: up === null && down === null ? null : (up ?? 0) + (down ?? 0),
    total: amount(info.total),
    expire: date(info.expire),
    refill: date(meta['subscription-refill-date']?.trim()),
    site: link(meta['profile-web-page-url']?.trim()),
    support: link(meta['support-url']?.trim()),
  }
  return Object.values(plan).some((v) => v !== null) ? plan : null
}
