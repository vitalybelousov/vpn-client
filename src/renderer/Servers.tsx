import { useEffect, useMemo, useState } from 'react'
import { countriesOf, countryList } from '../shared/filter.ts'
import { expireLine, plural, refillLine, trafficLeft, trafficLine } from '../shared/plan.ts'
import type { AppState, QualityView, ServerView, UpdateView } from '../shared/vpn.ts'
import { Gear, Repeat, Search } from './icons.tsx'

export const STAGE = { preparing: 'Готовлю проверку', screening: 'Ищу живые серверы', short: 'Сравниваю быстрые', final: 'Лучшие проверяются минуту', paused: 'Жду сеть' } as const

const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })

export function ago(t: number): string {
  const m = Math.round((Date.now() - t) / 60_000)
  if (m < 1) return 'только что'
  if (m < 60) return `${m} мин назад`
  if (m < 48 * 60) return `${Math.round(m / 60)} ч назад`
  return `${Math.round(m / 1440)} ${plural(Math.round(m / 1440), 'день', 'дня', 'дней')} назад`
}
const eta = (ms: number) => (ms < 55_000 ? `ещё около ${Math.max(5, Math.round(ms / 5000) * 5)} с` : `ещё около ${Math.round(ms / 60_000)} мин`)

/** Ровность от 1 до 4: насколько плохие ответы отстоят от обычного. */
export function steadiness(q: QualityView): { level: number; text: string } | null {
  if (q.p95 === null || q.median === null) return null
  const spread = q.p95 - q.median + (q.jitter ?? 0) + q.failurePct * 10
  return spread <= 12 ? { level: 4, text: 'ровно' } : spread <= 35 ? { level: 3, text: 'почти ровно' } : spread <= 90 ? { level: 2, text: 'скачет' } : { level: 1, text: 'сильно скачет' }
}

/** Ровно то, что в списке подписано словом «ровно». */
const isSteady = (s: ServerView) => !!s.quality?.ok && steadiness(s.quality)?.level === 4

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
  onStopSearch(): void
  onRefresh(): void
  onProvider(): void
  onSettings(): void
  onUpdate(): void
  onDismissUpdate(): void
}

export function Servers({ state, onPick, onSearch, onStopSearch, onRefresh, onProvider, onSettings, onUpdate, onDismissUpdate }: Props) {
  const [query, setQuery] = useState('')
  const [picked, setCountry] = useState('')
  const [steadyOnly, setSteadyOnly] = useState(false)
  const src = state.source!
  const busy = ['starting', 'switching', 'stopping'].includes(state.connection.phase)
  const activeId = state.connection.phase === 'off' ? null : (state.connection.server?.id ?? null)
  const reserves = new Set(state.connection.reserves.map((r) => r.id))
  const countries = useMemo(() => countryList(state.servers), [state.servers])
  // Страна могла пропасть вместе с обновлением подписки.
  const country = countries.some((c) => c.name === picked) ? picked : ''
  // Фильтры меняют только показ: подбор и запасные серверы о них не знают.
  const list = useMemo(() => {
    const q = query.trim().toLocaleLowerCase('ru')
    return state.servers.filter((s) => (!q || s.name.toLocaleLowerCase('ru').includes(q)) && (!country || countriesOf(s.name).some((c) => c.name === country)) && (!steadyOnly || isSteady(s)))
  }, [state.servers, query, country, steadyOnly])
  const filtered = country !== '' || steadyOnly
  const s = state.search
  const n = state.servers.length
  return (
    <section className="servers" aria-label="Серверы">
      <header>
        <div className="source">
          <h2 title={src.name}>{src.name}</h2>
          <p>{n} {plural(n, 'сервер', 'сервера', 'серверов')}{src.busy ? ', обновляю…' : `, обновлено ${ago(src.updatedAt)}`}</p>
        </div>
        {src.canRefresh && <button className="icon" disabled={src.busy || s !== null} onClick={onRefresh} aria-label="Обновить подписку" title="Обновить подписку"><Repeat /></button>}
        <button className="icon" onClick={onSettings} aria-label="Настройки" title="Настройки"><Gear /></button>
      </header>

      <Plan src={src} onProvider={onProvider} />
      {state.update && <Update u={state.update} vpnOn={state.connection.phase !== 'off'} mode={state.prefs.mode} onInstall={onUpdate} onDismiss={onDismissUpdate} />}
      {src.error && <p className="note bad">Подписка не обновилась: {src.error}. Работаю со старым списком.</p>}
      {!src.saved && <p className="note bad">macOS не дала сохранить подписку. После закрытия приложения её придётся добавить снова.</p>}

      <div className="tools">
        <label className="find"><Search /><input type="search" placeholder="Найти сервер" aria-label="Найти сервер" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        {s ? <button onClick={onStopSearch}>Остановить</button> : <button className="primary" onClick={onSearch} title="Проверит все серверы и сравнит пять лучших не меньше минуты. Подключение при этом не прервётся">Найти лучший</button>}
      </div>
      <div className="filters">
        {countries.length > 0 && (
          <select aria-label="Страна" value={country} onChange={(e) => setCountry(e.target.value)}>
            <option value="">Все страны</option>
            {countries.map((c) => <option key={c.name} value={c.name}>{c.flag} {c.name} ({c.count})</option>)}
          </select>
        )}
        <label className="switch"><input type="checkbox" role="switch" checked={steadyOnly} onChange={(e) => setSteadyOnly(e.target.checked)} />Только ровные</label>
        {filtered && <span className="dim" role="status">{list.length} из {n}</span>}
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

      {list.length ? (
        <ul>
          {list.map((x) => <Row key={x.id} s={x} active={x.id === activeId} reserve={reserves.has(x.id)} disabled={busy} connected={activeId !== null} onPick={onPick} />)}
        </ul>
      ) : filtered ? (
        <div className="empty">
          <p>{steadyOnly && !state.servers.some((x) => x.quality) ? 'Серверы ещё не проверены. Нажмите «Найти лучший»' : 'Таких серверов сейчас нет'}</p>
          <button onClick={() => { setQuery(''); setCountry(''); setSteadyOnly(false) }}>Показать все</button>
        </div>
      ) : <p className="empty">По запросу «{query.trim()}» ничего не найдено</p>}
    </section>
  )
}

/** Остаток и срок от провайдера. Чего он не прислал, того и не показываем. */
function Plan({ src, onProvider }: { src: NonNullable<AppState['source']>; onProvider(): void }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(t)
  }, [])
  const p = src.plan
  const lines = p ? [trafficLine(p), expireLine(p, now)].filter((x) => x !== null) : []
  const refill = p && refillLine(p, now)
  if (!lines.length && !refill && !src.link) return null
  const left = p && trafficLeft(p)
  return (
    <div className="plan">
      <div>
        {lines.length > 0 && <p>{lines.map((x, i) => <span key={x.text} className={x.warn ? 'warn' : ''}>{i ? x.text : x.text[0]!.toUpperCase() + x.text.slice(1)}</span>)}</p>}
        {left !== null && <progress className={trafficLine(p!)!.warn ? 'warn' : ''} max={1} value={1 - left / p!.total!} aria-label="Потрачено трафика" />}
        {refill && <p className="dim">{refill}</p>}
      </div>
      {src.link && <button onClick={onProvider} title="Откроется в браузере">{src.link === 'site' ? 'Сайт провайдера' : 'Поддержка'}</button>}
    </div>
  )
}

function Row({ s, active, reserve, disabled, connected, onPick }: { s: ServerView; active: boolean; reserve: boolean; disabled: boolean; connected: boolean; onPick(id: string): void }) {
  const q = s.quality
  const steady = q?.ok ? steadiness(q) : null
  return (
    <li>
      <button className={`row ${active ? 'active' : ''} ${q && !q.ok ? 'dead' : ''} ${s.stale ? 'stale' : ''}`} disabled={disabled || active} aria-current={active || undefined} onClick={() => onPick(s.id)} title={q ? hint(q, s.failed) : 'Ещё не проверен'}>
        <span className="name">{s.name}</span>
        <span className="tag">{active ? 'Включён' : reserve ? 'Запасной' : s.failed ? 'Был сбой' : ''}</span>
        <span className="act">{connected ? 'Переключить' : 'Подключить'}</span>
        <span className="steady">
          {s.testing && s.testing.progress !== null ? <progress max={1} value={s.testing.progress} aria-label="Проверка" />
            : s.testing && (!q || s.stale) ? 'в очереди'
            : steady ? <><Bars level={steady.level} />{steady.text}</>
            : q && !q.ok ? (q.median === null ? 'не отвечает' : 'нестабилен')
            : q ? 'отвечает' : 'не проверен'}
        </span>
        <span className="ms">{q?.ok && q.median !== null ? <>{nf.format(q.median)}<small> мс</small></> : ''}</span>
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

export const Bars = ({ level }: { level: number }) => (
  <svg className={`bars level-${level}`} width="18" height="12" viewBox="0 0 18 12" aria-hidden="true">
    {[0, 1, 2, 3].map((i) => <rect key={i} className={i < level ? 'on' : ''} x={i * 5} y={9 - i * 3} width="3" height={3 + i * 3} rx="1" />)}
  </svg>
)
