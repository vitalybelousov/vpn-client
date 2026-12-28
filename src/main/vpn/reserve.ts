import { steadiness } from '../../shared/groups.ts'
import type { QualityView } from '../../shared/vpn.ts'
import { health, troubleOf, type Sample } from './advice.ts'
import { lostInRow, rate } from './rating.ts'

/** Столько запасной должен молчать, чтобы уступить место: короткий провал случается и у хороших. */
export const SILENT_MS = 25_000
const SILENT_CHECKS = 3

export type Fault = 'silent' | 'rough'

/**
 * Кого из запасных пора заменить. Вызывается, пока включённый отвечает: значит, интернет есть, и молчание — вина сервера.
 * Скачки бывают и от самой сети, поэтому, если неровно работает большинство, за них никого не меняем.
 */
export function faults(active: Sample[], reserves: { id: string; samples: Sample[] }[], now: number, span: number, every: { active: number; reserve: number }): Map<string, Fault> {
  const out = new Map<string, Fault>()
  const rough = (list: Sample[], step: number) => {
    const h = health(list, now, span, step)
    return h && troubleOf(h, null) === 'rough'
  }
  const known = [rough(active, every.active), ...reserves.map((r) => rough(r.samples, every.reserve))]
  const judged = known.filter((x) => x !== null)
  const network = judged.filter(Boolean).length * 2 > judged.length
  reserves.forEach(({ id, samples }, i) => {
    const lost = lostInRow(samples)
    if (lost >= SILENT_CHECKS && now - samples.at(-lost)!.t >= SILENT_MS) return void out.set(id, 'silent')
    const q = known[i + 1] && !network ? rate(samples) : null
    // Та же мера, по которой список пишет «сильно скачет».
    if (q && steadiness(q)?.level === 1) out.set(id, 'rough')
  })
  return out
}

/** Что показывать о замолчавшем сервере, когда его перестали проверять: прежняя хорошая оценка обманывала бы. */
export const silentQuality = (at: number): QualityView => ({ tier: 'final', ok: false, median: null, p95: null, jitter: null, failurePct: 100, jumps: 0, trail: [], at, reason: 'Перестал отвечать' })
