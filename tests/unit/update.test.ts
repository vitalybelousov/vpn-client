import { spawn } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { newer, openUpdate, packUpdate, sha256, UpdateError, type FileEntry } from '../../src/main/update/format.ts'
import { relaunchScript, replaceApp } from '../../src/main/update/install.ts'
import { Updater } from '../../src/main/update/updater.ts'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
let dir: string
let app: string
const read = (p: string) => fs.readFileSync(path.join(app, p), 'utf8')

const OLD: Record<string, string> = { 'Contents/MacOS/Tonnel': 'старый запуск', 'Contents/Resources/app.asar': 'старый код', 'Contents/Frameworks/E.framework/Versions/A/E': 'большой движок', 'Contents/Resources/лишний.txt': 'x' }
const NEW: Record<string, string> = { 'Contents/MacOS/Tonnel': 'новый запуск', 'Contents/Resources/app.asar': 'новый код', 'Contents/Frameworks/E.framework/Versions/A/E': 'большой движок', 'Contents/Resources/ещё.txt': 'y' }

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "обновление 'x' "))
  app = path.join(dir, 'Программы', 'Tonnel.app')
  for (const [p, t] of Object.entries(OLD)) {
    fs.mkdirSync(path.dirname(path.join(app, p)), { recursive: true })
    fs.writeFileSync(path.join(app, p), t)
  }
  fs.symlinkSync('A', path.join(app, 'Contents/Frameworks/E.framework/Versions/Current'))
})
afterEach(() => {
  fs.chmodSync(path.dirname(app), 0o755)
  fs.rmSync(dir, { recursive: true, force: true })
})

function update(version = '0.1.2', files = NEW, extra: FileEntry[] = [], baseline = Object.values(OLD), k = privateKey) {
  const entries: FileEntry[] = Object.entries(files).map(([p, t]) => ({ path: p, mode: p.includes('MacOS') ? 0o755 : 0o644, sha256: sha256(Buffer.from(t)), size: Buffer.byteLength(t) }))
  entries.push({ path: 'Contents/Frameworks/E.framework/Versions/Current', link: 'A' }, { path: 'Contents/Resources/ru.lproj', dir: true }, ...extra)
  return packUpdate({ version, notes: ['что нового'], files: entries }, Object.values(files).filter((t) => !baseline.includes(t)).map((t) => Buffer.from(t)), k)
}

test('новая версия собирается из обновления и прежних файлов, лишнее исчезает', () => {
  const s = replaceApp(fs, app, openUpdate(update(), key))
  for (const [p, t] of Object.entries(NEW)) expect(read(p)).toBe(t)
  expect(fs.existsSync(path.join(app, 'Contents/Resources/лишний.txt'))).toBe(false)
  expect(fs.readdirSync(path.join(app, 'Contents/Resources/ru.lproj'))).toEqual([])
  expect(fs.readlinkSync(path.join(app, 'Contents/Frameworks/E.framework/Versions/Current'))).toBe('A')
  expect(fs.statSync(path.join(app, 'Contents/MacOS/Tonnel')).mode & 0o777).toBe(0o755)
  expect(fs.readFileSync(path.join(s.old, 'Contents/Resources/app.asar'), 'utf8')).toBe('старый код')
})

test('чужая подпись, правка в любом месте и обрезанный файл отклоняются', () => {
  const good = update()
  expect(() => openUpdate(update('0.1.2', NEW, [], [], generateKeyPairSync('ed25519').privateKey), key)).toThrow(/Подпись/)
  expect(() => openUpdate(good.subarray(0, good.length - 3), key)).toThrow(/не полностью/)
  expect(() => openUpdate(Buffer.from('PK мусор'), key)).toThrow(/не обновление/)
  for (const at of [40, good.length - 5]) {
    const bad = Buffer.from(good)
    bad[at]! ^= 1
    expect(() => replaceApp(fs, app, openUpdate(bad, key))).toThrow(UpdateError)
  }
  expect(read('Contents/Resources/app.asar')).toBe('старый код')
  expect(fs.readdirSync(path.dirname(app))).toEqual(['Tonnel.app'])
})

test('путь или ссылка наружу и неподходящая прежняя версия ничего не меняют', () => {
  const h = sha256(Buffer.from('новый код'))
  for (const extra of [{ path: '../вне', mode: 0o644, sha256: h, size: 1 }, { path: '/tmp/вне', mode: 0o644, sha256: h, size: 1 }, { path: 'Contents/x', link: '../../../вне' }] as FileEntry[]) {
    expect(() => replaceApp(fs, app, openUpdate(update('0.1.2', NEW, [extra]), key))).toThrow(/неверный путь/)
  }
  fs.writeFileSync(path.join(app, 'Contents/Frameworks/E.framework/Versions/A/E'), 'другой движок')
  expect(() => replaceApp(fs, app, openUpdate(update(), key))).toThrow(/не подходит/)
  expect(read('Contents/Resources/app.asar')).toBe('старый код')
  expect(fs.readdirSync(path.dirname(app))).toEqual(['Tonnel.app'])
})

test('папка обновлений: недокачанный файл ждёт, берётся самая новая версия, старые удаляются', async () => {
  const box = path.join(dir, 'Tonnel')
  let changes = 0
  const u = new Updater({ dir: box, app, version: '0.1.1', key, fs, onChange: () => changes++ })
  u.start()
  expect(u.view()).toBeNull()
  const full = update('0.1.3')
  fs.writeFileSync(path.join(box, 'a.tonnelupdate'), full.subarray(0, 300))
  u.scan()
  expect(u.view()).toBeNull()
  fs.writeFileSync(path.join(box, 'a.tonnelupdate'), full)
  fs.writeFileSync(path.join(box, 'b.tonnelupdate'), update('0.1.2'))
  fs.writeFileSync(path.join(box, 'c.tonnelupdate'), update('0.1.0'))
  u.scan()
  expect(u.view()).toMatchObject({ version: '0.1.3', notes: ['что нового'], error: null })
  expect(changes).toBe(1)
  expect(fs.readdirSync(box).sort()).toEqual(['a.tonnelupdate', 'b.tonnelupdate'])
  expect(await u.install()).toMatchObject({ app, version: '0.1.3' })
  expect(read('Contents/Resources/app.asar')).toBe('новый код')
  u.stop()
  expect(newer('0.10.0', '0.9.9')).toBe(true)
  expect(newer('0.1.1', '0.1.1')).toBe(false)
  const same = path.join(dir, 'same.tonnelupdate')
  fs.writeFileSync(same, update('0.1.1'))
  expect(u.open(same)).toBe(false)
  expect(u.view()!.error).toMatch(/уже установлена/)
  // Браузер мог сохранить файл под другим именем, а человек — выбрать не тот.
  const renamed = path.join(dir, 'Tonnel-0.1.3.bin')
  fs.writeFileSync(renamed, update('0.1.3'))
  expect(u.open(renamed)).toBe(true)
  const photo = path.join(dir, 'фото.png')
  fs.writeFileSync(photo, 'не то')
  expect(u.open(photo)).toBe(false)
  expect(u.view()!.error).toBe('Это не обновление Тоннеля')
})

/** Подставная команда open: пишет, что открыла, и, если версия «живая», ставит метку запуска. */
async function relaunch(alive: boolean) {
  const mark = path.join(dir, 'started')
  const log = path.join(dir, 'open.log')
  const fake = path.join(dir, 'open')
  fs.writeFileSync(fake, `#!/bin/sh\ncat "$1/Contents/Resources/app.asar" >> '${log.replaceAll("'", `'\\''`)}'; echo >> '${log.replaceAll("'", `'\\''`)}'\n${alive ? `touch '${mark.replaceAll("'", `'\\''`)}'` : ':'}\n`, { mode: 0o755 })
  fs.writeFileSync(mark, 'от прежней версии')
  const s = replaceApp(fs, app, openUpdate(update(), key))
  const owner = spawn('sleep', ['0.6'])
  const q = `'${fake.replaceAll("'", `'\\''`)}'`
  const script = relaunchScript(s, owner.pid!, mark).replaceAll('/usr/bin/open', q).replace('-lt 100', '-lt 4')
  const t = Date.now()
  await new Promise((r) => spawn('/bin/sh', ['-c', script]).once('exit', r))
  expect(Date.now() - t).toBeGreaterThan(500)
  return { opened: fs.readFileSync(log, 'utf8').trim().split('\n'), left: fs.readdirSync(path.dirname(app)) }
}

test('после перезапуска прежняя версия удаляется, а если новая не ожила, возвращается', async () => {
  expect(await relaunch(true)).toEqual({ opened: ['новый код'], left: ['Tonnel.app'] })
  expect(read('Contents/Resources/app.asar')).toBe('новый код')
})

test('новая версия не запустилась: прежняя возвращается на место', async () => {
  expect(await relaunch(false)).toEqual({ opened: ['новый код', 'старый код'], left: ['Tonnel.app'] })
  expect(read('Contents/Resources/app.asar')).toBe('старый код')
})
