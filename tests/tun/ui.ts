// Путь пользователя в настоящем окне приложения. Запускается внутри пространства client.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { packUpdate, sha256 } from '../../src/main/update/format.ts'
import { launch } from '../smoke/launch.ts'

const world = async (p: string) => (await fetch(`http://192.168.77.1:9999${p}`, { headers: { connection: 'close' } })).json() as Promise<any>
const info = await world('/info')
await world('/reset')
for (let i = 0; i < 4; i++) await world(`/start?i=${i}`)
const app = process.argv[2]!, args = process.argv.slice(3)
const shots = '/tmp/shots'
mkdirSync(shots, { recursive: true })
const mac = () => JSON.parse(readFileSync('/var/tmp/fakemac/state.json', 'utf8'))
const curl = (p = '/') => new Promise<string>((r) => { const x = mac().services[0].proxy.secureweb; execFile('curl', ['-sk', '--http1.1', '-m', '6', ...(x.on ? ['-x', `http://127.0.0.1:${x.port}`] : []), `https://site.test${p}`], { maxBuffer: 1 << 26 }, (_e, o) => r(o)) })
// Игрушечное приложение, которое обновится вместо настоящего.
const lab = mkdtempSync(path.join(os.tmpdir(), 'обн '))
const target = path.join(lab, 'Программы', 'Tonnel.app'), box = path.join(lab, 'Tonnel'), profile = path.join(lab, 'проф')
mkdirSync(path.join(target, 'Contents'), { recursive: true }); writeFileSync(path.join(target, 'Contents/app.asar'), 'старое'); mkdirSync(profile)
const pair = generateKeyPairSync('ed25519'), fresh = Buffer.from('новое')
const updateFile = packUpdate({ version: '9.0.0', notes: ['Список показывает результаты сразу, а не в конце', 'Обновления ставятся внутри приложения'], files: [{ path: 'Contents/app.asar', mode: 0o644, sha256: sha256(fresh), size: fresh.length }] }, [fresh], pair.privateKey)
const programs = path.join(lab, 'Программы Mac')
for (const n of ['Telegram', 'Safari', 'Steam', 'Google Chrome', 'Discord', 'Заметки', 'Календарь', 'Музыка', 'Почта', 'Очень длинное название программы для проверки ширины строки в окне']) mkdirSync(path.join(programs, `${n}.app`), { recursive: true })
const test = { appDirs: [programs], update: { dir: box, app: target, key: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), url: 'https://updates.test/repo/' }, core: '/var/tmp/fakemac/core/tonnel-core', ca: [info.ca], probeUrl: 'https://probe.test/generate_204', internetUrl: 'https://198.51.100.10/', whoamiUrl: 'https://whoami.test/cdn-cgi/trace', upstreamDns: ['tcp://198.51.100.53'], finalMs: 6000, timing: { intervalMs: 250 } }
const ui = await launch(test, app, args, { profile })
const { page } = ui
const errors: string[] = []
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
const shot = async (n: string, dark = false) => { await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' }); await page.waitForTimeout(150); await page.screenshot({ path: path.join(shots, `${n}.png`) }) }
const has = (sel: string, text: string, timeout = 30_000) => page.waitForFunction(([s, t]) => document.querySelector(s!)?.textContent?.includes(t!), [sel, text], { timeout })
/** Строкам о подключении хватает места: ничего не обрезано и не прокручивается. */
const fits = async () => assert.equal(await page.evaluate(() => { return Math.max(...['.panel', '.live'].map((s) => { const l = document.querySelector(s)!; return l.scrollHeight - l.clientHeight })) }), 0, 'строки о подключении не помещаются')
const step = (t: string) => console.log(`✓ ${t}`)
try {
  await page.waitForSelector('.welcome'); await shot('c0-welcome')
  await page.fill('#source', 'happ://crypt5/AbCdEf'); await page.click('text=Добавить'); await page.waitForSelector('[role=alert]'); await shot('c1-error')
  await page.fill('#source', 'https://sub.test/sub'); await page.keyboard.press('Enter'); await page.waitForSelector('.row'); assert.equal(await page.locator('.row').count(), 4); await has('.plan', 'ещё 18 дней'); assert.match((await page.innerText('.plan')).replace(/\s/g, ' '), /Осталось 62 ГБ из 100 ГБ.*Трафик обновится.*Сайт провайдера/); await shot('c2-off'); step('подписка добавлена, остаток и срок видны')
  // Раньше до самого конца подбора у всех строк стояло «не проверен».
  await page.click('text=Найти лучший'); await has('.progress', 'минуту', 60_000); await page.waitForTimeout(800); assert.equal(await page.locator('.row', { hasText: 'не проверен' }).count(), 0); assert.equal(await page.locator('.row .ms small').count(), 4); await shot('c4-live'); await page.click('text=Остановить'); await page.waitForSelector('.progress', { state: 'detached' }); assert.equal(await page.locator('.row .ms small').count(), 4); step('результаты видны прямо во время проверки и остаются после остановки')
  await page.click('.main'); await has('.status', 'Подключено'); await has('.live', 'Нидерланды'); await curl('/big'); await page.waitForTimeout(12_000); assert.match(await page.innerText('.live dl'), /средний \d+, макс\. \d+ мс[\s\S]*\d+ мс (почти )?(ровно|скачет)[\s\S]*↓ 20\sМБ/); await shot('c3-on'); await fits(); await shot('c3-on-dark', true); await page.setViewportSize({ width: 860, height: 600 }); await shot('c3-on-small'); await fits(); await page.setViewportSize({ width: 960, height: 680 }); assert.match(await curl(), /^198\.51\.100\.2/); step('подключение одной кнопкой')
  // Обновление подписки не должно рвать открытые соединения: пока серверы те же, ядро остаётся тем же.
  const cores = () => new Promise<string>((r) => execFile('pgrep', ['-f', 'tonnel-core run'], (_e, o) => r(o)))
  const before = await cores(); assert.ok(before)
  await world('/plan?used=93&days=6'); await page.click('[aria-label="Обновить подписку"]'); await has('.plan', 'ещё 6 дней'); await page.waitForTimeout(1500); assert.equal(await cores(), before); assert.equal(await page.locator('.plan span.warn').count(), 2); await shot('c3-plan-low'); await shot('c3-plan-low-dark', true); step('подписка обновлена при включённом VPN, подключение не прервалось')
  await page.click('text=Найти лучший');
  await has('.progress', 'минуту', 60_000); assert.equal(await page.locator('.row .ms small').count(), 4); await page.waitForTimeout(1500); await shot('c4-search'); await page.waitForSelector('.note.good', { timeout: 60_000 }); await shot('c5-found'); assert.equal(await page.locator('.bars').count(), 4, (await page.locator('.row').evaluateAll((l) => l.map((x) => (x as HTMLElement).innerText + ' | ' + (x as HTMLElement).title))).join('\n')); step('подбор не прервал подключение')
  const other = page.locator('.row:not(.active)').last(); const name = await other.locator('.name').innerText(); await other.click(); await has('.status', name); assert.match(await page.locator('.row.active').innerText(), /Включён/); step(`смена сервера щелчком: ${name}`)
  await page.keyboard.press('Escape'); await page.click('.event'); await page.waitForSelector('dialog[open]'); await shot('c6-log'); await page.keyboard.press('Escape')
  await page.click('[aria-label="Настройки"]'); await page.waitForSelector('dialog[open]'); await shot('c7-settings'); await shot('c7-settings-dark', true); await page.keyboard.press('Escape')
  const i = info.servers.indexOf(await curl()); await world(`/kill?i=${i}`); await page.waitForFunction((n) => !document.querySelector('.status')?.textContent?.includes(n), name, { timeout: 30_000 }); await has('.status', 'Подключено'); await page.waitForTimeout(3000); await shot('c8-switched'); step('автопереключение видно в окне')
  await page.click('.main'); await has('.status', 'VPN выключен'); assert.equal(mac().services[0].proxy.secureweb.on, false); step('отключение вернуло настройки')
  const split = () => page.innerText('.what small')
  await page.click('.what'); await page.waitForSelector('dialog[open]'); await shot('s1-proxy')
  await page.fill('[aria-label="Адрес сайта"]', 'чепуха'); await page.keyboard.press('Enter'); await page.waitForSelector('.split .wrong'); await shot('s2-wrong')
  await page.fill('[aria-label="Адрес сайта"]', 'https://www.lavka.ru/каталог'); await page.keyboard.press('Enter'); await page.waitForSelector('.rules >> text=lavka.ru')
  await page.click('text=Включить этот режим'); await page.waitForSelector('.apps >> text=Telegram'); assert.equal(await page.locator('.apps li').count(), 10); await shot('s3-apps')
  assert.equal(await page.evaluate(() => { const b = document.querySelector('dialog .body')!.getBoundingClientRect().right - 20; return [...document.querySelectorAll('.split *')].filter((e) => e.getBoundingClientRect().right > b + 1).length }), 0, 'что-то вылезает за край окна')
  await page.selectOption('[aria-label="Как работает Steam"]', 'direct'); await page.selectOption('[aria-label="Как работает Safari"]', 'vpn'); await has('.split', 'Правило для Safari'); await page.waitForTimeout(300)
  await shot('s4-chosen'); await shot('s4-chosen-dark', true); await page.keyboard.press('Escape'); await page.waitForTimeout(200); assert.equal(await split(), 'Всё, кроме выбранного'); await shot('s5-panel')
  await page.click('.what'); await page.waitForSelector('.apps >> text=Telegram'); assert.match(await page.locator('.apps li').first().innerText(), /Safari/, 'выбранные стоят сверху')
  await page.fill('[aria-label="Найти программу"]', 'теле'); await page.waitForSelector('text=Ничего не нашлось'); await page.fill('[aria-label="Найти программу"]', 'teleg'); assert.equal(await page.locator('.apps li').count(), 1); await page.fill('[aria-label="Найти программу"]', '')
  await page.selectOption('[aria-label="Как работает Safari"]', ''); await page.click('text=Только выбранное'); await has('.split .note', 'не пойдёт ничего'); await shot('s6-nothing', true)
  await page.click('.split >> text=Всё, кроме выбранного'); await page.waitForSelector('.split .note', { state: 'detached' }); await page.keyboard.press('Escape'); step('сайты и программы выбираются в окне')
  await page.click('.modes >> text=Весь трафик и игры'); await page.click('.main'); await has('.status', 'Подключено'); await page.waitForTimeout(2500); await shot('c9-tun'); step('режим «весь трафик»')
  await page.click('.inline'); await page.waitForSelector('.apps >> text=Telegram'); await page.selectOption('[aria-label="Как работает Telegram"]', 'direct'); await has('.split .note', 'macOS снова спросит пароль'); await shot('s7-reconnect')
  await page.setViewportSize({ width: 780, height: 600 }); await shot('s8-small'); await page.setViewportSize({ width: 960, height: 680 })
  await page.click('text=Переподключить'); await page.waitForSelector('dialog[open]', { state: 'detached' }); await has('.status', 'Подключаюсь'); await has('.status', 'Подключено'); await page.click('.inline'); await page.waitForSelector('.apps >> text=Telegram'); assert.equal(await page.locator('.split .note').count(), 0); await page.keyboard.press('Escape'); step('новый выбор программ подействовал после переподключения')
  await world('/internet-off'); await has('.status', 'Нет интернета'); await shot('c10-offline'); await world('/internet-on'); await has('.status', 'Подключено'); step('пропавший интернет вернулся')
  await page.setViewportSize({ width: 780, height: 600 }); await page.waitForTimeout(12_000); await shot('c11-small'); await fits(); const over = await page.evaluate(() => [document.documentElement.scrollWidth > innerWidth, document.querySelector('.panel')!.scrollHeight - document.querySelector('.panel')!.clientHeight]); console.log('  переполнение', over)
  await page.setViewportSize({ width: 960, height: 680 }); assert.ok(existsSync(box))
  // Обновление лежит в «репозитории»: сначала там пусто, потом появляется новая версия.
  const settings = async () => { await page.click('[aria-label="Настройки"]'); await page.waitForSelector('dialog[open]'); await page.click('text=Проверить обновления') }
  await settings(); await has('.version small', 'Репозиторий с обновлениями пуст'); await shot('c12-none'); await page.keyboard.press('Escape'); await world('/clear')
  await fetch('http://192.168.77.1:9999/publish?v=9.0.0', { method: 'POST', body: new Uint8Array(updateFile), headers: { connection: 'close' } }); await settings(); await page.waitForSelector('.update'); assert.equal(await page.locator('dialog[open]').count(), 0); assert.deepEqual(readdirSync(box), ['Tonnel-9.0.0.tonnelupdate'])
  const asked = (await world('/log')).site.filter((r: any) => r.host === 'updates.test'); assert.deepEqual(asked.map((r: any) => r.path), ['/repo/latest.json', '/repo/Tonnel-9.0.0.tonnelupdate']); assert.ok(asked.every((r: any) => info.servers.includes(r.ip)), JSON.stringify(asked)); step('обновление найдено в сети и скачано через VPN'); await shot('c12-update'); await shot('c12-update-dark', true)
  assert.deepEqual(errors, [])
  writeFileSync('/var/tmp/fakemac/mark', path.join(profile, 'started')); const gone = new Promise((r) => ui.child.once('exit', r)); await page.click('.update button').catch(() => {}); await gone; step('приложение закрылось для обновления')
} catch (e) { await shot('cX-fail'); console.error(e, errors, ui.output().slice(-1500)); process.exitCode = 1 } finally { await world('/internet-on'); await ui.quit().catch(() => {}) }
await new Promise((r) => setTimeout(r, 1500))
const ps = await new Promise<string>((r) => execFile('ps', ['-eo', 'args'], (_e, o) => r(o)))
assert.deepEqual(ps.split('\n').filter((l) => /tonnel-core run/.test(l) && !/linux-x64/.test(l)), []); assert.deepEqual(mac().services[0].dns, []); step('выход при включённом VPN всё за собой убрал')
if (!process.exitCode) {
  for (let i = 0; i < 50 && !readFileSync('/var/tmp/fakemac/opened', 'utf8'); i++) await new Promise((r) => setTimeout(r, 200))
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal(readFileSync('/var/tmp/fakemac/opened', 'utf8').trim(), target); assert.equal(readFileSync(path.join(target, 'Contents/app.asar'), 'utf8'), 'новое'); assert.deepEqual(readdirSync(path.dirname(target)), ['Tonnel.app']); assert.deepEqual(readdirSync(box), []); step('новая версия на месте, прежняя убрана')
  // Второй запуск с тем же профилем играет роль новой версии.
  const note = path.join(profile, 'update.json'), u = JSON.parse(readFileSync(note, 'utf8')); assert.equal(u.resume, true); u.to = JSON.parse(readFileSync('package.json', 'utf8')).version; writeFileSync(note, JSON.stringify(u))
  const next = await launch(test, app, args, { profile }); await next.page.waitForFunction(() => document.querySelector('.status')?.textContent?.includes('Подключено'), null, { timeout: 30_000 }); assert.match(await next.page.innerText('.note.good'), /Обновлено до версии/); assert.equal(await next.page.locator('.row').count(), 4); await next.page.screenshot({ path: path.join(shots, 'c13-after.png') }); step('после обновления подписка на месте и VPN включился сам')
  await next.quit(); next.cleanup()
}
ui.cleanup()
process.exit()
