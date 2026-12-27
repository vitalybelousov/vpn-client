import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'

export type DeviceHeaders = Record<'x-hwid' | 'x-device-os' | 'x-ver-os' | 'x-device-model', string>

const OS_NAME: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

/**
 * Собственный номер этого приложения для подписок с лимитом устройств.
 * Номер случайный, к железу не привязан и появляется только с согласия пользователя.
 * Хранится на диске, чтобы каждый запуск не занимал в подписке новое место.
 */
export class DeviceRegistry {
  #file: string | null
  #osVersion: string
  #data: { id: string; known: string[] } | null = null

  constructor(file: string | null, osVersion = os.release()) {
    this.#file = file
    this.#osVersion = osVersion
    if (!file) return
    try {
      const d = JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown; known?: unknown }
      if (typeof d.id === 'string' && /^[A-Za-z0-9=-]{10,64}$/.test(d.id)) {
        this.#data = { id: d.id, known: Array.isArray(d.known) ? d.known.filter((k): k is string => typeof k === 'string') : [] }
      }
    } catch {
      // Приложение ещё нигде не регистрировали.
    }
  }

  /** Необратимый отпечаток: по нему нельзя восстановить адрес подписки. */
  #mark(id: string, url: string) {
    return createHash('sha256').update(`${id}|${url}`).digest('hex')
  }

  /** Заголовки, если пользователь уже зарегистрировал приложение в этой подписке. */
  known(url: string): DeviceHeaders | null {
    return this.#data?.known.includes(this.#mark(this.#data.id, url)) ? this.#headers(this.#data.id) : null
  }

  /** Заголовки для первой регистрации. Вызывать только по явному действию пользователя. */
  create(): DeviceHeaders {
    this.#data ??= { id: randomUUID(), known: [] }
    this.#save()
    return this.#headers(this.#data.id)
  }

  remember(url: string) {
    if (!this.#data) return
    const mark = this.#mark(this.#data.id, url)
    if (this.#data.known.includes(mark)) return
    this.#data.known = [...this.#data.known, mark].slice(-50)
    this.#save()
  }

  #headers(id: string): DeviceHeaders {
    // Называем себя своим именем: в списке устройств провайдер увидит Tonnel, а не Happ.
    return { 'x-hwid': id, 'x-device-os': OS_NAME[process.platform] ?? process.platform, 'x-ver-os': this.#osVersion, 'x-device-model': 'Tonnel' }
  }

  #save() {
    if (!this.#file) return
    try {
      writeFileSync(this.#file, JSON.stringify(this.#data), { mode: 0o600 })
    } catch {
      // Без записи номер проживёт до закрытия приложения.
    }
  }
}
