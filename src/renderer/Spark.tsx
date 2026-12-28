import type { Level } from '../shared/groups.ts'
import type { Trail } from '../shared/trail.ts'
import type { QualityView } from '../shared/vpn.ts'

const [W, H] = [50, 18]
/** На какой высоте проходит обычный отклик. Скачки идут от него вверх. */
const BASE = 12
/** Скачок такой величины достаёт до верха. Масштаб у всех серверов один: иначе ровный выглядел бы таким же рваным, как плохой. */
const SPAN = 90

/** Маленький график последних ответов. Слово рядом говорит то же самое, поэтому для чтения вслух он скрыт. */
export function Spark({ trail = [], median, level, few = false }: { trail?: Trail; median: number | null; level: Level; /** Проб было всего три: линия обещала бы больше, чем известно. */ few?: boolean }) {
  const mid = median ?? 0
  const y = (ms: number) => Math.min(H - 1.5, Math.max(1.5, BASE - ((ms - mid) / SPAN) * (BASE - 1.5))).toFixed(1)
  const x = (at: number) => (1.5 + at * (W - 3)).toFixed(1)
  const box = { width: W, height: H, viewBox: `0 0 ${W} ${H}`, 'aria-hidden': true } as const
  if (level === 'silent') return <svg className="spark none" {...box}><path d={`M1.5 ${BASE}H${W - 1.5}`} /></svg>
  if (few) return <svg className="spark few" {...box}>{trail.map(([, ms], i) => ms !== null && <circle key={i} cx={W / 2 + (i - (trail.length - 1) / 2) * 9} cy={y(ms)} r="1.5" />)}</svg>
  if (!trail.length) return <svg className="spark" {...box} />
  // Точка-отрезок нулевой длины видна и тогда, когда соседние ответы потеряны.
  const line = trail.map(([at, ms], i) => (ms === null ? '' : i && trail[i - 1]![1] !== null ? `L${x(at)} ${y(ms)}` : `M${x(at)} ${y(ms)}h0`)).join('')
  return (
    <svg className={`spark line is-${level}`} {...box}>
      <path d={line} />
      {trail.map(([at, ms]) => ms === null && <circle key={at} className="lost" cx={x(at)} cy={BASE} r="1.4" />)}
    </svg>
  )
}

export const QualitySpark = ({ q, level }: { q: QualityView | null; level: Level }) => <Spark trail={q?.trail} median={q?.median ?? null} level={level} few={q?.tier === 'scan'} />

const sample = (...ms: number[]): Trail => ms.map((v, i) => [i / (ms.length - 1), v])
/** Образцы для списка «Стабильность»: отклонения от обычного отклика. */
const SAMPLES: Record<Level, Trail> = {
  steady: sample(0, 2, 0, 1, 3, 0, 1, 0, 2, 1, 0, 2),
  almost: sample(0, 4, 0, 18, 2, 0, 6, 0, 22, 3, 0, 4),
  rough: sample(0, 10, 48, 4, 0, 42, 16, 0, 56, 8, 38, 2),
  bad: sample(0, 98, 4, 110, 40, 0, 108, 2, 70, 110, 4, 106),
  silent: [],
  unknown: [],
}
export const SampleSpark = ({ level }: { level: Level }) => <Spark trail={SAMPLES[level]} median={0} level={level} />
