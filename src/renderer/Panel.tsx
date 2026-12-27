import { useEffect, useState } from 'react'
import { jitterWord, pingStats } from '../shared/live.ts'
import { volume } from '../shared/plan.ts'
import { megabits } from '../shared/live.ts'
import { nameList, splitSummary } from '../shared/split.ts'
import type { AppState, ConnectionView, Ping, SpeedView, VpnMode } from '../shared/vpn.ts'
import { Confirm } from './Confirm.tsx'
import { Next } from './icons.tsx'
import { Portal } from './Portal.tsx'

const country = new Intl.DisplayNames(['ru'], { type: 'region' })
const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' })

export const TITLE: Record<ConnectionView['phase'], string> = {
  off: 'VPN выключен', starting: 'Подключаюсь', on: 'Подключено', switching: 'Меняю сервер', offline: 'Нет интернета', searching: 'Ищу живой сервер', lost: 'Сервер не отвечает', stopping: 'Отключаюсь',
}
const MODES: [VpnMode, string, string][] = [
  ['proxy', 'Браузеры и программы', 'Пароль не нужен. Игры идут мимо VPN'],
  ['tun', 'Весь трафик и игры', 'macOS спросит пароль администратора'],
]

export function duration(ms: number): string {
  const m = Math.floor(ms / 60_000)
  if (m < 1) return 'меньше минуты'
  if (m < 60) return `${m} мин`
  return `${Math.floor(m / 60)} ч ${m % 60} мин`
}

interface Props {
  state: AppState
  onConnect(force?: boolean): void
  onDisconnect(): void
  onSwitch(id: string): void
  onDismissAdvice(): void
  onMode(m: VpnMode): void
  onLog(): void
  onSplit(): void
  onRelease(): void
  /** true — начать замер скорости, false — остановить. */
  onSpeed(on: boolean): void
}

export function Panel({ state, onConnect, onDisconnect, onSwitch, onDismissAdvice, onMode, onLog, onSplit, onRelease, onSpeed }: Props) {
  const c = state.connection
  const off = c.phase === 'off'
  const scanning = off && state.search?.kind === 'scan'
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10_000)
    return () => clearInterval(t)
  }, [])
  const last = c.log[0]
  const guard = c.guard
  const held = off && !scanning && guard?.state === 'held'
  const names = guard ? nameList(guard.apps) : ''
  // Отключение снимет защиту, поэтому сначала предупреждаем.
  const [asked, setAsked] = useState(false)
  const warn = guard !== null && !held && !['off', 'starting', 'stopping'].includes(c.phase)
  useEffect(() => {
    if (!warn) setAsked(false)
  }, [warn])
  const what = splitSummary(state.prefs.split, state.prefs.russianDirect, off ? state.prefs.mode : c.mode)
  const ping = pingStats(c.pings)
  return (
    <section className={`panel phase-${scanning ? 'starting' : c.phase}`} aria-label="Подключение">
      <Portal phase={scanning ? 'starting' : c.phase} />
      <div className="status" role="status">
        <h1>{scanning ? 'Выбираю сервер' : held ? 'VPN прервался' : TITLE[c.phase]}</h1>
        <p>{c.server ? c.server.name : scanning ? 'Быстрая проверка всей подписки' : held ? 'Защита включена' : off ? 'Сайты видят ваш настоящий адрес' : 'Проверяю серверы'}</p>
      </div>
      {off && !scanning
        ? <button className="main go" disabled={!state.servers.length} onClick={() => onConnect()}>{held ? 'Подключить снова' : 'Подключить'}</button>
        : asked && warn
        ? (
          <div className="ask" role="alertdialog" aria-label="Отключить VPN?">
            <p>{names}: защита снимется, и сайты увидят ваш настоящий адрес.</p>
            <button className="danger" autoFocus onClick={() => { setAsked(false); onDisconnect() }}>Всё равно отключить</button>
            <button onClick={() => setAsked(false)}>Отмена</button>
          </div>
        )
        : <button className="main" disabled={c.phase === 'stopping'} onClick={() => (warn ? setAsked(true) : onDisconnect())}>{c.phase === 'starting' || scanning ? 'Отменить' : c.phase === 'stopping' ? 'Отключаюсь…' : 'Отключить'}</button>}

      {c.advice && !asked && <Offer advice={c.advice} onSwitch={onSwitch} onDismiss={onDismissAdvice} />}

      {off ? (
        <>
          {c.error && (
            <div className="trouble" role="alert">
              <p>{c.error.text}</p>
              {c.error.canForce && <button onClick={() => onConnect(true)}>Подключить всё равно</button>}
            </div>
          )}
          {held && (
            <div className="held">
              <p>{guard.all ? 'Интернет закрыт для всех программ: защита перезапускается.' : `${names} без интернета, чтобы не показать ваш настоящий адрес. Остальные программы работают без VPN.`}</p>
              <Confirm label="Снять защиту" sure="Показать настоящий адрес?" onYes={onRelease} />
            </div>
          )}
          {!held && <fieldset className="modes" disabled={scanning}>
            <legend>Режим</legend>
            {MODES.map(([m, name, hint]) => (
              <label key={m} className={state.prefs.mode === m ? 'on' : ''}>
                <input type="radio" name="mode" checked={state.prefs.mode === m} onChange={() => onMode(m)} />
                <span><b>{name}</b><small>{hint}</small></span>
              </label>
            ))}
          </fieldset>}
          <button className="what" onClick={onSplit}><span><b>Что идёт через VPN</b><small>{what[0]!.toUpperCase() + what.slice(1)}</small></span><Next /></button>
          {!held && <Speed speed={state.speed} card disabled={scanning || state.search !== null} onSpeed={onSpeed} />}
        </>
      ) : (
        <div className="live">
          {(c.phase === 'searching' || c.phase === 'lost') 
            ? <p className="trouble" role="alert">Сайты могут не открываться, пока сервер не ответит. Чтобы выйти в интернет без VPN, нажмите «Отключить».</p>
            : <Pulse pings={c.pings} />}
          <dl>
            <div><dt>Пинг</dt><dd>{ping ? `средний ${Math.round(ping.mean)}, макс. ${Math.round(ping.max)} мс` : '—'}</dd></div>
            <div title="Насколько соседние ответы сервера отличаются друг от друга. Чем меньше, тем ровнее звонки и игры"><dt>Скачки пинга</dt><dd>{!ping ? '—' : ping.jitter === null ? 'считаю…' : <>{Math.round(ping.jitter)} мс <span className="dim">{jitterWord(ping.jitter)}</span></>}</dd></div>
            <div title="Прошло через VPN с момента подключения. Проверки серверов и замер скорости сюда не входят"><dt>Трафик</dt><dd>{c.traffic ? <><span role="img" aria-label="Скачано">↓</span> {volume(c.traffic.down)} <span className="sent" role="img" aria-label="Отправлено">↑</span> {volume(c.traffic.up)}</> : '—'}</dd></div>
            <Speed speed={state.speed} disabled={c.phase !== 'on' || state.search !== null} onSpeed={onSpeed} />
            <div><dt>Вас видят из</dt><dd>{c.exit && c.phase === 'on' ? <>{c.exit.country ? country.of(c.exit.country) : 'другой страны'} <span className="dim">{c.exit.ip}</span></> : c.phase === 'on' ? 'уточняю…' : '—'}</dd></div>
            <div><dt>Запасные</dt><dd>{c.reserves.length ? c.reserves.map((r) => <span key={r.id} className="reserve" title={r.name}><span className="name">{r.name}</span> <span className="dim">{r.ms !== null ? `${Math.round(r.ms)} мс` : r.checked ? 'молчит' : ''}</span></span>) : 'нет'}</dd></div>
            {guard && <div><dt>Защита</dt><dd>{guard.state === 'failed' ? <span className="wrong">не включилась</span> : <span title={`Если VPN прервётся, эти программы останутся без интернета: ${guard.apps.join(', ')}`}>{names}</span>}</dd></div>}
            <div><dt>Через VPN</dt><dd><button className="inline" onClick={onSplit} title="Выбрать сайты и программы">{what}</button>{c.since && <span className="dim"> {duration(now - c.since)}</span>}</dd></div>
          </dl>
        </div>
      )}
      {last && (
        <button className={`event tone-${last.tone}`} onClick={onLog} title="Все события">
          <time>{clock.format(last.at)}</time><span>{last.text}</span>
        </button>
      )}
    </section>
  )
}

/** Включённый сервер сбоит, а запасной работает лучше: спрашиваем, прежде чем рвать связь. */
export function Offer({ advice, onSwitch, onDismiss }: { advice: NonNullable<ConnectionView['advice']>; onSwitch(id: string): void; onDismiss(): void }) {
  const slow = advice.why === 'slow'
  return (
    <div className="offer" role="group" aria-label="Предложение сменить сервер">
      <p>{slow ? 'Сервер стал медленнее.' : 'Сервер работает с перебоями.'} «{advice.name}» сейчас {slow ? 'быстрее' : 'стабильнее'}.</p>
      <button className="yes" onClick={() => onSwitch(advice.id)} title="Связь прервётся на пару секунд">Переключиться</button>
      <button onClick={onDismiss} title="Час не напоминать">Не сейчас</button>
    </div>
  )
}

/** Скорость интернета: отдельной карточкой, пока VPN выключен, и строкой среди остальных, когда включён. */
function Speed({ speed: s, card = false, disabled, onSpeed }: { speed: SpeedView | null; card?: boolean; disabled: boolean; onSpeed(on: boolean): void }) {
  const running = s?.stage === 'down' || s?.stage === 'up'
  const hint = `Измеряет Cloudflare, один замер тратит до 100 МБ трафика${s && !running ? `. Последний в ${clock.format(s.at)}` : ''}`
  const arrow = (up: boolean) => <span className={up ? 'sent' : ''} role="img" aria-label={up ? 'Отправка' : 'Скачивание'}>{up ? '↑' : '↓'}</span>
  const value = !s || s.stage === 'failed' ? null
    : s.stage === 'done' ? <>{arrow(false)} {megabits(s.down)} {arrow(true)} {megabits(s.up)} Мбит/с</>
    : <>{arrow(s.stage === 'up')} {s[s.stage as 'down' | 'up'] === null ? 'измеряю…' : `${megabits(s[s.stage as 'down' | 'up'])} Мбит/с`}</>
  const bar = running && <progress max={1} value={s!.progress} aria-label="Замер скорости" />
  const label = running ? 'Остановить' : s ? 'Ещё раз' : 'Измерить'
  if (card) return (
    <div className="speed" title={hint}>
      <span role="status"><b>{value ?? 'Скорость интернета'}</b>{bar || <small>{s?.error ?? (s ? `Без VPN, измерено в ${clock.format(s.at)}` : 'Без VPN, до 100 МБ за раз')}</small>}</span>
      <button disabled={disabled} onClick={() => onSpeed(!running)}>{label}</button>
    </div>
  )
  return (
    <div className="speed" title={hint}>
      <dt>Скорость</dt>
      <dd>
        <span role="status">{value ?? (s?.error || null)}</span>
        {s ? <button className="inline" disabled={disabled} onClick={() => onSpeed(!running)}>{label}</button> : <><button disabled={disabled} onClick={() => onSpeed(true)}>{label}</button> <span className="dim">до 100 МБ</span></>}
        {bar}
      </dd>
    </div>
  )
}

/** Последние проверки: высота — отклик, пустое место с отметкой внизу — нет ответа. */
function Pulse({ pings }: { pings: Ping[] }) {
  const N = 90
  const list = pings.slice(-N)
  const values = list.filter((p) => p.ms !== null).map((p) => p.ms!)
  const last = list.findLast((p) => !p.switched)
  const sorted = [...values].sort((a, b) => a - b)
  const top = Math.max(60, (sorted[Math.floor(sorted.length * 0.95)] ?? 0) * 1.35)
  const lost = list.filter((p) => p.ms === null && !p.switched).length
  const label = last ? (last.ms !== null ? `Отклик ${Math.round(last.ms)} миллисекунд, без ответа ${lost} из ${list.length}` : 'Нет ответа') : 'Проверок ещё не было'
  return (
    <div className="pulse">
      <p><b>{last?.ms != null ? Math.round(last.ms) : '—'}</b> мс {lost > 0 && <span className="dim">без ответа {lost} из {list.length}</span>}</p>
      <svg viewBox={`0 0 ${N * 3} 40`} preserveAspectRatio="none" role="img" aria-label={label}>
        {list.map((p, i) => {
          const x = (N - list.length + i) * 3
          if (p.switched) return <rect key={p.t} className="cut" x={x + 0.75} y="0" width="1" height="40" />
          if (p.ms === null) return <rect key={p.t} className="miss" x={x} y="34" width="2" height="6" />
          const h = Math.max(2, Math.min(1, p.ms / top) * 40)
          return <rect key={p.t} className={p.shaky ? 'shaky' : ''} x={x} y={40 - h} width="2" height={h} />
        })}
      </svg>
    </div>
  )
}
