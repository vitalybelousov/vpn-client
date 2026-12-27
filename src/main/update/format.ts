import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'

/**
 * Файл обновления: подписанный перечень всей новой версии и только те файлы, которых нет в прежней.
 * Electron и ядро весят сотни мегабайт, но почти не меняются, поэтому берутся из установленного приложения.
 *
 *   метка | длина заголовка | заголовок JSON | подпись заголовка | сжатые файлы
 */
const MAGIC = Buffer.from('TONNELUPD1')
const SIGNATURE = 64
const MAX_HEADER = 4 << 20
const MAX_RAW = 1 << 30

export type FileEntry = { path: string; mode: number; sha256: string; size: number } | { path: string; link: string } | { path: string; dir: true }

export interface UpdateHeader {
  app: 'tonnel'
  version: string
  notes: string[]
  files: FileEntry[]
  /** Содержимое новых файлов подряд, в этом порядке. */
  parts: { sha256: string; size: number }[]
  payload: { sha256: string; size: number }
}

export class UpdateError extends Error {}

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex')

export function packUpdate(h: Omit<UpdateHeader, 'app' | 'payload' | 'parts'>, parts: Buffer[], key: KeyObject): Buffer {
  const payload = brotliCompressSync(Buffer.concat(parts), { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_LGWIN]: 22 } })
  const full: UpdateHeader = { app: 'tonnel', ...h, parts: parts.map((p) => ({ sha256: sha256(p), size: p.length })), payload: { sha256: sha256(payload), size: payload.length } }
  const header = Buffer.from(JSON.stringify(full))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(header.length)
  return Buffer.concat([MAGIC, length, header, sign(null, header, key), payload])
}

/** Читает и проверяет подпись. До проверки ни одному полю не верим. */
export function openUpdate(file: Buffer, publicKey: string): { header: UpdateHeader; payload: Buffer } {
  const at = MAGIC.length + 4
  if (file.length < at || !file.subarray(0, MAGIC.length).equals(MAGIC)) throw new UpdateError('Это не обновление Тоннеля')
  const size = file.readUInt32BE(MAGIC.length)
  if (size > MAX_HEADER || file.length < at + size + SIGNATURE) throw new UpdateError('Файл обновления скачан не полностью')
  const raw = file.subarray(at, at + size)
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' })
  if (!verify(null, raw, key, file.subarray(at + size, at + size + SIGNATURE))) throw new UpdateError('Подпись обновления не совпала. Такой файл устанавливать нельзя')
  const header = JSON.parse(raw.toString()) as UpdateHeader
  if (header.app !== 'tonnel' || !/^\d+\.\d+\.\d+$/.test(header.version)) throw new UpdateError('Это не обновление Тоннеля')
  const payload = file.subarray(at + size + SIGNATURE)
  if (payload.length !== header.payload.size) throw new UpdateError('Файл обновления скачан не полностью')
  return { header, payload }
}

export function unpackParts({ header, payload }: { header: UpdateHeader; payload: Buffer }): Map<string, Buffer> {
  if (sha256(payload) !== header.payload.sha256) throw new UpdateError('Файл обновления повреждён. Скачайте его ещё раз')
  const raw = brotliDecompressSync(payload, { maxOutputLength: MAX_RAW })
  const out = new Map<string, Buffer>()
  let at = 0
  for (const p of header.parts) {
    const b = raw.subarray(at, (at += p.size))
    if (sha256(b) !== p.sha256) throw new UpdateError('Файл обновления повреждён. Скачайте его ещё раз')
    out.set(p.sha256, b)
  }
  return out
}

export function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number))
  for (let i = 0; i < 3; i++) if (x![i] !== y![i]) return x![i]! > y![i]!
  return false
}
