import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vitest'
import { Guard } from '../../src/main/mac/guard.ts'
import { q } from '../../src/main/mac/shell.ts'

/** Каталог, оставшийся после аварии. */
function crashed(restore: (dir: string) => string) {
  const data = mkdtempSync(path.join(os.tmpdir(), 'сторож '))
  const guard = new Guard(data)
  mkdirSync(guard.dir)
  writeFileSync(path.join(guard.dir, 'restore.sh'), restore(guard.dir))
  return { guard, data }
}

test('прежний сторож убрал каталог, пока приложение возвращало настройки', async () => {
  for (const code of [0, 1]) {
    const { guard, data } = crashed((dir) => `rm -rf ${q(dir)}\nexit ${code}\n`)
    assert.equal(await guard.disarm(), true)
    assert.equal(guard.dirty, false)
    rmSync(data, { recursive: true })
  }
})

test('сторож закрывает все наши ядра и не трогает чужие процессы', async () => {
  const data = mkdtempSync(path.join(os.tmpdir(), 'сторож '))
  const core = path.join(data, 'tonnel-core')
  writeFileSync(core, '#!/bin/sh\nsleep 60 & wait\n', { mode: 0o755 })
  // Приложение, которое сразу исчезает и оставляет сторожа одного.
  const run = (cmd: string) => spawn(cmd, cmd === 'sleep' ? ['60'] : [], { stdio: 'ignore' })
  const list = [run(core), run(core), run('sleep')]
  const gone = list.map((c) => new Promise((r) => c.once('exit', () => r(true))))
  const src = path.resolve('src/main/mac/guard.ts')
  execFileSync(process.execPath, ['--input-type=module', '-e', `const { Guard } = await import(${JSON.stringify(src)}); const g = new Guard(${JSON.stringify(data)}); g.arm(''); g.notePids(${list.map((c) => c.pid).join()})`])
  assert.deepEqual(await Promise.all(gone.slice(0, 2)), [true, true])
  assert.equal(list[2]!.exitCode ?? list[2]!.signalCode, null)
  list[2]!.kill()
  for (let i = 0; i < 20 && existsSync(path.join(data, 'session')); i++) await new Promise((r) => setTimeout(r, 100))
  rmSync(data, { recursive: true })
})

test('после аварии настройки возвращаются один раз, а при неудаче запись о них остаётся', async () => {
  const good = crashed((dir) => `echo x >> ${q(path.join(dir, '..', 'вернули'))}\n`)
  assert.equal(await good.guard.disarm(), true)
  assert.equal(good.guard.dirty, false)
  assert.equal(readFileSync(path.join(good.data, 'вернули'), 'utf8'), 'x\n')
  assert.ok(existsSync(path.join(good.guard.dir, 'done')))
  const bad = crashed(() => 'exit 1\n')
  assert.equal(await bad.guard.disarm(), false)
  assert.equal(bad.guard.dirty, true)
  for (const d of [good.data, bad.data]) rmSync(d, { recursive: true })
})
