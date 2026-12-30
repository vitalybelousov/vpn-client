import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { AppState, Bridge, Reply } from '../shared/vpn.ts'
import { Confirm } from './Confirm.tsx'
import { Close } from './icons.tsx'
import { Panel } from './Panel.tsx'
import { Servers, Update } from './Servers.tsx'
import { SplitSettings } from './Split.tsx'

const api = (window as unknown as { tonnel: Bridge }).tonnel
const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

export function App() {
  const [state, setState] = useState<AppState | null>(null)
  const [dialog, setDialog] = useState<'settings' | 'log' | 'split' | null>(null)
  const [toast, setToast] = useState<{ text: string; bad: boolean } | null>(null)

  useEffect(() => {
    void api.state().then(setState)
    return api.onState(setState)
  }, [])
  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), toast.bad ? 6000 : 2500)
    return () => clearTimeout(t)
  }, [toast])

  const act = useCallback(async (work: Promise<Reply>, done?: string) => {
    const r = await work.catch((): Reply => ({ ok: false, error: 'Не получилось. Повторите' }))
    if (!r.ok) setToast({ text: r.error, bad: true })
    else if (done) setToast({ text: done, bad: false })
  }, [])

  const os = state?.os
  useEffect(() => void (document.documentElement.dataset.os = os), [os])

  if (!state) return null
  const win = state.os === 'win'
  const badge = state.testMode && <div className="test-badge">Тестовый режим</div>
  if (!state.source) return (
    <>
      {badge}
      {/* Обновление может чинить как раз добавление подписки, поэтому предлагаем его и здесь. */}
      {state.update && <div className="on-welcome"><Update u={state.update} vpnOn={false} mode={state.prefs.mode} onInstall={() => void api.installUpdate()} onDismiss={() => void act(api.dismissUpdate())} /></div>}
      <Welcome locked={state.locked} win={state.os === 'win'} />
    </>
  )
  return (
    <div className="app">
      {badge}
      <Panel state={state} onConnect={(force) => void act(api.connect(null, force))} onSwitch={(id) => void act(api.connect(id))} onDismissAdvice={() => void act(api.dismissAdvice())} onDisconnect={() => void act(state.search?.kind === 'scan' ? api.stopSearch() : api.disconnect())} onMode={(mode) => void act(api.setPrefs({ mode }))} onLog={() => setDialog('log')} onSplit={() => setDialog('split')} onRelease={() => void act(api.release(), 'Защита снята')} onSpeed={(on) => void act(on ? api.measureSpeed() : api.stopSpeed())} />
      <Servers state={state} onPick={(id) => void act(api.connect(id))} onSearch={() => void act(api.search())} onSearchAndConnect={() => void act(api.searchAndConnect())} onStopSearch={() => void act(api.stopSearch())} onRefresh={() => void act(api.refresh(), 'Подписка обновлена')} onProvider={() => void act(api.openProvider())} onSettings={() => setDialog('settings')} onUpdate={() => void api.installUpdate()} onDismissUpdate={() => void act(api.dismissUpdate())} />
      {dialog === 'settings' && (
        <Dialog title="Настройки" onClose={() => setDialog(null)}>
          <Toggle on={state.prefs.autoSwitch} onChange={(autoSwitch) => void act(api.setPrefs({ autoSwitch }))} title="Менять сервер, если он пропал" text="Приложение проверяет сервер каждые две секунды. Если он молчит, переключается на запасной сам. Обратно не возвращается, чтобы не рвать соединения второй раз." />
          {win ? <p className="fine">Версия {state.version}. Чтобы обновиться, установите новую поверх этой: подписка и настройки останутся.</p> : <Version version={state.version} onFound={() => setDialog(null)} />}
          <div className="actions">
            {!win && <button onClick={() => { setDialog(null); void act(api.chooseUpdate()) }}>Обновить из файла…</button>}
            <button onClick={() => void act(api.copyReport(), 'Отчёт скопирован')}>Скопировать отчёт о неполадке</button>
            <Confirm label="Удалить подписку" sure="Точно удалить?" onYes={() => { setDialog(null); void act(api.forget()) }} />
          </div>
          <p className="fine">Отчёт не содержит ссылок, ключей и адресов. Подписка хранится только на этом компьютере в зашифрованном виде.</p>
        </Dialog>
      )}
      {dialog === 'split' && (
        <Dialog title="Что идёт через VPN" onClose={() => setDialog(null)}>
          <SplitSettings state={state} api={api} act={(work) => void act(work)} onReconnect={() => { setDialog(null); void act(api.reconnect()) }} />
        </Dialog>
      )}
      {dialog === 'log' && (
        <Dialog title="События" onClose={() => setDialog(null)}>
          <ol className="log">{state.connection.log.map((l) => <li key={`${l.at}${l.text}`} className={`tone-${l.tone}`}><time>{clock.format(l.at)}</time>{l.text}</li>)}</ol>
        </Dialog>
      )}
      <div className="toasts" role="status">{toast && <div className={`toast ${toast.bad ? 'bad' : ''}`}>{toast.text}</div>}</div>
    </div>
  )
}

/** Версия и ручная проверка. Итог пишем здесь же: всплывающее сообщение осталось бы под окном настроек. */
function Version({ version, onFound }: { version: string; onFound(): void }) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ text: string; bad: boolean } | null>(null)
  const check = async () => {
    setBusy(true)
    setResult(null)
    const r = await api.checkUpdate().catch((): Reply => ({ ok: false, error: 'Не получилось. Повторите' }))
    setBusy(false)
    // Предложение обновиться стоит над списком серверов, окно настроек его закрывает.
    if ((await api.state()).update?.version) return onFound()
    setResult(r.ok ? { text: r.text ?? 'Новых версий нет', bad: false } : { text: r.error, bad: true })
  }
  return (
    <div className="version">
      <span><b>Версия {version}</b><small role="status" className={result?.bad ? 'wrong' : ''}>{busy ? 'Проверяю…' : result?.text ?? 'Новые версии приложение ищет само каждые несколько часов.'}</small></span>
      <button disabled={busy} onClick={() => void check()}>Проверить обновления</button>
    </div>
  )
}

const Toggle = ({ on, onChange, title, text }: { on: boolean; onChange(v: boolean): void; title: string; text: string }) => (
  <label className="toggle"><input type="checkbox" role="switch" checked={on} onChange={(e) => onChange(e.target.checked)} /><span><b>{title}</b><small>{text}</small></span></label>
)

function Dialog({ title, children, onClose }: { title: string; children: ReactNode; onClose(): void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (!ref.current!.open) ref.current!.showModal()
  }, [])
  return (
    <dialog ref={ref} aria-labelledby="dialog-title" onClose={onClose} onClick={(e) => e.target === ref.current && ref.current.close()}>
      <div className="body">
        <header><h2 id="dialog-title">{title}</h2><button className="icon" onClick={onClose} aria-label="Закрыть"><Close /></button></header>
        {children}
      </div>
    </dialog>
  )
}

function Welcome({ locked, win }: { locked: boolean; win: boolean }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Extract<Reply, { ok: false }> | null>(null)
  const run = async (work: () => Promise<Reply>) => {
    setBusy(true)
    setError(null)
    const r = await work().catch((): Reply => ({ ok: false, error: 'Не удалось прочитать подписку' }))
    setBusy(false)
    if (r.ok) setText('')
    else setError(r)
  }
  const submit = () => {
    if (text.trim() && !busy) void run(() => api.importText(text))
  }
  return (
    <main className="welcome">
      <form onSubmit={(e) => (e.preventDefault(), submit())}>
        <h1>Добавьте подписку</h1>
        <p className="lead">Скопируйте ссылку у провайдера VPN или в личном кабинете. Подойдёт та же, что стоит в Happ.</p>
        {locked && <p className="note bad">Сохранённую подписку прочитать не удалось: {win ? 'Windows не смогла её расшифровать' : 'macOS не дала доступ к «Связке ключей»'}. Добавьте её заново.</p>}
        <button type="button" className="primary big" disabled={busy} onClick={() => void run(() => api.importClipboard())}>{busy ? 'Загружаю…' : 'Вставить из буфера'}</button>
        <label htmlFor="source">Или введите вручную</label>
        <div className="manual">
          <input id="source" type="password" autoComplete="off" spellCheck={false} placeholder="https://… или vless://…" value={text} onChange={(e) => setText(e.target.value)} />
          <button type="submit" disabled={busy || !text.trim()}>Добавить</button>
        </div>
        {error && (
          <div className="note bad" role="alert">
            <b>{error.error}</b>
            {error.hint && <p>{error.hint}</p>}
            {error.offerDevice && <button type="button" className="primary" disabled={busy} onClick={() => void run(() => api.registerDevice())}>Добавить устройство и загрузить</button>}
          </div>
        )}
        <p className="fine">Ссылка останется на этом компьютере в зашифрованном виде и уходит только вашему провайдеру.</p>
      </form>
    </main>
  )
}
