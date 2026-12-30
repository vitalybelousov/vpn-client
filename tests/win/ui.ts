// Ставит готовый установщик и проходит путь пользователя в настоящем окне. Снимки в C:\tonnel-lab\shots.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { launch } from '../smoke/launch.ts'
import { LAB, ps, run, sleep, world } from './world.ts'

const shots = path.join(LAB, 'shots')
mkdirSync(shots, { recursive: true })
const step = (t: string) => console.log(`✓ ${t}`)
const setup = path.resolve('release', readdirSync('release').find((f) => /^Tonnel-.*-Windows\.exe$/.test(f))!)
assert.equal((await run(setup, ['/S'], 180_000)).code, 0)
const exe = path.join(process.env.LOCALAPPDATA!, 'Programs', 'tonnel', 'Tonnel.exe')
assert.ok(existsSync(exe), `нет ${exe}: ${readdirSync(path.join(process.env.LOCALAPPDATA!, 'Programs'))}`)
step(`установщик ${(readFileSync(setup).length / 1e6).toFixed(0)} МБ поставил приложение без прав администратора`)

/** Снимок всего экрана: рамка окна, панель задач и настоящие размеры. */
const screen = (n: string) => ps(`Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object Drawing.Bitmap $b.Width,$b.Height; [Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $i.Save('${path.join(shots, n)}.png')`)
const w = await world()
const ui = await launch({ ca: [], probeUrl: 'https://www.gstatic.com/generate_204', internetUrl: 'https://1.1.1.1/', whoamiUrl: 'https://www.cloudflare.com/cdn-cgi/trace', finalMs: 5000 }, exe)
const { page } = ui
const errors: string[] = []
page.on('pageerror', (e) => errors.push(e.message))
const shot = async (n: string, dark = false) => { await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' }); await page.waitForTimeout(250); await page.screenshot({ path: path.join(shots, `${n}.png`) }) }
const has = (sel: string, text: string, timeout = 60_000) => page.waitForFunction(([s, t]) => document.querySelector(s!)?.textContent?.includes(t!), [sel, text], { timeout })
try {
  await page.waitForSelector('.welcome'); await shot('0-начало'); await screen('экран-начало')
  await page.fill('#source', Buffer.from(w.servers.map((s) => s.link).join('\n')).toString('base64')); await page.keyboard.press('Enter'); await page.waitForFunction(() => document.querySelectorAll('.row').length === 2); await shot('1-выключено'); step('серверы добавлены')
  await page.click('.main'); await has('.status', 'Подключено'); await has('.status', 'Сайты видят вас из').catch(() => {}); await sleep(6000); await shot('2-подключено'); await shot('2-подключено-тёмная', true); await screen('экран-подключено'); step('подключение одной кнопкой')
  const pop = ui.browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().endsWith('/popup.html'))!
  assert.ok(pop, 'окошко не создано')
  // То же сообщение Windows присылает приложению, когда щёлкают по значку у часов.
  const click = () => ps(`Add-Type -Namespace T -Name W -MemberDefinition '[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string n); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'; $h=[T.W]::FindWindow('Electron_NotifyIconHostWindow',$null); if ($h -eq 0) { 'нет значка' } else { 1..5 | ForEach-Object { [void][T.W]::PostMessage($h,0x8001,$_,0x201) } }`)
  assert.equal(await click(), ''); await sleep(1500); await screen('экран-окошко'); assert.match(await pop.locator('body').innerText(), /Подключено[\s\S]*Отключить/); assert.equal(await pop.evaluate(() => document.visibilityState), 'visible', 'окошко не открылось'); step('щелчок по значку открывает окошко')
  await page.click('.main'); await has('.status', 'VPN выключен')
  await page.click('text=Весь трафик и игры'); await page.click('.main'); await has('.status', 'Подключено'); step('весь трафик включается')
  await page.click('dd button:has-text("весь трафик")'); await page.waitForFunction(() => document.querySelectorAll('.rules.apps li').length > 3, null, { timeout: 60_000 }); await sleep(500); await shot('3-программы'); console.log('   программы:', (await page.locator('.rules.apps .name').allInnerTexts()).join(', ').slice(0, 1500)); assert.ok(await page.locator('.rules.apps img').count(), 'значков нет'); step('программы со значками в списке')
  await page.keyboard.press('Escape'); await page.click('.main'); await has('.status', 'VPN выключен'); await page.click('[aria-label="Настройки"]').catch(() => {}); await sleep(300); await shot('4-настройки')
  assert.deepEqual(errors, [])
  await ui.quit(); step('приложение закрылось')
} catch (e) {
  console.log(ui.output()); await shot('ошибка').catch(() => {}); await screen('экран-ошибка').catch(() => {}); console.log(e); process.exitCode = 1
}
await w.stop()
// Хранилище снимков из рабочей среды не открывается, поэтому по просьбе печатаем их прямо в журнал.
if (process.env.PRINT_SHOTS) for (const f of readdirSync(shots)) console.log(`СНИМОК ${f} ${readFileSync(path.join(shots, f)).toString('base64')}`)
writeFileSync(path.join(shots, 'готово.txt'), '')
process.exit(process.exitCode ?? 0)
