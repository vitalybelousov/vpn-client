import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { Cipher } from '../store.ts'
import { run } from './shell.ts'

const TOOL = '/usr/bin/security'
const WHERE = ['-a', 'tonnel', '-s', 'Tonnel storage key']
const PREFIX = Buffer.from('T1')
const NOT_FOUND = 44

async function read(): Promise<Buffer | 'none' | null> {
  const r = await run(TOOL, ['find-generic-password', ...WHERE, '-w'], 60_000)
  const hex = r.stdout.trim()
  if (r.code === 0 && /^[0-9a-f]{64}$/.test(hex)) return Buffer.from(hex, 'hex')
  return r.code === NOT_FOUND ? 'none' : null
}

/** Ключ передаём через ввод, а не аргументом: список процессов видят все программы. */
function write(key: Buffer): Promise<void> {
  return new Promise((resolve) => {
    const p = spawn(TOOL, ['-i'], { stdio: ['pipe', 'ignore', 'ignore'], env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '/' } })
    p.on('error', () => resolve())
    p.on('close', () => resolve())
    p.stdin.on('error', () => {})
    p.stdin.end(`add-generic-password -U -a tonnel -s "Tonnel storage key" -w ${key.toString('hex')}\n`)
  })
}

/**
 * Шифрует подписку ключом из «Связки ключей». К ключу обращается системная утилита, а не само приложение:
 * сборка без сертификата Apple после каждого обновления выглядит для macOS новой программой,
 * и иначе система каждый раз спрашивала бы пароль.
 *
 * before — прежний способ шифрования. Им читаем старый файл один раз и сразу сохраняем по-новому.
 */
export async function keychainCipher(before: Cipher): Promise<Cipher> {
  let key = await read()
  if (key === 'none') {
    await write(randomBytes(32))
    key = await read()
  }
  if (!(key instanceof Buffer)) return before
  const secret = key
  return {
    available: () => true,
    outdated: (d) => !d.subarray(0, 2).equals(PREFIX),
    encrypt(text) {
      const iv = randomBytes(12)
      const c = createCipheriv('aes-256-gcm', secret, iv)
      const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
      return Buffer.concat([PREFIX, iv, c.getAuthTag(), body])
    },
    decrypt(d) {
      if (!d.subarray(0, 2).equals(PREFIX)) return before.decrypt(d)
      const c = createDecipheriv('aes-256-gcm', secret, d.subarray(2, 14))
      c.setAuthTag(d.subarray(14, 30))
      return Buffer.concat([c.update(d.subarray(30)), c.final()]).toString('utf8')
    },
  }
}
