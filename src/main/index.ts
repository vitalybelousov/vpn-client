import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, protocol, safeStorage, screen, session, shell, Tray, type IpcMainInvokeEvent } from 'electron'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import originalFs from 'original-fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { nameList, type AppChoice, type Route } from '../shared/split.ts'
import { CHANNEL, METHODS, type AppState, type Reply } from '../shared/vpn.ts'
import { Controller, type ControllerOptions } from './controller.ts'
import { cleanupLeftovers, CORE_NAME } from './core/runtimeDir.ts'
import { DeviceRegistry } from './import/device.ts'
import { trustedRoots } from './import/download.ts'
import { Guard } from './mac/guard.ts'
import { Hold } from './mac/hold.ts'
import { keychainCipher } from './mac/keychain.ts'
import { sys } from './system.ts'
import { shortcuts } from './win/apps.ts'
import { popupBounds, POPUP_WIDTH } from './popup.ts'
import { Store, type Cipher } from './store.ts'
import { UpdateError } from './update/format.ts'
import { relaunchScript } from './update/install.ts'
import { UPDATE_KEY } from './update/key.ts'
import { Remote, UPDATE_URL } from './update/remote.ts'
import { Updater, UPDATE_EXT } from './update/updater.ts'
import trayOff from '../../build/tray-off.png'
import trayOff2 from '../../build/tray-off@2x.png'
import trayOn from '../../build/tray-on.png'
import trayOn2 from '../../build/tray-on@2x.png'
import trayWinOff from '../../build/tray-win-off.png'
import trayWinOff2 from '../../build/tray-win-off@2x.png'
import trayWinOn from '../../build/tray-win-on.png'
import trayWinOn2 from '../../build/tray-win-on@2x.png'

declare const __APP_VERSION__: string
/** Суммы ядра и драйвера туннеля по системам. */
declare const __CORE_SHA256__: Partial<Record<string, string>>

/** Локальный стенд. Включается только явным ключом и всегда виден в окне. */
const testMode = process.argv.includes('--test-mode')
const mac = process.platform === 'darwin'
const win32 = process.platform === 'win32'

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true } }])
app.enableSandbox()
// Интерфейсу сеть не нужна: всё идёт через главный процесс и ядро.
app.commandLine.appendSwitch('host-rules', 'MAP * ~NOTFOUND')
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('disable-component-update')
if (testMode && process.env.TONNEL_USER_DATA) app.setPath('userData', process.env.TONNEL_USER_DATA)

// По этому имени Windows узнаёт, чьи это уведомления.
if (win32) app.setAppUserModelId('app.tonnel.desktop')

if (!mac && !win32 && !testMode) {
  console.error('Приложение работает только на macOS и Windows')
  app.exit(1)
} else if (!app.requestSingleInstanceLock()) app.exit(0)
else main()

const coreFile = win32 ? `${CORE_NAME}.exe` : CORE_NAME
function corePath(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'core', coreFile) : path.join(app.getAppPath(), 'vendor', 'core', `${process.platform}-${process.arch}`, coreFile)
}

/** На Mac так шифровала версия 0.1.0, и её файл нужно один раз прочитать. В Windows это основной способ: ключ хранит система. */
const builtin: Cipher = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (t) => safeStorage.encryptString(t),
  decrypt: (d) => safeStorage.decryptString(d),
}

function main() {
  let win: BrowserWindow | null = null
  let tray: Tray | null = null
  let trayMenu: Menu | null = null
  let popup: BrowserWindow | null = null
  let popupHeight = 420
  let popupHiddenAt = 0
  let controller!: Controller
  let state: AppState | null = null
  let quitting = false
  /** Приложение закрывается, чтобы обновиться и подключиться снова: защиту программ снимать нельзя. */
  let updating = false
  let updater: Updater | null = null
  let remote: Remote | null = null
  /** Файл обновления открыли раньше, чем приложение успело запуститься. */
  let pendingFile: string | null = null

  const show = () => {
    if (!win) win = createWindow()
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }

  app.on('second-instance', show)
  app.on('activate', show)
  // Двойной щелчок по файлу обновления. Подходит ли файл, решает его содержимое, а не имя: отказ должен быть виден в окне.
  app.on('open-file', (e, file) => {
    e.preventDefault()
    if (updater) {
      updater.open(file)
      show()
    } else pendingFile = file
  })
  // Закрытое окно не отключает VPN: приложение остаётся в строке меню.
  app.on('window-all-closed', () => {})
  app.on('before-quit', (e) => {
    if (quitting) return
    e.preventDefault()
    quitting = true
    const limit = new Promise((r) => setTimeout(r, 12_000))
    void Promise.race([controller?.shutdown(updating).catch(() => {}) ?? Promise.resolve(), limit]).finally(() => {
      updater?.stop()
      remote?.stop()
      controller?.killSync()
      tray?.destroy()
      app.exit(0)
    })
  })
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => app.quit())
  process.on('exit', () => controller?.killSync())
  // Текст ошибки может содержать адрес или ключ, поэтому в консоль он не попадает.
  process.on('uncaughtException', (e) => console.error('Внутренняя ошибка приложения', testMode ? e : ''))
  process.on('unhandledRejection', (e) => console.error('Внутренняя ошибка приложения', testMode ? e : ''))

  void app.whenReady().then(async () => {
    cleanupLeftovers()
    const userData = app.getPath('userData')
    mkdirSync(userData, { recursive: true })
    // Сразу говорим сторожу обновления, что новая версия запустилась: иначе через полминуты он вернёт прежнюю.
    writeFileSync(path.join(userData, 'started'), __APP_VERSION__)
    // Ping Stability на этом же компьютере уже могло занять место в подписке. Устройство то же самое, второе место не нужно.
    const device = path.join(userData, 'device.json')
    const sibling = path.join(app.getPath('appData'), 'Ping Stability', 'device.json')
    if (!existsSync(device) && existsSync(sibling) && !testMode) copyFileSync(sibling, device)
    const test = testMode && process.env.TONNEL_TEST ? (JSON.parse(readFileSync(process.env.TONNEL_TEST, 'utf8')) as NonNullable<ControllerOptions['test']> & { core?: string; update?: { dir: string; app: string; key: string; url?: string } }) : undefined
    const upd = test?.update
    const updatesDir = upd?.dir ?? path.join(app.getPath('home'), 'Tonnel')
    if (win32) shortcuts.read = (lnk) => shell.readShortcutLink(lnk).target
    updater = new Updater({
      dir: updatesDir,
      app: upd?.app ?? (mac && app.isPackaged ? path.resolve(process.execPath, '..', '..', '..') : null),
      version: __APP_VERSION__,
      key: upd?.key ?? UPDATE_KEY,
      // Обычный модуль fs в Electron принимает app.asar за папку, а здесь нужен сам файл.
      fs: originalFs,
      onChange: () => controller?.refreshView(),
    })
    controller = new Controller({
      updater,
      ownApp: !app.isPackaged ? null : mac ? path.resolve(process.execPath, '..', '..', '..') : process.execPath,
      icon: async (file) => {
        const image = await app.getFileIcon(file, { size: 'normal' })
        return image.isEmpty() ? null : image.toDataURL()
      },
      coreBinary: test?.core ?? corePath(),
      // Пустая сумма ни с чем не совпадёт: собранное без ядра приложение не должно запускать что попало.
      coreSha256: app.isPackaged ? (__CORE_SHA256__[`${process.platform}-${process.arch}`] ?? '') : null,
      driverSha256: app.isPackaged ? (__CORE_SHA256__['wintun'] ?? '') : null,
      version: __APP_VERSION__,
      testMode,
      store: new Store(userData, win32 ? builtin : await keychainCipher(test ? { available: () => false, encrypt: () => Buffer.alloc(0), decrypt: () => '' } : builtin)),
      guard: new Guard(userData, sys.keeper),
      hold: new Hold(userData),
      device: new DeviceRegistry(device, process.getSystemVersion()),
      ...(test ? { test } : {}),
      onState: (s) => {
        state = s
        for (const w of [win, popup]) if (w && !w.isDestroyed()) w.webContents.send(CHANNEL('push'), s)
        paintTray()
      },
      notify: (text) => {
        if (win?.isFocused() || popup?.isVisible() || !Notification.isSupported()) return
        const n = new Notification({ title: 'Тоннель', body: text, silent: true })
        n.on('click', show)
        n.show()
      },
    })

    serveInterface()
    registerIpc()
    powerMonitor.on('resume', () => controller.wake())
    buildMenu(quit)
    tray = new Tray(icon(false))
    tray.setToolTip('Тоннель')
    listenTray(tray)
    // На стенде значка в строке меню нет, вместо щелчка по нему сигнал.
    if (testMode && !win32) process.on('SIGUSR2', togglePopup)
    win = createWindow()
    popup = createPopup()
    await controller.start()
    // Файлов обновления для Windows пока нет: новую версию ставят поверх старой.
    if (!win32) updater.start()
    remote = new Remote({
      url: upd?.url ?? UPDATE_URL,
      dir: updatesDir,
      version: __APP_VERSION__,
      key: upd?.key ?? UPDATE_KEY,
      ca: trustedRoots(test?.ca),
      fs: originalFs,
      access: () => controller.session.access,
      offered: () => updater!.view()?.version ?? null,
      onFile: () => updater!.scan(),
    })
    // На стенде без своего адреса и при запуске из исходников обновления в сети не ищем.
    if (upd?.url || (mac && app.isPackaged && !testMode)) remote.start()
    if (pendingFile) updater.open(pendingFile)
    paintTray()
    await afterUpdate(path.join(userData, 'update.json'))
  })

  // ───────────── обновление ─────────────

  async function installUpdate(): Promise<Reply> {
    const done = await updater!.install()
    if (!done) return { ok: false, error: updater!.view()?.error ?? 'Обновиться не получилось' }
    const userData = app.getPath('userData')
    writeFileSync(path.join(userData, 'update.json'), JSON.stringify({ from: __APP_VERSION__, to: done.version, resume: controller.session.connected, at: Date.now() }))
    spawn('/bin/sh', ['-c', relaunchScript(done, process.pid, path.join(userData, 'started'))], { detached: true, stdio: 'ignore', cwd: '/' }).unref()
    updating = true
    app.quit()
    return { ok: true }
  }

  /** Первый запуск после обновления: говорим, чем оно кончилось, и возвращаем VPN, если он был включён. */
  async function afterUpdate(file: string) {
    if (!existsSync(file)) return
    try {
      const u = JSON.parse(readFileSync(file, 'utf8')) as { to: string; resume: boolean; at: number }
      rmSync(file, { force: true })
      if (Date.now() - u.at > 5 * 60_000) return
      if (u.to === __APP_VERSION__) controller.say(`Обновлено до версии ${u.to}`)
      else controller.say(`Версия ${u.to} не запустилась, вернулась прежняя`, true)
      if (u.resume) await controller.resume()
    } catch {
      rmSync(file, { force: true })
    }
  }

  async function checkUpdate(): Promise<Reply> {
    try {
      const found = (await remote!.check()) === 'found'
      return { ok: true, text: found ? `Готова версия ${updater!.view()?.version ?? ''}`.trim() : `У вас последняя версия, ${__APP_VERSION__}` }
    } catch (e) {
      return { ok: false, error: e instanceof UpdateError ? e.message : 'Не удалось проверить обновления' }
    }
  }

  async function chooseUpdate(): Promise<Reply> {
    const r = await dialog.showOpenDialog(win!, { title: 'Файл обновления', properties: ['openFile'], filters: [{ name: 'Обновление Тоннеля', extensions: [UPDATE_EXT.slice(1)] }] })
    const file = r.filePaths[0]
    if (!file) return { ok: true }
    return updater!.open(file) ? { ok: true } : { ok: false, error: updater!.view()?.error ?? 'Файл не подошёл' }
  }

  async function chooseApp(route: Route): Promise<Reply> {
    const r = await dialog.showOpenDialog(win!, { title: 'Выберите программу', defaultPath: win32 ? process.env.ProgramFiles : '/Applications', properties: ['openFile'], filters: [{ name: 'Программы', extensions: win32 ? ['exe'] : ['app'] }] })
    const file = r.filePaths[0]
    return file ? controller.routeApp(file, route) : { ok: true }
  }

  // ───────────── строка меню ─────────────

  const images = new Map<boolean, Electron.NativeImage>()
  function icon(on: boolean) {
    const cached = images.get(on)
    if (cached) return cached
    const img = nativeImage.createFromDataURL(win32 ? (on ? trayWinOn : trayWinOff) : on ? trayOn : trayOff)
    img.addRepresentation({ scaleFactor: 2, dataURL: win32 ? (on ? trayWinOn2 : trayWinOff2) : on ? trayOn2 : trayOff2 })
    // Mac сам красит значок под строку меню, в Windows он цветной и виден на любой панели задач.
    if (!win32) img.setTemplateImage(true)
    images.set(on, img)
    return img
  }

  /** VPN отключают из строки меню, где предупредить негде. Если есть защищённые программы, сначала спрашиваем. */
  async function sure(button: string): Promise<boolean> {
    const g = controller?.state().connection.guard
    if (!g) return true
    const r = await dialog.showMessageBox({ type: 'warning', message: `${nameList(g.apps)}: защита снимется`, detail: 'Эти программы смогут выйти в интернет без VPN, и сайты увидят ваш настоящий адрес.', buttons: [button, 'Отмена'], defaultId: 1, cancelId: 1 })
    return r.response === 0
  }
  /** Выход из приложения отключает VPN. Защиту, которая уже осталась одна, он не трогает, поэтому и спрашивать не о чем. */
  const quit = async () => {
    if (state?.connection.guard?.state === 'held' || (await sure('Завершить'))) app.quit()
  }

  let painted = ''
  function paintTray() {
    if (!tray || !state) return
    const c = state.connection
    const on = c.phase !== 'off'
    const held = c.phase === 'off' && c.guard?.state === 'held'
    const title = held ? 'VPN прервался, защита включена' : c.phase === 'on' ? `Подключено: ${c.server?.name ?? ''}` : c.phase === 'off' ? 'VPN выключен' : c.phase === 'offline' ? 'Нет интернета' : c.phase === 'lost' ? 'Сервер не отвечает' : c.phase === 'stopping' ? 'Отключаюсь…' : 'Подключаюсь…'
    const best = state.servers.filter((s) => s.place !== null).slice(0, 5)
    const key = JSON.stringify([title, best.map((s) => s.id), state.servers.length > 0])
    if (key === painted) return
    painted = key
    tray.setImage(icon(c.phase === 'on'))
    tray.setToolTip(`Тоннель. ${title}`)
    trayMenu = Menu.buildFromTemplate([
      { label: title, enabled: false },
      on ? { label: 'Отключить', enabled: c.phase !== 'stopping', click: () => void sure('Отключить').then((yes) => (yes ? void controller.disconnect() : undefined)) } : { label: held ? 'Подключить снова' : 'Подключить лучший', enabled: state.servers.length > 0, click: () => void controller.connect(null) },
      ...(held ? [{ label: 'Снять защиту…', click: () => void sure('Снять защиту').then((yes) => (yes ? void controller.release() : undefined)) }] : []),
      ...(best.length ? [{ type: 'separator' as const }, ...best.map((s) => ({ label: s.name, type: 'checkbox' as const, checked: s.id === c.server?.id, click: () => void controller.connect(s.id) }))] : []),
      { type: 'separator' },
      { label: 'Открыть окно', click: show },
      { label: 'Завершить Тоннель', click: () => void quit() },
    ])
  }

  // ───────────── окошко под значком ─────────────

  function listenTray(t: Tray) {
    t.setIgnoreDoubleClickEvents(true)
    const menu = () => {
      hidePopup()
      if (trayMenu) t.popUpContextMenu(trayMenu)
    }
    // О самом нажатии Windows не сообщает, но окошко и там закрывается до щелчка.
    const justClosed = () => !!popup?.isVisible() || Date.now() - popupHiddenAt < (win32 ? 400 : 200)
    // Нажатие на значок уводит фокус, и открытое окошко закрывается раньше, чем придёт щелчок. Иначе он открыл бы его снова.
    let wasOpen = false
    t.on('mouse-down', () => (wasOpen = justClosed()))
    t.on('click', (e) => {
      if (mac && e.ctrlKey) return menu()
      if (win32) wasOpen = justClosed()
      if (wasOpen) hidePopup()
      else showPopup()
      wasOpen = false
    })
    t.on('right-click', menu)
  }

  function hidePopup() {
    if (!popup?.isVisible()) return
    popupHiddenAt = Date.now()
    popup.hide()
    popup.webContents.send(CHANNEL('popup'), false)
  }

  function placePopup() {
    if (!popup || !tray) return
    const icon = tray.getBounds()
    popup.setBounds(popupBounds(icon, screen.getDisplayMatching(icon).workArea, popupHeight))
  }

  function showPopup() {
    popup ??= createPopup()
    placePopup()
    popup.show()
    popup.webContents.send(CHANNEL('popup'), true)
  }

  function togglePopup() {
    if (popup?.isVisible()) hidePopup()
    else showPopup()
  }

  function createPopup() {
    const w = new BrowserWindow({
      width: POPUP_WIDTH,
      height: popupHeight,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      title: 'Тоннель',
      // Панель не поднимает за собой большое окно и видна поверх программ на весь экран.
      ...(mac ? { type: 'panel' } : {}),
      backgroundColor: background(),
      webPreferences: webPreferences(),
    })
    if (mac) w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    lockDown(w)
    w.on('blur', hidePopup)
    // ⌘W закрывает окошко, но оно ещё понадобится.
    w.on('close', (e) => {
      if (quitting) return
      e.preventDefault()
      hidePopup()
    })
    w.webContents.on('render-process-gone', () => w.destroy())
    w.on('closed', () => (popup = null))
    // Окошко живёт всё время работы приложения, а тему могут сменить.
    const repaint = () => w.setBackgroundColor(background())
    nativeTheme.on('updated', repaint)
    w.on('closed', () => nativeTheme.off('updated', repaint))
    void w.loadURL('app://ui/popup.html')
    return w
  }

  // ───────────── окно ─────────────

  function serveInterface() {
    const uiRoot = path.join(import.meta.dirname, '..', 'renderer')
    const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' }
    const ses = session.fromPartition('ui')
    ses.protocol.handle('app', async (req) => {
      const rel = decodeURIComponent(new URL(req.url).pathname).replace(/^\/+/, '') || 'index.html'
      const file = path.resolve(uiRoot, rel)
      if (!file.startsWith(uiRoot + path.sep)) return new Response(null, { status: 403 })
      try {
        return new Response(new Uint8Array(await readFile(file)), {
          headers: {
            'Content-Type': types[path.extname(file)] ?? 'application/octet-stream',
            'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            'X-Content-Type-Options': 'nosniff',
          },
        })
      } catch {
        return new Response(null, { status: 404 })
      }
    })
    for (const x of [ses, session.defaultSession]) x.setSpellCheckerEnabled(false)
    ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false))
    ses.setPermissionCheckHandler(() => false)
    ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !/^(app|devtools|data|blob):/.test(d.url) }))
  }

  // Тот же цвет, что у левой части окна (--side в styles.css).
  const background = () => (nativeTheme.shouldUseDarkColors ? '#171717' : '#f3f3f3')
  const webPreferences = () => ({
    preload: path.join(import.meta.dirname, '..', 'preload', 'index.cjs'),
    partition: 'ui', contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, spellcheck: false, devTools: !app.isPackaged || testMode,
  })
  /** Страница остаётся своей: ни новых окон, ни переходов. */
  function lockDown(w: BrowserWindow) {
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    w.webContents.on('will-navigate', (e) => e.preventDefault())
    w.webContents.on('will-attach-webview', (e) => e.preventDefault())
  }

  function createWindow() {
    const w = new BrowserWindow({
      width: 960,
      height: 680,
      minWidth: 860,
      minHeight: 600,
      show: false,
      title: 'Тоннель',
      titleBarStyle: mac ? 'hiddenInset' : 'default',
      backgroundColor: background(),
      webPreferences: webPreferences(),
    })
    lockDown(w)
    w.webContents.on('context-menu', (_e, p) => {
      if (!p.isEditable && !p.selectionText) return
      Menu.buildFromTemplate([
        { role: 'cut', label: 'Вырезать', enabled: p.editFlags.canCut }, { role: 'copy', label: 'Копировать', enabled: p.editFlags.canCopy }, { role: 'paste', label: 'Вставить', enabled: p.editFlags.canPaste },
      ]).popup({ window: w })
    })
    w.once('ready-to-show', () => w.show())
    w.on('closed', () => (win = null))
    void w.loadURL('app://ui/index.html')
    return w
  }

  function registerIpc() {
    const text = (v: unknown) => (typeof v === 'string' ? v : '')
    const route = (v: unknown): Route | null => (v === 'vpn' || v === 'direct' ? v : null)
    const choice = (v: unknown): AppChoice | null => (v === 'guard' ? v : route(v))
    const id = (v: unknown) => (typeof v === 'string' && /^n\d{1,9}$/.test(v) ? v : null)
    const actions: Record<(typeof METHODS)[number], (...a: unknown[]) => unknown> = {
      state: () => controller.state(),
      importText: (t) => controller.importText(text(t).slice(0, 10 << 20)),
      importClipboard: async () => controller.importText(await clipboard.readText(), 'clipboard'),
      registerDevice: () => controller.registerDevice(),
      refresh: () => controller.refresh(),
      openProvider: async (): Promise<Reply> => {
        const url = controller.providerLink
        if (!url) return { ok: false, error: 'Провайдер не прислал ссылку на свой сайт' }
        return shell.openExternal(url).then((): Reply => ({ ok: true }), (): Reply => ({ ok: false, error: 'Не удалось открыть браузер' }))
      },
      forget: () => controller.forget(),
      connect: (v, force) => controller.connect(id(v), force === true),
      disconnect: () => controller.disconnect(),
      dismissAdvice: () => controller.dismissAdvice(),
      search: () => controller.search('quick'),
      searchAndConnect: () => controller.searchAndConnect(),
      stopSearch: () => controller.stopSearch(),
      measureSpeed: () => controller.measureSpeed(),
      stopSpeed: () => controller.stopSpeed(),
      setPrefs: (p) => controller.setPrefs(p && typeof p === 'object' ? (p as Record<string, never>) : {}),
      setRest: (r) => controller.setRest(route(r) ?? 'vpn'),
      routeSites: (t, r) => controller.routeSites(text(t).slice(0, 100_000), route(r)),
      routeApp: (p, r) => controller.routeApp(text(p), choice(r)),
      installedApps: () => controller.installedApps(),
      chooseApp: (r) => chooseApp(route(r) ?? 'direct'),
      reconnect: () => controller.reconnect(),
      release: () => controller.release(),
      installUpdate,
      chooseUpdate,
      checkUpdate,
      dismissUpdate: () => (updater!.dismissError(), { ok: true }),
      openWindow: () => (hidePopup(), show(), { ok: true }),
      closePopup: () => (hidePopup(), { ok: true }),
      resizePopup: (h) => {
        if (typeof h === 'number' && h > 0 && h < 2000 && h !== popupHeight) {
          popupHeight = Math.ceil(h)
          placePopup()
        }
        return { ok: true }
      },
      quit: () => (hidePopup(), void quit(), { ok: true }),
      copyReport: async (): Promise<Reply> => (await clipboard.writeText(controller.report()), { ok: true }),
    }
    for (const m of METHODS) {
      ipcMain.handle(CHANNEL(m), (e: IpcMainInvokeEvent, ...args: unknown[]) => {
        // Принимаем вызовы только от собственной страницы верхнего уровня.
        if (e.senderFrame !== e.sender.mainFrame || !e.senderFrame?.url.startsWith('app://ui/')) throw new Error('Отклонено')
        return actions[m](...args)
      })
    }
  }
}

function buildMenu(quit: () => void) {
  if (!mac) return Menu.setApplicationMenu(null)
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Тоннель', submenu: [{ role: 'about', label: 'О программе' }, { type: 'separator' }, { role: 'hide', label: 'Скрыть Тоннель' }, { role: 'hideOthers', label: 'Скрыть остальные' }, { type: 'separator' }, { label: 'Завершить Тоннель', accelerator: 'Command+Q', click: quit }] },
    { label: 'Правка', submenu: [{ role: 'undo', label: 'Отменить' }, { role: 'redo', label: 'Повторить' }, { type: 'separator' }, { role: 'cut', label: 'Вырезать' }, { role: 'copy', label: 'Копировать' }, { role: 'paste', label: 'Вставить' }, { role: 'selectAll', label: 'Выбрать всё' }] },
    { label: 'Окно', role: 'windowMenu', submenu: [{ role: 'minimize', label: 'Свернуть' }, { role: 'close', label: 'Закрыть' }] },
  ]))
}
