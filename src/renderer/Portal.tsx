import type { VpnPhase } from '../shared/vpn.ts'

const RINGS = 6
const LAMPS = [205, 237.5, 270, 302.5, 335]
const W = 300
const arch = (x0: number, x1: number, ground: number, spring: number) => {
  const r = (x1 - x0) / 2
  return `M${x0} ${ground}V${spring}A${r} ${r} 0 0 1 ${x1} ${spring}V${ground}`
}
const ring = (k: number) => {
  const s = 0.78 ** k
  const ground = 132 + 62 * s
  return { s, x0: W / 2 - 128 * s, x1: W / 2 + 128 * s, ground, spring: ground - 58 * s }
}

/** Туннель, в который смотрит пользователь. Огни показывают состояние: горят, бегут вглубь или погасли. */
export function Portal({ phase }: { phase: VpnPhase }) {
  const end = ring(RINGS)
  return (
    <svg className={`portal portal-${phase}`} viewBox={`0 0 ${W} 200`} aria-hidden="true">
      <defs>
        <radialGradient id="glow"><stop offset="0" stopColor="currentColor" stopOpacity="0.55" /><stop offset="1" stopColor="currentColor" stopOpacity="0" /></radialGradient>
      </defs>
      <circle className="glow" cx={W / 2} cy={(end.spring + end.ground) / 2} r="92" fill="url(#glow)" />
      {Array.from({ length: RINGS }, (_, k) => {
        const { s, x0, x1, ground, spring } = ring(k)
        const r = (x1 - x0) / 2
        return (
          <g key={k}>
            <path className={`arch arch-${k}`} d={arch(x0, x1, ground, spring)} strokeWidth={9 * s + 1} />
            <g className={`lamps lamps-${k}`}>
              {LAMPS.map((a) => <circle key={a} cx={W / 2 + r * Math.cos((a * Math.PI) / 180)} cy={spring + r * Math.sin((a * Math.PI) / 180)} r={3.4 * s + 0.6} />)}
            </g>
          </g>
        )
      })}
      <path className="exit" d={`${arch(end.x0, end.x1, end.ground, end.spring)}Z`} />
    </svg>
  )
}
