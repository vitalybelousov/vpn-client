import { geoDistance, geoOrthographic, geoPath } from 'd3-geo'
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { feature } from 'topojson-client'
import type { GeometryCollection, Topology } from 'topojson-specification'
import atlas from 'world-atlas/countries-110m.json'
import { countryByCode } from '../shared/filter.ts'
import { homeOf, placeOf, type Place } from '../shared/places.ts'
import type { VpnPhase } from '../shared/vpn.ts'

const world = atlas as unknown as Topology<{ countries: GeometryCollection }>
const LANDS = feature(world, world.objects.countries).features

/** Размер рисунка, радиус планеты и её середина: она ниже края, видна только верхняя часть. */
const [W, H, R, CY] = [340, 232, 257, 305]
const TURN_MS = 1600
const ease = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2)
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches

const zone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone
/** Откуда сайты видят человека без VPN. Страну знаем только по часовому поясу, поэтому без него её не называем. */
export function homeLine(): string {
  const at = homeOf(zone())
  if (!at) return 'Сайты видят ваш настоящий адрес'
  const { flag, name } = countryByCode(at.code)
  return `Сайты видят вас из: ${flag}\u00a0${name}`
}

/** Часть планеты. С VPN поворачивается к стране сервера, без него показывает, где вы. */
export const Planet = (props: { phase: VpnPhase; country: string | null }) => <Globe {...props} zone={zone()} />

/** Окно обновляется каждые две секунды, а карта рисуется заново, только если есть что менять. */
const Globe = memo(function Globe({ phase, country, zone }: { phase: VpnPhase; country: string | null; zone: string }) {
  const off = phase === 'off'
  const last = useRef<Place | null>(null)
  // Пока сервер не выбран или его страна неизвестна, остаёмся там, где были.
  const at = off ? homeOf(zone) : (placeOf(country) ?? last.current)
  useEffect(() => void (last.current = at))

  const turn = useRef({ from: [40, 45], to: [40, 45], start: -Infinity })
  const [, redraw] = useState(0)
  const pose = () => {
    const { from, to, start } = turn.current
    const k = ease(Math.min(1, (performance.now() - start) / TURN_MS))
    return { lon: from[0]! + (to[0]! - from[0]!) * k, lat: from[1]! + (to[1]! - from[1]!) * k, still: k === 1 }
  }
  const first = useRef(true)
  const [lon, lat] = [at?.lon ?? null, at?.lat ?? null]
  useLayoutEffect(() => {
    if (lon === null || lat === null) return
    const p = pose()
    // В ближнюю сторону, даже если путь идёт через край карты.
    turn.current = { from: [p.lon, p.lat], to: [p.lon + ((((lon - p.lon) % 360) + 540) % 360) - 180, lat], start: first.current || calm() ? -Infinity : performance.now() }
    first.current = false
    let id = 0
    const step = () => {
      redraw((n) => n + 1)
      if (!pose().still) id = requestAnimationFrame(step)
    }
    step()
    return () => cancelAnimationFrame(id)
  }, [lon, lat])

  // В низком окне рисунок обрезан снизу. Наклоняем планету сильнее, чтобы точка осталась на виду.
  const svg = useRef<SVGSVGElement>(null)
  const [seen, setSeen] = useState(H)
  useLayoutEffect(() => {
    const watch = new ResizeObserver(([e]) => e!.contentRect.width && setSeen(Math.round((e!.contentRect.height / e!.contentRect.width) * W)))
    watch.observe(svg.current!)
    return () => watch.disconnect()
  }, [])
  const tilt = (Math.asin(Math.min(0.975, (CY - Math.min(143, seen * 0.62)) / R)) * 180) / Math.PI

  const p = pose()
  const center: [number, number] = [p.lon, p.lat - tilt]
  const projection = geoOrthographic().scale(R).translate([W / 2, CY]).clipAngle(90).rotate([-center[0], -center[1]])
  const path = geoPath(projection).digits(1)
  const spot = at && geoDistance([at.lon, at.lat], center) < 1.5 ? projection([at.lon, at.lat]) : null
  return (
    <svg ref={svg} className={`planet planet-${phase}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMin slice" aria-hidden="true">
      <circle className="sea" cx={W / 2} cy={CY} r={R} />
      {LANDS.map((f, i) => {
        const d = path(f)
        return d && <path key={i} className={at?.id && f.id === at.id ? 'land here' : 'land'} d={d} />
      })}
      {spot && (
        <g className="spot" transform={`translate(${spot[0]} ${spot[1]})`}>
          {p.still && phase !== 'stopping' && <circle className="halo" r="13" />}
          <circle r="6.5" />
          <circle className="core" r="3.5" />
        </g>
      )}
    </svg>
  )
})
