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
for (const n of ['Telegram', 'Safari', 'Steam', 'Google Chrome', 'ChatGPT', 'Заметки', 'Календарь', 'Claude', 'Почта', 'Очень длинное название программы для проверки ширины строки в окне']) mkdirSync(path.join(programs, `${n}.app`), { recursive: true })
const test = { appDirs: [programs], update: { dir: box, app: target, key: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), url: 'https://updates.test/repo/' }, core: '/var/tmp/fakemac/core/tonnel-core', ca: [info.ca], probeUrl: 'https://probe.test/generate_204', internetUrl: 'https://198.51.100.10/', whoamiUrl: 'https://whoami.test/cdn-cgi/trace', speedUrl: 'https://speed.test/', upstreamDns: ['tcp://198.51.100.53'], finalMs: 6000, adviceMs: 60_000, timing: { intervalMs: 250 } }
const ui = await launch(test, app, args, { profile })
const { page } = ui
const errors: string[] = []
page.on('pageerror', (e) => errors.push(e.message))
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()))
const shot = async (n: string, dark = false) => { await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' }); await page.waitForTimeout(150); await page.screenshot({ path: path.join(shots, `${n}.png`) }) }
const has = (sel: string, text: string, timeout = 30_000) => page.waitForFunction(([s, t]) => document.querySelector(s!)?.textContent?.includes(t!), [sel, text], { timeout })
/** Строкам о подключении хватает места: ничего не обрезано и не прокручивается. */
const fits = async () => assert.equal(await page.evaluate(() => { return Math.max(...['.panel', '.live'].map((s) => { const l = document.querySelector(s)!; return l.scrollHeight - l.clientHeight })) }), 0, 'строки о подключении не помещаются')
const fitsPanel = async () => assert.equal(await page.evaluate(() => { const l = document.querySelector('.panel')!; return l.scrollHeight - l.clientHeight }), 0, 'левая часть окна не помещается')
// Окошко из строки меню. Значка на стенде нет, поэтому вместо щелчка по нему сигнал.
const popup = async () => { for (let i = 0; i < 50; i++) { const p = ui.browser.contexts().flatMap((c) => c.pages()).find((x) => x.url().endsWith('/popup.html')); if (p) return p; await new Promise((r) => setTimeout(r, 200)) } throw new Error('окошко не создано') }
const pop = await popup()
pop.on('pageerror', (e) => errors.push(e.message))
await pop.waitForSelector('main', { state: 'attached' })
const popCdp = await pop.context().newCDPSession(pop)
const visible = () => pop.evaluate(() => document.querySelector('main')!.dataset.open === 'true')
const toggle = async (on: boolean) => { if ((await visible()) !== on) ui.child.kill('SIGUSR2'); await pop.waitForFunction((v) => document.querySelector('main')!.dataset.open === String(v), on, { timeout: 5000, polling: 100 }) }
// В скрытом окне кадров нет, поэтому ждём по таймеру.
const hiddenPop = () => pop.waitForFunction(() => document.querySelector('main')!.dataset.open === 'false', null, { timeout: 5000, polling: 100 })
const popHas = (sel: string, text: string, timeout = 30_000) => pop.waitForFunction(([s, t]) => document.querySelector(s!)?.textContent?.includes(t!), [sel, text], { timeout, polling: 100 })
/** Снимок и проверка, что окошко ровно по высоте содержимого и ничего не обрезано. */
const popShot = async (n: string) => {
  for (const dark of [false, true]) { await pop.emulateMedia({ colorScheme: dark ? 'dark' : 'light' }); await pop.waitForTimeout(200); const [width, height] = await pop.evaluate(() => [innerWidth, innerHeight]); const { data } = await popCdp.send('Page.captureScreenshot', { clip: { x: 0, y: 0, width: width!, height: height!, scale: 2 } }); writeFileSync(path.join(shots, `${n}${dark ? '-dark' : ''}.png`), Buffer.from(data, 'base64')) }
  assert.deepEqual(await pop.evaluate(() => [innerWidth, innerHeight - Math.ceil(document.querySelector('main')!.getBoundingClientRect().height), document.documentElement.scrollWidth - innerWidth]), [320, 0, 0], 'размер окошка не совпал с содержимым')
}
// Страну без VPN окно узнаёт по часовому поясу, на стенде его нет.
for (const s of [await page.context().newCDPSession(page), popCdp]) await s.send('Emulation.setTimezoneOverride', { timezoneId: 'Europe/Istanbul' })
const step = (t: string) => console.log(`✓ ${t}`)
try {
  await page.waitForSelector('.welcome'); await shot('c0-welcome')
  await toggle(true); await popHas('.main', 'Добавить подписку'); await popShot('p0-empty'); await pop.keyboard.press('Escape'); await hiddenPop(); step('окошко без подписки зовёт её добавить, Esc его закрывает')
  await page.fill('#source', 'happ://crypt5/AbCdEf'); await page.click('text=Добавить'); await page.waitForSelector('[role=alert]'); await shot('c1-error')
  await page.fill('#source', 'https://sub.test/sub'); await page.keyboard.press('Enter'); await page.waitForSelector('.row'); assert.equal(await page.locator('.row').count(), 4); await has('.plan', 'ещё 18 дней'); assert.match((await page.innerText('.plan')).replace(/\s/g, ' '), /Осталось 62 ГБ из 100 ГБ.*Трафик обновится/); assert.equal(await page.locator('[aria-label^="Сайт провайдера"]').count(), 1); await has('.status', 'Сайты видят вас из: 🇹🇷\u00a0Турция'); assert.equal(await page.locator('.planet-off .here').count(), 1); await shot('c2-off'); step('подписка добавлена, остаток и срок видны')
  // Раньше до самого конца подбора у всех строк стояло «не проверен».
  await page.click('text=Найти лучший'); await has('.progress', 'минуту', 60_000); await page.waitForTimeout(800); assert.equal(await page.locator('.row', { hasText: 'не проверен' }).count(), 0); assert.equal(await page.locator('.row .ms small').count(), 4); await shot('c4-live'); await page.click('text=Остановить'); await page.waitForSelector('.progress', { state: 'detached' }); assert.equal(await page.locator('.row .ms small').count(), 4); step('результаты видны прямо во время проверки и остаются после остановки')
  await page.click('.main'); await has('.status', 'Подключено'); await has('.live', 'Нидерланды'); await curl('/big'); await page.waitForFunction(() => /\d+ мс (почти )?(ровно|скачет)/.test((document.querySelector('.live dl') as HTMLElement).innerText), null, { timeout: 60_000 }); assert.match(await page.innerText('.live dl'), /средний \d+, макс\. \d+ мс[\s\S]*\d+ мс (почти )?(ровно|скачет)[\s\S]*↓ 20\sМБ/); await shot('c3-on'); await fits(); await shot('c3-on-dark', true); await page.setViewportSize({ width: 860, height: 600 }); await shot('c3-on-small'); await fits(); await page.setViewportSize({ width: 960, height: 680 }); assert.match(await curl(), /^198\.51\.100\.2/); step('подключение одной кнопкой')
  // Замер скорости: ход, остановка, итог. В самом низком окне всё помещается.
  await page.click('.speed >> text=Измерить'); await has('.speed', 'Мбит/с'); await page.waitForTimeout(1500); await shot('v1-run'); await fits(); await page.click('.speed >> text=Остановить'); await page.waitForSelector('.speed >> text=Измерить')
  await page.click('.speed >> text=Измерить'); await has('.speed', 'Ещё раз', 40_000); assert.match(await page.innerText('.speed'), /↓ \d+ ↑ \d+ Мбит\/с/); await shot('v2-done'); await shot('v2-done-dark', true); await page.setViewportSize({ width: 860, height: 600 }); await shot('v2-done-small'); await fits(); await page.setViewportSize({ width: 960, height: 680 }); step('скорость измеряется через VPN')
  // То же самое из окошка в строке меню.
  await toggle(true); await popHas('.status', 'Подключено'); assert.equal(await pop.locator('.row').count(), 4); await popShot('p1-on')
  const quick = pop.locator('.row:not(.active)').last(), to = await quick.locator('.name').innerText(); await quick.click(); await popHas('.status', to); await popHas('.status', 'Подключено'); await has('.status', to); assert.equal(await visible(), true); step(`сервер сменён из окошка: ${to}`)
  await pop.click('.main'); await popHas('.status', 'VPN выключен'); await popHas('.main', 'Подключить лучший'); await has('.status', 'VPN выключен'); await popShot('p2-off'); assert.equal(mac().services[0].proxy.secureweb.on, false)
  await pop.click('.main'); await popHas('.status', 'Подключено'); await has('.live', 'Нидерланды'); step('окошко отключает и подключает')
  await pop.click('text=Найти лучший'); await popHas('.quick', 'Остановить'); await popShot('p3-search'); await pop.click('text=Остановить'); await popHas('.quick', 'Найти лучший'); await pop.click('text=Открыть окно'); await hiddenPop(); step('подбор запускается и останавливается из окошка, «Открыть окно» его закрывает')
  // Обновление подписки не должно рвать открытые соединения: пока серверы те же, ядро остаётся тем же.
  const cores = () => new Promise<string>((r) => execFile('pgrep', ['-f', 'tonnel-core run'], (_e, o) => r(o)))
  const before = await cores(); assert.ok(before)
  await world('/plan?used=93&days=6'); await page.click('[aria-label="Обновить подписку"]'); await has('.plan', 'ещё 6 дней'); await page.waitForTimeout(1500); assert.equal(await cores(), before); assert.equal(await page.locator('.plan span.warn').count(), 2); await shot('c3-plan-low'); await shot('c3-plan-low-dark', true); step('подписка обновлена при включённом VPN, подключение не прервалось')
  // Подписка побольше: под наблюдением пять серверов. Включённый начинает скакать, и окно предлагает замену.
  /** Строк бывает и больше: защита программ добавляет свою. Им тоже должно хватить места. */
  const extraLine = (on: boolean) => page.evaluate((v) => { const l = document.querySelector('.live dl')!; if (v) l.append(Object.assign(document.createElement('div'), { id: 'extra', innerHTML: '<dt>Защита</dt><dd>Claude и ChatGPT</dd>' })); else document.querySelector('#extra')!.remove() }, on)
  const size = (w: number, h: number) => page.setViewportSize({ width: w, height: h })
  await world('/plan?used=38&days=18'); await world('/more?on=1'); await page.click('[aria-label="Обновить подписку"]'); await page.waitForFunction(() => document.querySelectorAll('.row').length === 6); await page.click('.main'); await has('.status', 'VPN выключен'); await page.click('.main'); await page.waitForFunction(() => document.querySelectorAll('.group-top .row').length === 5); await page.waitForTimeout(3000); await shot('a1-five'); await fits(); await size(860, 600); await shot('a1-five-small'); await fits(); await extraLine(true); await fits(); await extraLine(false); await size(960, 680)
  // Запасной замолчал: его место занимает сервер из остальных, а сам он уходит вниз списка.
  const topNames = () => page.locator('.group-top .row .name').allInnerTexts(), first = await topNames(), lostName = first.slice(1).find((n) => /Германия|Финляндия|Швеция/.test(n))!, lostAt = ['Нидерланды', 'Германия', 'Финляндия', 'Швеция'].findIndex((n) => lostName.includes(n)), server = await page.innerText('.status p')
  await world(`/kill?i=${lostAt}`); await has('.group-top', 'молчит', 30_000); await shot('r1-silent'); await page.waitForFunction((n) => { const t = document.querySelector('.group-top')!.textContent!; return !t.includes(n!) && document.querySelectorAll('.group-top .spark.line').length === 5 }, lostName, { timeout: 120_000 }); assert.equal((await topNames()).length, 5); assert.equal(await page.innerText('.status p'), server); await has('.group-rest', 'не отвечает'); await page.click('.event'); await has('dialog[open]', `Запасной «${lostName}» не отвечает, вместо него`); await shot('r3-log'); await page.keyboard.press('Escape'); await page.waitForSelector('dialog[open]', { state: 'detached' }); await page.mouse.move(700, 660); await shot('r2-replaced'); await shot('r2-replaced-dark', true); await fits(); await world(`/start?i=${lostAt}`); step(`запасной замолчал и заменён: ${lostName}`)
  const was = await page.innerText('.status p'); const at = info.servers.indexOf(await curl()); await world(`/shake?i=${at}&on=1`); await page.waitForSelector('.offer', { timeout: 120_000 }); assert.match(await page.innerText('.offer'), /Сервер работает с перебоями. «.+» сейчас стабильнее/); assert.equal(await page.innerText('.status p'), was, 'переключились без спроса')
  await shot('a2-offer'); await shot('a2-offer-dark', true); await fits(); await size(860, 600); await shot('a2-offer-small'); await fits(); await extraLine(true); await fits(); await extraLine(false); await size(960, 680)
  await toggle(true); await popHas('.offer', 'сейчас стабильнее'); await popShot('p5-offer'); await toggle(false);
  await page.click('.offer .yes'); await page.waitForFunction((n) => !document.querySelector('.status p')?.textContent?.includes(n), was); await has('.status', 'Подключено'); assert.equal(await page.locator('.offer').count(), 0); step('сервер скачет: окно предложило замену, переключились по кнопке')
  await world(`/shake?i=${at}&on=0`)
  // Предложить могли и сервер, которого в обычной подписке нет. Возвращаемся на тот, который в ней останется.
  if (info.servers.indexOf(await curl()) > 3) { await page.click('.row:has-text("Германия")'); await has('.status', 'Германия'); await has('.status', 'Подключено') }
  await world('/more?on=0'); await page.click('[aria-label="Обновить подписку"]'); await page.waitForFunction(() => document.querySelectorAll('.row').length === 4)
  await page.click('text=Найти лучший');
  await has('.progress', 'минуту', 60_000); assert.equal(await page.locator('.row .ms small').count(), 4); await page.waitForTimeout(1500); await has('.group-main', 'Лучшие, проверяю минуту'); assert.equal(await page.locator('.group-top .row').count(), 1); await shot('c4-search'); await page.waitForSelector('.note.good', { timeout: 60_000 }); await shot('c5-found'); assert.equal(await page.locator('.spark.line').count(), 4, (await page.locator('.row').evaluateAll((l) => l.map((x) => (x as HTMLElement).innerText + ' | ' + (x as HTMLElement).title))).join('\n')); step('подбор не прервал подключение')
  // Серверов больше, чем мест в рамке: после подбора в ней пятёрка лучших, и у каждого есть оценка.
  await world('/more?on=1'); await page.click('[aria-label="Обновить подписку"]'); await page.waitForFunction(() => document.querySelectorAll('.row').length === 6); const stays = await page.innerText('.status p')
  await page.click('text=Найти лучший'); await page.waitForSelector('.progress'); await page.waitForSelector('.note.good', { timeout: 90_000 }); await page.waitForFunction(() => document.querySelectorAll('.group-top .row').length === 5 && document.querySelectorAll('.group-top .spark.line').length === 5, null, { timeout: 60_000 }); assert.equal(await page.innerText('.status p'), stays, 'подбор сменил сервер')
  assert.equal(await page.innerText('.live dd .dim >> nth=0'), await page.innerText('.row.active .steady'), 'слева и в списке разные оценки'); await shot('b1-top'); await shot('b1-top-dark', true); step('после подбора в рамке пятёрка лучших с оценками')
  await world('/more?on=0'); await page.click('[aria-label="Обновить подписку"]'); await page.waitForFunction(() => document.querySelectorAll('.row').length === 4); await page.waitForFunction(() => document.querySelectorAll('.group-top .row').length === 4)
  // Фильтры прячут строки, но не трогают подключение и запасные серверы.
  const pinned = await page.locator('.group-top .row').count(); assert.equal(pinned, 4); await world('/more?on=1'); await page.click('[aria-label="Обновить подписку"]'); await page.waitForFunction(() => document.querySelectorAll('.row').length === 6); const rest = page.locator('.group-rest .row')
  assert.match((await rest.allInnerTexts()).join(), /Швейцария/)
  await page.selectOption('[aria-label="Страна"]', 'Швейцария'); assert.deepEqual(await rest.locator('.name').allInnerTexts(), ['🇨🇭 Швейцария']); await has('.group-rest h3', '1 из 2'); assert.equal(await page.locator('.group-top .row').count(), pinned); await shot('f1-country'); await shot('f1-country-dark', true)
  await page.selectOption('[aria-label="Страна"]', ''); await page.click('text=Любая стабильность'); assert.equal(await page.locator('.menu input:checked').count(), 6); await page.hover('.opt >> nth=0'); await shot('f2-menu'); await shot('f2-menu-dark', true)
  await page.click('.opt:has-text("Неизвестно") label'); await has('.steadies > button', 'Ровно и ещё 4'); assert.equal(await rest.count(), 0); await page.hover('.opt >> nth=5'); await page.click('[aria-label="Только «Неизвестно»"]'); assert.equal(await rest.count(), 2); await page.click('[aria-label="Только «Ровно»"]'); await page.keyboard.press('Escape'); await page.waitForSelector('.menu', { state: 'detached' }); await has('.groups .empty', 'Среди остальных таких серверов нет'); await shot('f2-steady')
  await page.fill('[aria-label="Найти сервер"]', 'нет такого'); await page.click('text=Показать все'); assert.equal(await page.locator('.row').count(), 6); assert.equal(await page.locator('.group-top .row').count(), pinned); await has('.status', 'Подключено'); await size(860, 600); await shot('f3-small'); assert.equal(await page.evaluate(() => { const b = document.querySelector('.bar')!; return b.scrollWidth - b.clientWidth }), 0, 'полоса поиска не помещается'); await size(960, 680);
  await world('/more?on=0'); await page.click('[aria-label="Обновить подписку"]'); await page.waitForFunction(() => document.querySelectorAll('.row').length === 4); step('список фильтруется по стране и ровности, подключение не меняется')
  const other = page.locator('.row:not(.active)').last(); const name = await other.locator('.name').innerText(); await other.click(); await has('.status', name); assert.match(await page.locator('.row.active').innerText(), /Включён/); step(`смена сервера щелчком: ${name}`)
  // История: наведение, пропавший из подписки сервер, возврат к прежнему щелчком и поле, где окошко не должно вылезать.
  await page.waitForTimeout(500); await page.hover('.event'); await page.waitForSelector('.story'); assert.match(await page.locator('.used').first().innerText(), new RegExp(name)); assert.match(await page.locator('.used').first().innerText(), /Переключили вы/)
  const prior = page.locator('.used:not(:disabled):not(.none)').first(), priorName = await prior.locator('.name').innerText(); await prior.hover(); await shot('h1-history'); await shot('h1-history-dark', true); await size(860, 600); await page.hover('.event'); await page.waitForSelector('.story'); await shot('h1-history-small'); assert.ok(await page.evaluate(() => document.querySelector('.story')!.getBoundingClientRect().top >= 0)); await size(960, 680)
  await page.hover('.event'); await page.waitForSelector('.story'); await prior.click(); await has('.status', priorName); await has('.status', 'Подключено'); await page.waitForSelector('.story', { state: 'detached' }); await other.click(); await has('.status', name); await has('.status', 'Подключено'); step(`из истории вернулись на прежний сервер: ${priorName}`)
  await page.keyboard.press('Escape'); await page.click('.event'); await page.waitForSelector('dialog[open]'); await shot('c6-log'); await page.keyboard.press('Escape')
  await page.click('[aria-label="Настройки"]'); await page.waitForSelector('dialog[open]'); await shot('c7-settings'); await shot('c7-settings-dark', true); await page.keyboard.press('Escape')
  const i = info.servers.indexOf(await curl()); await world(`/kill?i=${i}`); await page.waitForFunction((n) => !document.querySelector('.status')?.textContent?.includes(n), name, { timeout: 30_000 }); await has('.status', 'Подключено'); await page.waitForTimeout(3000); assert.equal(await page.locator('.row .tag', { hasText: 'Был сбой' }).count() + await page.locator('.row[title*="Недавно подвёл"]').count() > 0, true); await shot('c8-switched'); await shot('c8-switched-dark', true); await page.hover('.event'); await page.waitForSelector('.story'); assert.match(await page.locator('.used.bad').first().innerText(), /Перестал отвечать/); await shot('h2-died'); await page.mouse.move(700, 660); step('автопереключение видно в окне')
  await page.click('.main'); await has('.status', 'VPN выключен'); assert.equal(mac().services[0].proxy.secureweb.on, false); step('отключение вернуло настройки')
  // Подбор, после которого VPN включается сам.
  await page.click('[aria-label="Ещё"]'); await has('.best .menu', 'VPN включится сам'); await shot('m1-menu'); await shot('m1-menu-dark', true); await page.keyboard.press('Escape'); await page.waitForSelector('.best .menu', { state: 'detached' }); assert.equal(await page.evaluate(() => document.activeElement!.getAttribute('aria-label')), 'Ещё')
  await page.click('[aria-label="Ещё"]'); await page.click('text=Найти лучший и подключиться'); await page.waitForSelector('.progress'); await has('.status', 'VPN выключен'); await has('.status', 'Подключено', 90_000); assert.ok((await page.innerText('.note.good')).includes(await page.innerText('.row.active .name'))); assert.equal(await page.locator('.note.good button').count(), 0); await page.waitForTimeout(2000); assert.equal(await page.locator('.planet-on .here').count(), 1); await shot('m2-found'); await page.click('.main'); await has('.status', 'VPN выключен'); step('подбор сам включил VPN через лучший сервер')
  await page.click('.speed >> text=Измерить'); await has('.speed', 'Мбит/с'); await page.waitForTimeout(1500); await shot('v3-off-run'); await has('.speed', 'Ещё раз', 40_000); await shot('v4-off-done'); await shot('v4-off-done-dark', true); await page.setViewportSize({ width: 860, height: 600 }); await shot('v4-off-small'); await fitsPanel()
  await world('/internet-off'); await page.click('.speed >> text=Ещё раз'); await has('.speed', 'Включите VPN и повторите', 40_000); await shot('v5-off-fail'); await fitsPanel(); await world('/internet-on'); await page.setViewportSize({ width: 960, height: 680 }); step('скорость измеряется без VPN, неудача объясняется')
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
  // Программа, которую нельзя выпускать без VPN.
  await page.click('.inline'); await page.waitForSelector('.apps >> text=Telegram'); await page.selectOption('[aria-label="Как работает Claude"]', 'guard'); await page.selectOption('[aria-label="Как работает ChatGPT"]', 'guard'); await has('.split', 'Claude и ChatGPT: только через VPN'); await page.locator('[aria-label="Как работает Telegram"]').scrollIntoViewIfNeeded(); await page.locator('.apps li', { hasText: 'ChatGPT' }).evaluate((e) => e.scrollIntoView({ block: 'center' })); await page.waitForTimeout(300); await shot('g1-choice'); await shot('g1-choice-dark', true)
  await page.click('text=Переподключить'); await page.waitForSelector('dialog[open]', { state: 'detached' }); await has('.live', 'Защита'); await has('.live', 'Claude и ChatGPT'); await page.waitForTimeout(2500); await shot('g2-on'); await fits(); await page.setViewportSize({ width: 860, height: 600 }); await fits(); await page.setViewportSize({ width: 960, height: 680 })
  await page.click('.main'); await has('.ask', 'защита снимется'); await shot('g3-ask'); await page.setViewportSize({ width: 860, height: 600 }); await shot('g3-ask-small'); await fits(); await page.setViewportSize({ width: 960, height: 680 }); await page.click('.ask >> text=Отмена'); assert.match(await page.innerText('.status'), /Подключено/); step('перед отключением окно предупреждает, что защита снимется')
  await toggle(true); await pop.click('.main'); await popHas('.ask', 'защита снимется'); await popShot('p4-ask'); await pop.click('.ask >> text=Отмена'); await popHas('.status', 'Подключено'); await toggle(false); step('окошко предупреждает о том же')
  // Пароль при переподключении не ввели: VPN нет, но защита осталась.
  writeFileSync('/var/tmp/fakemac/osascript', 'cancel'); await page.click('.inline'); await page.waitForSelector('.apps >> text=Steam'); await page.selectOption('[aria-label="Как работает Steam"]', ''); await page.click('text=Переподключить'); await has('.status', 'VPN прервался'); await has('.held', 'Claude и ChatGPT без интернета'); await shot('g4-held'); await shot('g4-held-dark', true); await page.setViewportSize({ width: 860, height: 600 }); await shot('g4-held-small'); await fitsPanel(); await page.setViewportSize({ width: 960, height: 680 })
  await toggle(true); await popHas('.status', 'VPN прервался'); await popHas('.main', 'Подключить снова'); await popShot('p5-held'); await toggle(false)
  writeFileSync('/var/tmp/fakemac/osascript', 'ok'); await page.click('text=Подключить снова'); await has('.status', 'Подключено'); await has('.live', 'Claude и ChatGPT'); step('защита пережила отказ от пароля, VPN вернулся одной кнопкой')
  writeFileSync('/var/tmp/fakemac/osascript', 'cancel'); await page.click('.inline'); await page.waitForSelector('.apps >> text=Steam'); await page.selectOption('[aria-label="Как работает Steam"]', 'direct'); await page.click('text=Переподключить'); await page.waitForSelector('.held'); await page.click('text=Снять защиту'); await has('.held', 'Показать настоящий адрес?'); await page.click('.held button'); await page.waitForSelector('.held', { state: 'detached' }); await has('.status', 'VPN выключен'); step('защита снимается вторым нажатием')
  writeFileSync('/var/tmp/fakemac/osascript', 'ok'); await page.click('.what'); await page.waitForSelector('.apps >> text=Telegram'); await page.selectOption('[aria-label="Как работает Claude"]', ''); await page.selectOption('[aria-label="Как работает ChatGPT"]', ''); await page.keyboard.press('Escape'); await page.click('.main'); await has('.status', 'Подключено')
  await world('/internet-off'); await has('.status', 'Нет интернета'); await shot('c10-offline'); await world('/internet-on'); await has('.status', 'Подключено'); step('пропавший интернет вернулся')
  for (let i = 0; i < 4; i++) await world(`/kill?i=${i}`)
  await has('.status', 'Ищу живой сервер'); await has('.live .trouble', 'нажмите «Отключить»'); await shot('c13-silent'); await shot('c13-silent-dark', true); await fits(); await page.setViewportSize({ width: 860, height: 600 }); await shot('c13-silent-small'); await toggle(true); await popHas('.trouble', 'нажмите «Отключить»'); await popShot('p6-silent'); await toggle(false); await fitsPanel(); await page.setViewportSize({ width: 960, height: 680 })
  for (let i = 0; i < 4; i++) await world(`/start?i=${i}`)
  await has('.status', 'Подключено', 90_000); assert.equal(await page.locator('.live .trouble').count(), 0); step('серверы молчат: окно подсказывает, как вернуть интернет')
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
