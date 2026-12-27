import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'

const root = process.cwd()
let dir: string
const write = (f: string, v: unknown) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
  fs.writeFileSync(path.join(dir, f), typeof v === 'string' ? v : JSON.stringify(v))
}
const versions = (pkg: string, latest: string) => {
  write('package.json', { version: pkg, type: 'module' })
  write('package-lock.json', { version: pkg, packages: { '': { version: pkg } } })
  write('latest.json', { version: latest })
}
const plan = (...args: string[]) => {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts/release-plan.mjs'), ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } })
  return r.status === 0 ? r.stdout.trim() : r.stderr
}

beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'выпуск '))))
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

test('выпуск разрешён только с новой версией, одинаковой везде, и с описанием', () => {
  versions('1.0.0', '1.0.0')
  expect(plan()).toMatch(/^Репетиция/)
  expect(plan('--release')).toMatch(/нет файла/)
  // Версию выпустили другим путём, а описание осталось от прошлого выпуска.
  write('updates/release.json', { version: '0.9.0', notes: ['x'] })
  expect(plan()).toMatch(/^Репетиция/)
  expect(plan('--release')).toMatch(/не новее/)
  write('updates/release.json', { version: '1.0.1', notes: ['x'] })
  expect(plan()).toMatch(/должна быть версия 1\.0\.1/)
  versions('1.0.1', '1.0.0')
  expect(plan()).toMatch(/^Выпуск 1\.0\.1 после 1\.0\.0/)
  expect(plan('--release')).toMatch(/^Выпуск/)
  for (const notes of [[], [' '], undefined]) {
    write('updates/release.json', { version: '1.0.1', notes })
    expect(plan()).toMatch(/что нового/)
  }
  write('updates/release.json', { version: '1.0.1; rm', notes: ['x'] })
  expect(plan()).toMatch(/неверный номер/)
})

test('публикация кладёт новый файл поверх свежего main, оставляет прежний и не откатывает версию', () => {
  const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: 'pipe' })
  const publish = (v: string) => {
    write('release/latest.json', { version: v })
    write(`release/Tonnel-${v}.tonnelupdate`, `файл ${v}`)
    return spawnSync('bash', [path.join(root, 'scripts/publish-update.sh'), v], { cwd: dir, encoding: 'utf8' })
  }
  const remote = path.join(dir, 'remote.git'), other = path.join(dir, 'other')
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote)
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.name', 't'); git(dir, 'config', 'user.email', 't@t.test'); git(dir, 'config', 'commit.gpgsign', 'false')
  versions('1.0.2', '1.0.1')
  write('.gitignore', 'release\nremote.git\nother\n')
  write('Tonnel-1.0.0.tonnelupdate', 'старый'); write('Tonnel-1.0.1.tonnelupdate', 'прежний')
  write('src/main/update/format.ts', fs.readFileSync(path.join(root, 'src/main/update/format.ts'), 'utf8'))
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'начало'); git(dir, 'remote', 'add', 'origin', remote); git(dir, 'push', '-q', 'origin', 'main')
  // Пока шли проверки, в main приняли другую задачу.
  git(dir, 'clone', '-q', remote, other)
  fs.writeFileSync(path.join(other, 'задача.txt'), 'x')
  git(other, 'add', '.'); git(other, '-c', 'user.name=t', '-c', 'user.email=t@t.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'задача'); git(other, 'push', '-q', 'origin', 'main')

  const done = publish('1.0.2')
  expect(done.stderr).toBe('')
  expect(done.status).toBe(0)
  expect(git(remote, '-c', 'core.quotePath=false', 'ls-tree', '--name-only', 'main').split('\n').filter((n) => /Tonnel|задача/.test(n))).toEqual(['Tonnel-1.0.1.tonnelupdate', 'Tonnel-1.0.2.tonnelupdate', 'задача.txt'])
  expect(JSON.parse(git(remote, 'show', 'main:latest.json')).version).toBe('1.0.2')
  expect(git(remote, 'log', '-1', '--format=%s', 'main').trim()).toBe('Тоннель 1.0.2')
  const again = publish('1.0.2')
  expect(again.status).not.toBe(0)
  expect(again.stderr).toMatch(/не новее/)
})
