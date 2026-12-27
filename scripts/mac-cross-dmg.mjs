// Собирает .dmg для macOS на Linux, где нет hdiutil и codesign.
// Нужны rcodesign (apple-codesign) и xorrisofs. На самом Mac используйте npm run dist:mac.
// Подпись локальная (ad-hoc): она нужна, чтобы Apple Silicon вообще запустил файл,
// но не подтверждает автора и не заменяет нотариальное заверение.
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, cpSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, symlinkSync, writeSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateSync } from 'node:zlib'

const version = JSON.parse(readFileSync('package.json', 'utf8')).version
const app = 'release/mac-arm64/Tonnel.app'
const out = `release/Tonnel-${version}-arm64.dmg`
const SECTOR = 512
const CHUNK = 512 // секторов в одном сжатом блоке

execFileSync('rcodesign', ['sign', app], { stdio: 'inherit' })

// Приложение выдаёт права администратора только ядру с записанной суммой. Подпись не должна была её изменить.
const sum = createHash('sha256').update(readFileSync(path.join(app, 'Contents/Resources/core/tonnel-core'))).digest('hex')
if (!readFileSync('dist/main/index.cjs', 'utf8').includes(sum)) throw new Error('Сумма ядра в приложении не совпала с файлом')

const tmp = mkdtempSync(path.join(os.tmpdir(), 'psdmg-'))
try {
  const root = path.join(tmp, 'root')
  cpSync(app, path.join(root, 'Tonnel.app'), { recursive: true, verbatimSymlinks: true })
  symlinkSync('/Applications', path.join(root, 'Applications'))
  const raw = path.join(tmp, 'raw.iso')
  // ISO 9660 с Rock Ridge macOS монтирует штатно: имена, права и симлинки сохраняются.
  execFileSync('xorrisofs', ['-quiet', '-D', '-l', '-V', 'Tonnel', '-no-pad', '-r', '-dir-mode', '0755', '-o', raw, root], { stdio: 'inherit' })
  compress(raw, out)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
console.log(`Готово: ${out}`)

/** Упаковывает сырой образ в UDIF со сжатием zlib (UDZO). */
function compress(src, dst) {
  const input = openSync(src, 'r')
  const output = openSync(dst, 'w')
  const size = fstatSync(input).size
  const sectors = Math.ceil(size / SECTOR)
  const chunks = []
  let pos = 0
  let rawCrc = 0
  let dataCrc = 0
  for (let s = 0; s < sectors; s += CHUNK) {
    const count = Math.min(CHUNK, sectors - s)
    const buf = Buffer.alloc(count * SECTOR)
    readSync(input, buf, 0, buf.length, s * SECTOR)
    rawCrc = crc32(buf, rawCrc)
    const z = deflateSync(buf, { level: 9 })
    const smaller = z.length < buf.length
    const data = smaller ? z : buf
    writeSync(output, data)
    dataCrc = crc32(data, dataCrc)
    chunks.push({ type: smaller ? 0x80000005 : 1, sector: s, count, offset: pos, length: data.length })
    pos += data.length
  }
  chunks.push({ type: 0xffffffff, sector: sectors, count: 0, offset: pos, length: 0 })

  const checksum = (buf, at, value) => {
    buf.writeUInt32BE(2, at)
    buf.writeUInt32BE(32, at + 4)
    buf.writeUInt32BE(value >>> 0, at + 8)
  }
  const mish = Buffer.alloc(204 + chunks.length * 40)
  mish.write('mish', 0)
  mish.writeUInt32BE(1, 4)
  mish.writeBigUInt64BE(0n, 8)
  mish.writeBigUInt64BE(BigInt(sectors), 16)
  mish.writeBigUInt64BE(0n, 24)
  mish.writeUInt32BE(CHUNK + 8, 32)
  mish.writeUInt32BE(0, 36)
  checksum(mish, 64, rawCrc)
  mish.writeUInt32BE(chunks.length, 200)
  chunks.forEach((c, i) => {
    const o = 204 + i * 40
    mish.writeUInt32BE(c.type, o)
    mish.writeBigUInt64BE(BigInt(c.sector), o + 8)
    mish.writeBigUInt64BE(BigInt(c.count), o + 16)
    mish.writeBigUInt64BE(BigInt(c.offset), o + 24)
    mish.writeBigUInt64BE(BigInt(c.length), o + 32)
  })
  const xml = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>resource-fork</key>
	<dict>
		<key>blkx</key>
		<array>
			<dict>
				<key>Attributes</key>
				<string>0x0050</string>
				<key>CFName</key>
				<string>whole disk (unknown partition : 0)</string>
				<key>Data</key>
				<data>${mish.toString('base64')}</data>
				<key>ID</key>
				<string>0</string>
				<key>Name</key>
				<string>whole disk (unknown partition : 0)</string>
			</dict>
		</array>
	</dict>
</dict>
</plist>
`)
  writeSync(output, xml)
  const koly = Buffer.alloc(512)
  koly.write('koly', 0)
  koly.writeUInt32BE(4, 4)
  koly.writeUInt32BE(512, 8)
  koly.writeUInt32BE(1, 12)
  koly.writeBigUInt64BE(BigInt(pos), 32)
  koly.writeUInt32BE(1, 56)
  koly.writeUInt32BE(1, 60)
  randomBytes(16).copy(koly, 64)
  checksum(koly, 80, dataCrc)
  koly.writeBigUInt64BE(BigInt(pos), 216)
  koly.writeBigUInt64BE(BigInt(xml.length), 224)
  const master = Buffer.alloc(4)
  master.writeUInt32BE(rawCrc >>> 0)
  checksum(koly, 352, crc32(master))
  koly.writeUInt32BE(1, 488)
  koly.writeBigUInt64BE(BigInt(sectors), 492)
  writeSync(output, koly)
  closeSync(input)
  closeSync(output)
}
