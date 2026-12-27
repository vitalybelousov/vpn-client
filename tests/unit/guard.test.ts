import assert from 'node:assert/strict'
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
