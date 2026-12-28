import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { serverCountry } from '../shared/places.ts'
import { nameList } from '../shared/split.ts'
import type { AppState, Bridge, Reply } from '../shared/vpn.ts'
import { Confirm } from './Confirm.tsx'
import { Offer, TITLE } from './Panel.tsx'
import { homeLine, Planet } from './Planet.tsx'
import { STAGE } from './Servers.tsx'
import { QualitySpark } from './Spark.tsx'
import { levelOf, steadiness, steadyWord } from '../shared/groups.ts'

const api = (window as unknown as { tonnel: Bridge }).tonnel
/** Сколько лучших серверов предлагаем. Весь список есть в окне. */
const BEST = 5

/** Окошко под значком в строке меню: состояние, одна главная кнопка и быстрая смена сервера. */
export function Popup() {
  const [state, setState] = useState<AppState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const [asked, setAsked] = useState(false)
  const box = useRef<HTMLElement>(null)

  useEffect(() => {
    void api.state().then(setState)
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') void api.closePopup()
    }
    document.addEventListener('keydown', key)
    const off = api.onState(setState)
    // Закрытое окошко забывает вопрос и ошибку: в следующий раз они были бы некстати.
    const offPopup = api.onPopup((now) => {
      setOpen(now)
      if (now) return
      setAsked(false)
      setError(null)
    })
    return () => {
      off()
      offPopup()
      document.removeEventListener('keydown', key)
    }
  }, [])
  // Высоту сообщаем и пока окошко скрыто, чтобы оно открывалось сразу нужного размера.
  const height = useRef(0)
  useLayoutEffect(() => {
    const h = Math.ceil(box.current?.getBoundingClientRect().height ?? 0)
    if (!h || h === height.current) return
    height.current = h
    void api.resizePopup(h)
  })

  const act = useCallback(async (work: Promise<Reply>) => {
    setError(null)
    setAsked(false)
    const r = await work.catch((): Reply => ({ ok: false, error: 'Не получилось. Повторите' }))
    if (!r.ok) setError(r.error)
  }, [])

  const c = state?.connection
  const guard = c?.guard ?? null
  // Отключение снимет защиту, поэтому сначала предупреждаем, как и в большом окне.
  const warn = !!c && guard !== null && !['off', 'starting', 'stopping'].includes(c.phase)
  useEffect(() => {
    if (!warn) setAsked(false)
  }, [warn])
  if (!state || !c) return null

  const s = state.search
  const off = c.phase === 'off'
  const scanning = off && s?.kind === 'scan'
  const held = off && !scanning && guard?.state === 'held'
  const busy = scanning || ['starting', 'switching', 'stopping'].includes(c.phase)
  const phase = scanning ? 'starting' : c.phase
  const names = guard ? nameList(guard.apps) : ''
  const activeId = off ? null : (c.server?.id ?? null)
  const best = state.servers.filter((x) => x.place !== null).slice(0, BEST)
  const last = c.pings.findLast((p) => !p.switched)
  // Предложение переключиться свежее итога подбора, двух советов сразу не даём.
  const note = !s && !c.advice && state.searchNote && (state.searchNote.bad || (state.searchNote.bestId && state.searchNote.bestId !== activeId)) ? state.searchNote : null
  const trouble = error ?? (off ? c.error?.text : null)
  const line = !state.source ? 'Подписка ещё не добавлена'
    : c.server ? c.server.name
    : scanning ? 'Быстрая проверка всей подписки'
    : held ? (guard!.all ? 'Интернет закрыт для всех программ' : `${names} без интернета`)
    : off ? homeLine() : 'Проверяю серверы'
  return (
    <main ref={box} data-open={open}>
      <section className={`panel phase-${phase}`} aria-label="Подключение">
        <div className="now">
          <Planet phase={phase} country={c.server && serverCountry(c.server.name, c.exit?.country ?? null)} />
          <div className="status" role="status">
            <h1>{scanning ? 'Выбираю сервер' : held ? 'VPN прервался' : TITLE[c.phase]}</h1>
            <p title={c.server?.name}>{line}</p>
            {c.phase === 'on' && last && <p className="ping">{last.ms !== null ? <><b>{Math.round(last.ms)} мс</b> {steadyWord(state)}</> : 'нет ответа'}</p>}
          </div>
        </div>
        {(c.phase === 'searching' || c.phase === 'lost') && <p className="trouble" role="alert">Сайты могут не открываться, пока сервер не ответит. Чтобы выйти в интернет без VPN, нажмите «Отключить».</p>}
        {!state.source
          ? <button className="main go" onClick={() => void api.openWindow()}>Добавить подписку</button>
          : off && !scanning
          ? <button className="main go" disabled={!state.servers.length} onClick={() => void act(api.connect(null))}>{held ? 'Подключить снова' : 'Подключить лучший'}</button>
          : asked && warn
          ? (
            <div className="ask" role="alertdialog" aria-label="Отключить VPN?">
              <p>{names}: защита снимется, и сайты увидят ваш настоящий адрес.</p>
              <button className="danger" autoFocus onClick={() => void act(api.disconnect())}>Всё равно отключить</button>
              <button onClick={() => setAsked(false)}>Отмена</button>
            </div>
          )
          : <button className="main" disabled={c.phase === 'stopping'} onClick={() => (warn ? setAsked(true) : void act(scanning ? api.stopSearch() : api.disconnect()))}>{c.phase === 'starting' || scanning ? 'Отменить' : c.phase === 'stopping' ? 'Отключаюсь…' : 'Отключить'}</button>}
        {c.advice && !asked && <Offer advice={c.advice} onSwitch={(id) => void act(api.connect(id))} onDismiss={() => void act(api.dismissAdvice())} />}
        {held && <Confirm label="Снять защиту" sure="Показать настоящий адрес?" onYes={() => void act(api.release())} />}
        {trouble && (
          <div className="trouble" role="alert">
            <p>{trouble}</p>
            {!error && c.error?.canForce && <button onClick={() => void act(api.connect(null, true))}>Подключить всё равно</button>}
          </div>
        )}
      </section>

      {state.servers.length > 0 && (
        <section className="quick" aria-label="Серверы">
          <header>
            <h2>{s ? STAGE[s.stage] : activeId ? 'Быстро переключить' : 'Быстро подключить'}</h2>
            {s ? <button className="inline" onClick={() => void act(api.stopSearch())}>Остановить</button> : <button className="inline" onClick={() => void act(api.search())} title="Проверит все серверы. Подключение при этом не прервётся">Найти лучший</button>}
          </header>
          {s && <progress max={1} value={s.stage === 'preparing' ? undefined : s.progress} aria-label="Проверка серверов" />}
          {note && (
            <div className={`note ${note.bad ? 'bad' : 'good'}`}>
              <span>{note.text}</span>
              {note.bestId && <button disabled={busy} onClick={() => void act(api.connect(note.bestId!))}>{activeId ? 'Переключить' : 'Подключить'}</button>}
            </div>
          )}
          {best.length ? (
            <ul>
              {best.map((x) => {
                const active = x.id === activeId
                const steady = x.quality?.ok ? steadiness(x.quality) : null
                return (
                  <li key={x.id}>
                    <button className={`row ${active ? 'active' : ''}`} disabled={busy || active} aria-current={active || undefined} title={[x.name, steady?.text].filter(Boolean).join(', ')} onClick={() => void act(api.connect(x.id))}>
                      <span className="name">{x.name}</span>
                      <QualitySpark q={x.quality} level={levelOf(x)} />
                      <span className="ms">{x.quality?.ok && x.quality.median !== null ? <>{Math.round(x.quality.median)}<small> мс</small></> : ''}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : <p className="empty">Серверы ещё не проверены</p>}
        </section>
      )}

      <footer>
        <button onClick={() => void api.openWindow()}>Открыть окно</button>
        <button className="dim" onClick={() => void api.quit()}>Завершить Тоннель</button>
      </footer>
    </main>
  )
}
