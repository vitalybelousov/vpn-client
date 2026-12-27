/** Ждёт ms или отмену. Отмена не исключение: вызывающий сам проверяет signal. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const t = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** Общая частота запросов. Старты разнесены минимум на 1/rps, поэтому накопленного отставания пачкой не бывает. */
export class RateLimiter {
  #rps: number
  #next = 0
  #loweredAt = -Infinity

  constructor(rps: number) {
    this.#rps = rps
  }

  get rps() {
    return this.#rps
  }

  async acquire(signal: AbortSignal) {
    const now = performance.now()
    const at = Math.max(now, this.#next)
    this.#next = at + 1000 / this.#rps
    await sleep(at - now, signal)
  }

  /** Точка попросила сбавить темп. Не чаще раза в 5 секунд, чтобы один всплеск не обрушил частоту. */
  slowDown(factor: number, floor = 2): boolean {
    const now = performance.now()
    if (now - this.#loweredAt < 5000 || this.#rps <= floor) return false
    this.#loweredAt = now
    this.#rps = Math.max(floor, this.#rps * factor)
    return true
  }
}
