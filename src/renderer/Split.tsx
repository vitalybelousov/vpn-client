import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { guarded, nameList, nothingChosen, opposite, type AppChoice, type InstalledApp, type Route } from '../shared/split.ts'
import type { AppState, Bridge, Reply } from '../shared/vpn.ts'
import { Close, Search } from './icons.tsx'

interface Props {
  state: AppState
  api: Bridge
  act(work: Promise<Reply>): void
  onReconnect(): void
}

/** Что идёт через VPN: общее правило, сайты и программы. Изменения сохраняются сразу. */
export function SplitSettings({ state, api, act, onReconnect }: Props) {
  const { split, russianDirect, mode } = state.prefs
  const off = state.connection.phase === 'off'
  return (
    <div className="split">
      <fieldset className="rest">
        <legend className="hidden">Общее правило</legend>
        {([['vpn', 'Всё, кроме выбранного'], ['direct', 'Только выбранное']] as const).map(([r, name]) => (
          <label key={r} className={split.rest === r ? 'on' : ''}><input type="radio" name="rest" checked={split.rest === r} onChange={() => act(api.setRest(r))} />{name}</label>
        ))}
      </fieldset>
      {nothingChosen(split, mode) && <p className="note bad">Пока через VPN не пойдёт ничего. Добавьте ниже сайт{mode === 'tun' ? ' или программу' : ''}.</p>}
      {state.connection.appsOutdated && (
        <div className="note"><span>Выбор программ подействует после переподключения. {state.os === 'win' ? 'Windows снова спросит разрешение.' : 'macOS снова спросит пароль.'}</span><button className="primary" onClick={onReconnect}>Переподключить</button></div>
      )}
      <Sites state={state} api={api} act={act} />
      <label className="toggle"><input type="checkbox" role="switch" checked={russianDirect} onChange={(e) => act(api.setPrefs({ russianDirect: e.target.checked }))} /><span><b>Российские сайты без VPN</b><small>Адреса .ru, .рф, .su, ВКонтакте и Яндекс: банкам и госуслугам часто нужен российский адрес.</small></span></label>
      {mode === 'tun' ? <Apps state={state} api={api} act={act} /> : (
        <section>
          <h3>Программы</h3>
          <p className="dim">Выбирать программы можно только в режиме «Весь трафик и игры».{!off && ' Чтобы сменить режим, отключите VPN.'}</p>
          {off && <button onClick={() => act(api.setPrefs({ mode: 'tun' }))}>Включить этот режим</button>}
        </section>
      )}
    </div>
  )
}

const WAY: Record<Route, string> = { vpn: 'Через VPN', direct: 'Без VPN' }

function Sites({ state, api, act }: Omit<Props, 'onReconnect'>) {
  const { rest, sites } = state.prefs.split
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const add = async (e: FormEvent) => {
    e.preventDefault()
    const r = await api.routeSites(text, opposite(rest)).catch((): Reply => ({ ok: false, error: 'Не получилось. Повторите' }))
    setError(r.ok ? '' : r.error)
    if (r.ok) setText('')
  }
  return (
    <section>
      <h3>Сайты</h3>
      <form className="manual" onSubmit={(e) => void add(e)}>
        <input aria-label="Адрес сайта" aria-invalid={!!error} autoComplete="off" spellCheck={false} placeholder="site.ru" value={text} onChange={(e) => { setText(e.target.value); setError('') }} />
        <button type="submit" disabled={!text.trim()}>{rest === 'vpn' ? 'Открывать без VPN' : 'Открывать через VPN'}</button>
      </form>
      {error ? <p className="wrong" role="alert">{error}</p> : !sites.length && <p className="dim">Правило действует и на все разделы сайта: для site.ru это и shop.site.ru.</p>}
      {sites.length > 0 && (
        <ul className="rules">
          {sites.map((s) => (
            <li key={s.address}>
              <span className="name" title={s.address}>{s.address}</span>
              <select aria-label={`Как открывать ${s.address}`} value={s.route} onChange={(e) => act(api.routeSites(s.address, e.target.value as Route))}>
                <option value="vpn">{WAY.vpn}</option><option value="direct">{WAY.direct}</option>
              </select>
              <button className="icon" aria-label={`Убрать ${s.address}`} title="Убрать" onClick={() => act(api.routeSites(s.address, null))}><Close /></button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function Apps({ state, api, act }: Omit<Props, 'onReconnect'>) {
  const { rest, apps } = state.prefs.split
  const [installed, setInstalled] = useState<InstalledApp[] | null>(null)
  const [query, setQuery] = useState('')
  // Выбранные раньше стоят сверху. Во время выбора порядок не меняем: строка не должна убегать из-под курсора.
  const [first] = useState(() => new Set(apps.map((a) => a.path)))
  useEffect(() => {
    void api.installedApps().then(setInstalled, () => setInstalled([]))
  }, [api])
  const route = new Map(apps.map((a): [string, AppChoice] => [a.path, a.guard ? 'guard' : a.route]))
  const safe = guarded(state.prefs.split)
  const list = useMemo(() => {
    const known = new Set(installed?.map((a) => a.path))
    const added = apps.filter((a) => !known.has(a.path)).map((a): InstalledApp => ({ path: a.path, name: a.name, icon: null }))
    const q = query.trim().toLowerCase()
    const all = [...added, ...(installed ?? [])].filter((a) => !q || a.name.toLowerCase().includes(q) || a.path.toLowerCase().includes(q))
    return [...all.filter((a) => first.has(a.path) || !known.has(a.path)), ...all.filter((a) => !first.has(a.path) && known.has(a.path))]
  }, [installed, apps, query, first])
  const safari = apps.some((a) => a.path.endsWith('/Safari.app'))
  return (
    <section>
      <h3>Программы</h3>
      <div className="tools">
        <label className="find"><Search /><input type="search" placeholder="Найти программу" aria-label="Найти программу" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <button onClick={() => act(api.chooseApp(opposite(rest)))}>Другая программа…</button>
      </div>
      {safari && <p className="dim">Правило для Safari действует и на другие программы, которые показывают сайты средствами macOS, например «Почту».</p>}
      {safe.length > 0
        ? <p className="dim">{nameList(safe.map((a) => a.name))}: только через VPN. Если VPN прервётся, интернета здесь не будет, пока вы не подключитесь снова или не снимете защиту. {state.os === 'win' ? 'С некоторыми закроются и другие программы, которые показывают сайты средствами Windows.' : 'С некоторыми программами закроется и Safari.'}</p>
        : <p className="dim">Выберите «Только через VPN», чтобы программа не показала ваш настоящий адрес, если VPN прервётся.</p>}
      <ul className="rules apps">
        {list.map((a) => (
          <li key={a.path} className={route.has(a.path) ? 'chosen' : ''}>
            {a.icon ? <img src={a.icon} alt="" width="24" height="24" /> : <i />}
            <span className="name" title={a.path}>{a.name}</span>
            <select aria-label={`Как работает ${a.name}`} value={route.get(a.path) ?? ''} onChange={(e) => act(api.routeApp(a.path, (e.target.value || null) as AppChoice | null))}>
              <option value="">Как всё остальное</option><option value="vpn">{WAY.vpn}</option><option value="guard">Только через VPN</option><option value="direct">{WAY.direct}</option>
            </select>
          </li>
        ))}
        {!list.length && <li className="dim">{installed ? 'Ничего не нашлось' : 'Ищу программы…'}</li>}
      </ul>
    </section>
  )
}
