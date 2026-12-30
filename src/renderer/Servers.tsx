import { useEffect, useMemo, useRef, useState } from 'react'
import { countriesOf, countryList } from '../shared/filter.ts'
import { groupServers, levelLabel, levelOf, LEVELS, steadiness, type Group, type Level, type Stage } from '../shared/groups.ts'
import { expireLine, plural, refillLine, trafficLeft, trafficLine } from '../shared/plan.ts'
import type { AppState, QualityView, ServerView, UpdateView } from '../shared/vpn.ts'
import { QualitySpark, SampleSpark } from './Spark.tsx'
import { Gear, Info, More, Repeat, Search } from './icons.tsx'

export const STAGE = { preparing: 'Готовлю проверку', screening: 'Ищу живые серверы', short: 'Сравниваю быстрые', final: 'Лучшие проверяются минуту', paused: 'Жду сеть' } as const

const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })

export function ago(t: number): string {
  const m = Math.round((Date.now() - t) / 60_000)
  if (m < 1) return 'только что'
  if (m < 60) return `${m} мин назад`
  if (m < 48 * 60) return `${Math.round(m / 60)} ч назад`
  return `${Math.round(m / 1440)} ${plural(Math.round(m / 1440), 'день', 'дня', 'дней')} назад`
}
const LINK = { site: 'Сайт провайдера', support: 'Поддержка провайдера' } as const
const ALL_LEVELS = LEVELS.map((l) => l.id)
const eta = (ms: number) => (ms < 55_000 ? `ещё около ${Math.max(5, Math.round(ms / 5000) * 5)} с` : `ещё около ${Math.round(ms / 60_000)} мин`)

const hint = (q: QualityView, failed: boolean) =>
  [
    failed ? 'Недавно подвёл во время работы, поэтому сутки стоит ниже' : null,
    q.reason ?? null,
    q.median !== null ? `Обычный отклик ${nf.format(q.median)} мс` : null,
    q.p95 !== null ? `в 95% случаев не дольше ${nf.format(q.p95)} мс` : null,
    q.failurePct ? `без ответа ${nf.format(q.failurePct)}%` : null,
    `проверен ${ago(q.at)}`,
  ].filter(Boolean).join(', ')

interface Props {
  state: AppState
  onPick(id: string): void
  onSearch(): void
  onSearchAndConnect(): void
  onStopSearch(): void
  onRefresh(): void
  onProvider(): void
  onSettings(): void
  onUpdate(): void
  onDismissUpdate(): void
}

export function Servers({ state, onPick, onSearch, onSearchAndConnect, onStopSearch, onRefresh, onProvider, onSettings, onUpdate, onDismissUpdate }: Props) {
  const [query, setQuery] = useState('')
  const [picked, setCountry] = useState('')
  const [levels, setLevels] = useState<Level[]>(ALL_LEVELS)
  const src = state.source!
  const busy = ['starting', 'switching', 'stopping'].includes(state.connection.phase)
  const activeId = state.connection.phase === 'off' ? null : (state.connection.server?.id ?? null)
  const countries = useMemo(() => countryList(state.servers), [state.servers])
  // Страна могла пропасть вместе с обновлением подписки.
  const country = countries.some((c) => c.name === picked) ? picked : ''
  const s = state.search
  // Пока идёт проверка, ровность меняется на глазах, и по ней не отбираем.
  const byLevel = levels.length < ALL_LEVELS.length && !s
  // Фильтры меняют только показ: подбор и запасные серверы о них не знают.
  const list = useMemo(() => {
    const q = query.trim().toLocaleLowerCase('ru')
    return state.servers.filter((s) => (!q || s.name.toLocaleLowerCase('ru').includes(q)) && (!country || countriesOf(s.name).some((c) => c.name === country)) && (!byLevel || levels.includes(levelOf(s))))
  }, [state.servers, query, country, levels, byLevel])
  const filtered = country !== '' || byLevel || query.trim() !== ''
  const n = state.servers.length
  const [hover, setHover] = useState(false)
  const groups = useGroups(state, list, activeId, hover, [query, country, levels].join('|'))
  const top = groups.find((g) => g.id === 'top')
  return (
    <section className="servers" aria-label="Серверы">
      <header>
        <div className="source">
          <div className="title">
            <h2 title={src.name}>{src.name}</h2>
            {src.link && <button className="icon" onClick={onProvider} aria-label={`${LINK[src.link]}, откроется в браузере`} title={`${LINK[src.link]}. Откроется в браузере`}><Info /></button>}
          </div>
          <p>{n} {plural(n, 'сервер', 'сервера', 'серверов')}{src.busy ? ', обновляю…' : `, обновлено ${ago(src.updatedAt)}`}</p>
        </div>
        {src.canRefresh && <button className="icon" disabled={src.busy || s !== null} onClick={onRefresh} aria-label="Обновить подписку" title="Обновить подписку"><Repeat /></button>}
        <button className="icon" onClick={onSettings} aria-label="Настройки" title="Настройки"><Gear /></button>
      </header>

      <Plan src={src} />
      {state.update && <Update u={state.update} vpnOn={state.connection.phase !== 'off'} mode={state.prefs.mode} onInstall={onUpdate} onDismiss={onDismissUpdate} />}
      {src.error && <p className="note bad">Подписка не обновилась: {src.error}. Работаю со старым списком.</p>}
      {!src.saved && <p className="note bad">{state.os === 'win' ? 'Windows' : 'macOS'} не дала сохранить подписку. После закрытия приложения её придётся добавить снова.</p>}

      <div className="bar">
        <label className="find"><Search /><input type="search" placeholder="Найти" aria-label="Найти сервер" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        {countries.length > 0 && (
          <select className={country ? 'chosen' : ''} aria-label="Страна" value={country} onChange={(e) => setCountry(e.target.value)}>
            <option value="">Все страны</option>
            {countries.map((c) => <option key={c.name} value={c.name}>{c.flag} {c.name} ({c.count})</option>)}
          </select>
        )}
        <Steady servers={state.servers} levels={levels} disabled={s !== null} onChange={setLevels} />
        {s ? <button onClick={onStopSearch}>Остановить</button> : <Find off={activeId === null} ask={state.prefs.mode !== 'tun' ? '' : state.os === 'win' ? '. Windows спросит разрешение' : '. macOS спросит пароль'} onSearch={onSearch} onSearchAndConnect={onSearchAndConnect} />}
      </div>
      {s ? (
        <div className="progress" role="status">
          <span>{STAGE[s.stage]}{s.stage === 'screening' || s.stage === 'short' ? `: ${s.done} из ${s.total}` : ''}</span><progress max={1} value={s.stage === 'preparing' ? undefined : s.progress} /><span className="dim">{s.etaMs !== null ? eta(s.etaMs) : ''}</span>
        </div>
      ) : state.searchNote && (
        <div className={`note ${state.searchNote.bad ? 'bad' : 'good'}`}>
          <span>{state.searchNote.text}</span>
          {state.searchNote.bestId && state.searchNote.bestId !== activeId && <button disabled={busy} onClick={() => onPick(state.searchNote!.bestId!)}>{activeId ? 'Переключить' : 'Подключить'}</button>}
        </div>
      )}

      <div className="groups" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
        {groups.map((g) => (
          <section key={g.id} className={`group-${g.id}`} aria-label={g.title}>
            <h3>{g.title}{g.id !== 'top' && <span>{g.items.length}{filtered && !s ? ` из ${n - (top?.items.length ?? 0)}` : ''}</span>}</h3>
            <ul>{g.items.map((x) => <Row key={x.id} s={x} active={x.id === activeId} reserve={state.connection.reserves.find((r) => r.id === x.id) ?? null} disabled={busy} connected={activeId !== null} onPick={onPick} />)}</ul>
          </section>
        ))}
        {filtered && !groups.some((g) => g.id !== 'top') && (
          <div className="empty">
            <p>{byLevel && !state.servers.some((x) => x.quality) ? 'Серверы ещё не проверены. Нажмите «Найти лучший»' : top ? 'Среди остальных таких серверов нет' : 'Таких серверов сейчас нет'}</p>
            <button onClick={() => { setQuery(''); setCountry(''); setLevels(ALL_LEVELS) }}>Показать все</button>
          </div>
        )}
      </div>
    </section>
  )
}

/**
 * Во время проверки список пересобирается, но не чаще раза в полторы секунды и только пока курсор в стороне:
 * щелчок по строке подключает, и она не должна убегать из-под него. Показатели в строках при этом обновляются.
 */
function useGroups(state: AppState, shown: ServerView[], activeId: string | null, hover: boolean, filter: string): Group[] {
  const last = useRef<{ key: string; stage: Stage | null; at: number; groups: Group[] } | null>(null)
  const now = state.search?.stage ?? null
  // На паузе и перед началом показываем то же, что и до них.
  const stage = now === 'paused' || now === 'preparing' ? (last.current?.stage ?? null) : now
  const key = `${activeId}|${filter}|${state.servers.length}`
  const old = last.current
  if (stage && old?.key === key && (hover || (old.stage === stage && Date.now() - old.at < 1500))) {
    const fresh = new Map(state.servers.map((x) => [x.id, x]))
    return old.groups.map((g) => ({ ...g, items: g.items.flatMap((x) => fresh.get(x.id) ?? []) }))
  }
  const groups = groupServers(state.servers, shown, activeId, state.connection.reserves.map((r) => r.id), stage)
  last.current = { key, stage, at: Date.now(), groups }
  return groups
}

/** Меню под кнопкой. Закрывается щелчком мимо и по Esc, фокус возвращается на кнопку, которая его открыла. */
function useMenu() {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const away = (e: Event) => !ref.current!.contains(e.target as Node) && setOpen(false)
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      ref.current!.querySelector<HTMLElement>('[aria-expanded]')!.focus()
    }
    document.addEventListener('pointerdown', away)
    document.addEventListener('focusin', away)
    document.addEventListener('keydown', esc)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('focusin', away)
      document.removeEventListener('keydown', esc)
    }
  }, [open])
  return { open, setOpen, ref }
}

function Find({ off, ask, onSearch, onSearchAndConnect }: { off: boolean; ask: string; onSearch(): void; onSearchAndConnect(): void }) {
  const { open, setOpen, ref } = useMenu()
  return (
    <div className="best" ref={ref}>
      <button className="primary" onClick={onSearch} title="Проверит все серверы и сравнит пять лучших не меньше минуты. Подключение при этом не прервётся">Найти лучший</button>
      <button className="primary more" aria-label="Ещё" aria-expanded={open} onClick={() => setOpen(!open)}><More /></button>
      {open && (
        <div className="menu">
          <button onClick={onSearchAndConnect}><b>Найти лучший и подключиться</b><small>{off ? `VPN включится сам, когда проверка закончится${ask}` : 'Когда проверка закончится, сервер сменится сам. Связь прервётся на пару секунд'}</small></button>
        </div>
      )}
    </div>
  )
}

/** Выбор по ровности: можно отметить несколько вариантов. */
function Steady({ servers, levels, disabled, onChange }: { servers: ServerView[]; levels: Level[]; disabled: boolean; onChange(l: Level[]): void }) {
  const { open, setOpen, ref } = useMenu()
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled, setOpen])
  const all = levels.length === LEVELS.length
  return (
    <div className="steadies" ref={ref}>
      <button className={all ? '' : 'chosen'} disabled={disabled} aria-expanded={open} title={disabled ? 'Можно выбрать, когда проверка закончится' : 'Какие серверы показывать'} onClick={() => setOpen(!open)}>{levelLabel(levels)}</button>
      {open && (
        <div className="menu" role="group" aria-label="Стабильность">
          {LEVELS.map((l) => (
            <div key={l.id} className="opt">
              <label>
                <input type="checkbox" checked={levels.includes(l.id)} onChange={() => onChange(levels.includes(l.id) ? levels.filter((x) => x !== l.id) : [...levels, l.id])} />
                <SampleSpark level={l.id} />{l.name}
              </label>
              <button className="inline" aria-label={`Только «${l.name}»`} onClick={() => onChange([l.id])}>только</button>
              <span className="dim">{servers.filter((x) => levelOf(x) === l.id).length}</span>
            </div>
          ))}
          <button className="all" disabled={all} onClick={() => onChange(ALL_LEVELS)}>Выбрать все</button>
        </div>
      )}
    </div>
  )
}

/** Остаток и срок от провайдера. Чего он не прислал, того и не показываем. */
function Plan({ src }: { src: NonNullable<AppState['source']> }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [])
  const p = src.plan
  const lines = p ? [trafficLine(p), expireLine(p, now)].filter((x) => x !== null) : []
  const refill = p && refillLine(p, now)
  if (!lines.length && !refill) return null
  const left = p && trafficLeft(p)
  return (
    <div className="plan">
      {lines.length > 0 && <p>{lines.map((x, i) => <span key={x.text} className={x.warn ? 'warn' : ''}>{i ? x.text : x.text[0]!.toUpperCase() + x.text.slice(1)}</span>)}</p>}
      {left !== null && <progress className={trafficLine(p!)!.warn ? 'warn' : ''} max={1} value={1 - left / p!.total!} aria-label="Потрачено трафика" />}
      {refill && <p className="dim">{refill}</p>}
    </div>
  )
}

function Row({ s, active, reserve, disabled, connected, onPick }: { s: ServerView; active: boolean; reserve: AppState['connection']['reserves'][number] | null; disabled: boolean; connected: boolean; onPick(id: string): void }) {
  const q = s.quality
  const steady = q?.ok ? steadiness(q) : null
  // Запасные проверяются постоянно, поэтому о замолчавшем известно раньше новой проверки.
  const silent = reserve?.checked === true && reserve.ms === null && !s.testing
  const ms = silent ? null : q?.ok ? q.median : (reserve?.ms ?? null)
  return (
    <li>
      <button className={`row ${active ? 'active' : ''} ${q && !q.ok ? 'dead' : ''} ${s.stale ? 'stale' : ''}`} disabled={disabled || active} aria-current={active || undefined} onClick={() => onPick(s.id)} title={[reserve?.ms != null ? `Сейчас ${nf.format(reserve.ms)} мс` : null, q ? hint(q, s.failed) : 'Ещё не проверен'].filter(Boolean).join('. ')}>
        <span className="name">{s.name}</span>
        <span className="tag">{active ? 'Включён' : reserve ? 'Запасной' : s.failed ? 'Был сбой' : ''}</span>
        <span className="act">{connected ? 'Переключить' : 'Подключить'}</span>
        <span className="trend">{!s.testing && <QualitySpark q={q} level={silent ? 'silent' : levelOf(s)} />}</span>
        <span className="steady">
          {s.testing && s.testing.progress !== null ? <progress max={1} value={s.testing.progress} aria-label="Проверка" />
            : s.testing && (!q || s.stale) ? 'в очереди'
            : silent ? 'молчит'
            : steady ? steady.text
            : active || reserve ? 'проверяется'
            : q && !q.ok ? (q.median === null ? 'не отвечает' : 'нестабилен')
            : q ? 'отвечает' : 'не проверен'}
        </span>
        <span className="ms">{ms !== null && <>{nf.format(ms)}<small> мс</small></>}</span>
      </button>
    </li>
  )
}

export function Update({ u, vpnOn, mode, onInstall, onDismiss }: { u: UpdateView; vpnOn: boolean; mode: AppState['prefs']['mode']; onInstall(): void; onDismiss(): void }) {
  if (!u.version) return <div className="note bad"><span>{u.error}</span><button onClick={onDismiss}>Понятно</button></div>
  return (
    <div className="update" role="status">
      <div>
        <b>Готова версия {u.version}</b>
        {u.notes.length > 0 && <ul>{u.notes.map((n) => <li key={n}>{n}</li>)}</ul>}
        {vpnOn && <p className="fine">VPN прервётся на несколько секунд и включится снова{mode === 'tun' ? ', macOS попросит пароль' : ''}.</p>}
        {u.error && <p className="wrong" role="alert">{u.error}</p>}
      </div>
      <button className="primary" disabled={u.installing} onClick={onInstall}>{u.installing ? 'Обновляю…' : 'Обновить'}</button>
    </div>
  )
}
