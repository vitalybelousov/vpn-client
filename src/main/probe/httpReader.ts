export interface HttpResult {
  status: number
  keepAlive: boolean
}

const MAX_HEAD = 32 * 1024
const MAX_BODY = 256 * 1024

/** Минимальный разбор ответа HTTP/1.1 на готовом соединении: статус, конец тела, можно ли переиспользовать канал. */
export class HttpResponseReader {
  #buf: Buffer = Buffer.alloc(0)
  #head: { status: number; keepAlive: boolean; length: number | null; chunked: boolean } | null = null
  #body = 0

  push(chunk: Buffer): HttpResult | 'more' | 'bad' {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk
    while (!this.#head) {
      const end = this.#buf.indexOf('\r\n\r\n')
      if (end < 0) return this.#buf.length > MAX_HEAD ? 'bad' : 'more'
      const lines = this.#buf.toString('latin1', 0, end).split('\r\n')
      this.#buf = this.#buf.subarray(end + 4)
      const m = /^HTTP\/1\.([01]) (\d{3})/.exec(lines[0]!)
      if (!m) return 'bad'
      const status = Number(m[2])
      if (status >= 100 && status < 200) continue
      const h = new Map<string, string>()
      for (const l of lines.slice(1)) {
        const i = l.indexOf(':')
        if (i > 0) h.set(l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim().toLowerCase())
      }
      const connection = h.get('connection') ?? ''
      const keepAlive = m[1] === '1' ? !connection.includes('close') : connection.includes('keep-alive')
      const noBody = status === 204 || status === 304
      const chunked = !noBody && (h.get('transfer-encoding') ?? '').includes('chunked')
      const lengthText = h.get('content-length')
      const length = noBody ? 0 : lengthText !== undefined ? Number(lengthText) : null
      if (length !== null && (!Number.isSafeInteger(length) || length < 0)) return 'bad'
      this.#head = { status, keepAlive, length, chunked }
    }
    const head = this.#head
    const done = (): HttpResult => ({ status: head.status, keepAlive: head.keepAlive && this.#buf.length === 0 })

    if (head.chunked) {
      for (;;) {
        const eol = this.#buf.indexOf('\r\n')
        if (eol < 0) return this.#buf.length > 1024 ? 'bad' : 'more'
        const size = parseInt(this.#buf.toString('latin1', 0, eol), 16)
        if (!Number.isFinite(size) || size < 0) return 'bad'
        if (size === 0) {
          // Трейлеры не используем, но дочитываем до пустой строки.
          if (this.#buf.subarray(eol, eol + 4).equals(Buffer.from('\r\n\r\n'))) {
            this.#buf = this.#buf.subarray(eol + 4)
            return done()
          }
          const end = this.#buf.indexOf('\r\n\r\n', eol + 2)
          if (end < 0) return 'more'
          this.#buf = this.#buf.subarray(end + 4)
          return done()
        }
        if (this.#body + size > MAX_BODY) return 'bad'
        if (this.#buf.length < eol + 2 + size + 2) return 'more'
        this.#body += size
        this.#buf = this.#buf.subarray(eol + 2 + size + 2)
      }
    }
    if (head.length === null) {
      // Тело до закрытия соединения: ответ получен, но канал повторно не использовать.
      return { status: head.status, keepAlive: false }
    }
    if (head.length > MAX_BODY) return 'bad'
    if (this.#buf.length < head.length) return 'more'
    this.#buf = this.#buf.subarray(head.length)
    return done()
  }
}
