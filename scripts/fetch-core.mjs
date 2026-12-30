// Загружает закреплённую версию ядра из официального релиза и сверяет SHA-256.
// Использование: node scripts/fetch-core.mjs [win32-x64|darwin-arm64|linux-x64|all]
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { inflateRawSync } from 'node:zlib'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(path.join(root, 'core-manifest.json'), 'utf8'))
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/** Достаёт один файл из ZIP по центральному каталогу. Внешние утилиты не нужны. */
function unzipEntry(zip, name) {
  let eocd = zip.length - 22
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--
  if (eocd < 0) throw new Error('Повреждённый ZIP')
  const count = zip.readUInt16LE(eocd + 10)
  let p = zip.readUInt32LE(eocd + 16)
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(p + 10)
    const size = zip.readUInt32LE(p + 20)
    const nameLen = zip.readUInt16LE(p + 28)
    const extraLen = zip.readUInt16LE(p + 30)
    const commentLen = zip.readUInt16LE(p + 32)
    const offset = zip.readUInt32LE(p + 42)
    const entry = zip.toString('utf8', p + 46, p + 46 + nameLen)
    if (entry === name) {
      const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28)
      const data = zip.subarray(start, start + size)
      return method === 0 ? Buffer.from(data) : inflateRawSync(data)
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  throw new Error(`В архиве нет файла ${name}`)
}

async function download(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(180_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  } catch (error) {
    // Встроенный fetch не читает HTTPS_PROXY, а curl есть в Windows 11, macOS и Linux.
    const r = spawnSync('curl', ['-sfL', '--max-time', '300', url], { maxBuffer: 256 * 1024 * 1024 })
    if (r.status === 0 && r.stdout.length) return r.stdout
    throw new Error(`Не удалось загрузить ${url}: ${error.message}`)
  }
}

async function fetchTarget(key) {
  const target = manifest.targets[key]
  if (!target) throw new Error(`Нет ядра для платформы ${key}. Доступно: ${Object.keys(manifest.targets).join(', ')}`)
  const cacheDir = path.join(root, 'vendor', 'cache')
  const outDir = path.join(root, 'vendor', 'core', key)
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(outDir, { recursive: true })
  const cached = path.join(cacheDir, `${manifest.version}-${target.asset}`)
  let zip = existsSync(cached) ? readFileSync(cached) : null
  if (!zip || sha256(zip) !== target.sha256) {
    console.log(`Загружаю ${manifest.releaseBase}${target.asset}`)
    zip = await download(manifest.releaseBase + target.asset)
    const actual = sha256(zip)
    if (actual !== target.sha256) {
      throw new Error(`Контрольная сумма ${target.asset} не совпала.\n  ожидалось ${target.sha256}\n  получено  ${actual}`)
    }
    writeFileSync(cached, zip)
  }
  const out = path.join(outDir, target.output)
  writeFileSync(out, unzipEntry(zip, target.entry))
  chmodSync(out, 0o755)
  writeFileSync(path.join(outDir, 'LICENSE-Xray-core.txt'), unzipEntry(zip, 'LICENSE'))
  // Драйвер туннеля для Windows лежит в том же архиве, и сумма архива уже проверена.
  for (const name of target.extra ?? []) writeFileSync(path.join(outDir, name.startsWith('LICENSE') ? `${name}.txt` : name), unzipEntry(zip, name))
  console.log(`Ядро ${manifest.name} ${manifest.version} · ${key} · контрольная сумма верна`)
}

const arg = process.argv[2] ?? `${process.platform}-${process.arch}`
for (const key of arg === 'all' ? Object.keys(manifest.targets) : [arg]) await fetchTarget(key)
