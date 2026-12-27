import { useEffect, useRef, useState } from 'react'
import { historyDays, historyText, todayMs, type HistoryRow } from '../shared/history.ts'
import type { AppState } from '../shared/vpn.ts'
import { Past } from './icons.tsx'
import { duration } from './Panel.tsx'

const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' })

/** Строка внизу панели. При наведении показывает, какие серверы и сколько работали, щелчок открывает все события. */
export function History({ state, now: tick, onPick, onLog }: { state: AppState; now: number; onPick(id: string): void; onLog(): void }) {
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const later = (v: boolean) => {
    if (timer.current) clearTimeout(timer.current)
    // Небольшая задержка: чтобы не мигало, когда курсор проходит мимо или чуть промахнулся.
    timer.current = setTimeout(() => setOpen(v), v ? 120 : 250)
  }
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), [])
  const { since, server, phase } = state.connection
  // Панель обновляет время раз в десять секунд, а запись могла появиться только что.
  const now = Math.max(tick, since ?? 0, ...state.history.slice(0, 1).map((x) => x.to ?? x.at))
  const activeId = phase === 'off' ? null : (server?.id ?? null)
  const busy = ['starting', 'switching', 'stopping'].includes(phase)
  const today = todayMs(state.history, now)
  return (
    <div className={`past ${open ? 'open' : ''}`} onMouseEnter={() => later(true)} onMouseLeave={() => later(false)}>
      <button className="event" onClick={() => { setOpen(false); onLog() }} aria-label={open ? undefined : `История и события${since ? `, подключено ${duration(now - since)}` : ''}`}>
        <Past /><span>{since ? `${phase === 'on' ? 'Подключено' : 'VPN включён'} ${duration(now - since)}` : 'История'}</span>
      </button>
      {open && (
        <div className="story-box">
          <div className="story" role="group" aria-label="История">
            <header><b>История</b>{today > 0 && <span className="dim">Сегодня с VPN {duration(today)}</span>}</header>
            {state.history.length ? (
              <div className="days">
                {historyDays(state.history, now).map((d) => (
                  <section key={d.title}>
                    <h3>{d.title}</h3>
                    <ol>{d.rows.map((r) => <li key={r.at}><Used r={r} activeId={activeId} disabled={busy} onPick={(id) => { setOpen(false); onPick(id) }} /></li>)}</ol>
                  </section>
                ))}
              </div>
            ) : <p className="empty">Здесь появятся серверы, через которые вы подключались</p>}
            <footer><span>{state.history.length ? 'Нажмите на сервер, чтобы подключиться' : 'Хранится 7 дней на этом компьютере'}</span><button className="inline" onClick={() => { setOpen(false); onLog() }}>Все события</button></footer>
          </div>
        </div>
      )}
    </div>
  )
}

function Used({ r, activeId, disabled, onPick }: { r: HistoryRow; activeId: string | null; disabled: boolean; onPick(id: string): void }) {
  const x = r.item
  if (!x) return <div className="used none"><time>{clock.format(r.at)}</time><i /><span className="name">VPN выключен</span><span className="long">{duration(r.ms)}</span></div>
  const gone = x.id === null
  const current = x.id !== null && x.id === activeId
  return (
    <button className={`used ${x.to === null ? 'now' : ''} ${x.end ? 'bad' : ''} ${gone ? 'gone' : ''}`} disabled={disabled || gone || current} onClick={() => onPick(x.id!)} title={x.name}>
      <time>{clock.format(x.at)}</time><i /><span className="name">{x.name}</span>
      <span className="long">{duration(r.ms)}</span>
      {!gone && !current && <span className="act">{activeId ? 'Переключить' : 'Подключить'}</span>}
      <small>{gone ? 'Больше нет в подписке' : historyText(x)}</small>
    </button>
  )
}
