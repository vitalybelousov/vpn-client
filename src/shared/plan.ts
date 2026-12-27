/** Что провайдер сообщил о подписке. Любого поля может не быть. */
export interface PlanView {
  /** Потрачено, байт. */
  used: number | null
  /** Лимит, байт. Ноль: без ограничений. null: провайдер не сказал. */
  total: number | null
  /** Когда закончится подписка. */
  expire: number | null
  /** Когда трафик начислят заново. */
  refill: number | null
}

const GB = 1024 ** 3
const DAY = 86_400_000

export const plural = (n: number, a: string, b: string, c: string) => (n % 100 > 10 && n % 100 < 20 ? c : n % 10 === 1 ? a : n % 10 > 1 && n % 10 < 5 ? b : c)

/** Панели считают гигабайт за 1024 мегабайта. Здесь так же, чтобы цифры совпадали с личным кабинетом. */
export function volume(bytes: number): string {
  const [n, unit] = bytes >= 1024 * GB ? [bytes / 1024 / GB, 'ТБ'] : bytes >= GB ? [bytes / GB, 'ГБ'] : [bytes / 1024 ** 2, 'МБ']
  return `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: unit !== 'МБ' && n < 10 ? 1 : 0 }).format(n)} ${unit}`
}

export function dateText(t: number, now: number): string {
  const sameYear = new Date(t).getFullYear() === new Date(now).getFullYear()
  const near = Math.abs(t - now) < 180 * DAY
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', ...(sameYear || near ? {} : { year: 'numeric' }) }).format(t).replace(/\s*г\.$/, '')
}

/** Сколько раз сменится дата до этого дня: сегодня 0, завтра 1. */
export function daysUntil(t: number, now: number): number {
  const day = (x: number) => new Date(x).setHours(12, 0, 0, 0)
  return Math.round((day(t) - day(now)) / DAY)
}

const inDays = (n: number) => (n <= 0 ? 'сегодня' : n === 1 ? 'завтра' : `через ${n} ${plural(n, 'день', 'дня', 'дней')}`)

export const trafficLeft = (p: PlanView): number | null => (p.total && p.used !== null ? Math.max(0, p.total - p.used) : null)

/** Пора ли предупредить. Те же пороги окрашивают строку в окне. */
export const expiresSoon = (p: PlanView, now: number) => p.expire !== null && p.expire - now <= 7 * DAY
export function trafficLow(p: PlanView): boolean {
  const left = trafficLeft(p)
  return left !== null && left < p.total! * 0.1
}

export interface PlanLine {
  text: string
  warn: boolean
}

export function trafficLine(p: PlanView): PlanLine | null {
  if (p.used === null) return p.total ? { text: `Лимит ${volume(p.total)}`, warn: false } : null
  if (p.total === null) return { text: `Потрачено ${volume(p.used)}`, warn: false }
  if (p.total === 0) return { text: `Без ограничений, потрачено ${volume(p.used)}`, warn: false }
  const left = trafficLeft(p)!
  return { text: left > 0 ? `Осталось ${volume(left)} из ${volume(p.total)}` : `Трафик закончился, лимит ${volume(p.total)}`, warn: trafficLow(p) }
}

export function expireLine(p: PlanView, now: number): PlanLine | null {
  if (p.expire === null) return null
  const date = dateText(p.expire, now)
  if (p.expire <= now) return { text: `подписка закончилась ${date}`, warn: true }
  const n = daysUntil(p.expire, now)
  const rest = n > 366 ? '' : n <= 0 ? ', последний день' : `, ещё ${n} ${plural(n, 'день', 'дня', 'дней')}`
  return { text: `до ${date}${rest}`, warn: expiresSoon(p, now) }
}

export function refillLine(p: PlanView, now: number): string | null {
  return p.refill !== null && p.refill > now ? `Трафик обновится ${dateText(p.refill, now)}` : null
}

/** Какие предупреждения уже показаны. Продлили подписку или начислили трафик, и предупреждение снова возможно. */
export interface Warned {
  expire?: number
  traffic?: boolean
}

export function planWarnings(p: PlanView | null, warned: Warned, now: number): { texts: string[]; warned: Warned } {
  const next: Warned = {}
  const texts: string[] = []
  if (p && p.expire !== null && expiresSoon(p, now)) {
    if (p.expire > now && warned.expire !== p.expire) texts.push(`Подписка закончится ${inDays(daysUntil(p.expire, now))}, ${dateText(p.expire, now)}`)
    next.expire = p.expire
  }
  if (p && trafficLow(p)) {
    const left = trafficLeft(p)!
    if (!warned.traffic) texts.push(left > 0 ? `Осталось меньше 10% трафика: ${volume(left)} из ${volume(p.total!)}` : 'Трафик по подписке закончился')
    next.traffic = true
  }
  return { texts, warned: next }
}
