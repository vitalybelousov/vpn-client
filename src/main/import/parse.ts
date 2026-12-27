import type { SkippedEntry } from '../../shared/types.ts'
import { decodeBase64, linkScheme, parseLink, safeLabel } from './links.ts'
import { EntryError, fingerprintOf, isPlaceholder, type ParsedNode } from './node.ts'
import { planLine, type PlanMeta } from './plan.ts'
import { detectJson, parseXrayConfig, serverOf } from './xrayJson.ts'
import { extractYamlProxies, parseYamlProxy } from './yaml.ts'

/** Источник целиком непригоден: показываем объяснение и что делать дальше. */
export class ImportError extends Error {
  hint?: string
  /** Провайдер, вероятно, ждёт регистрацию устройства: предлагаем её пользователю. */
  offerDevice: boolean
  constructor(message: string, hint?: string, offerDevice = false) {
    super(message)
    this.hint = hint
    this.offerDevice = offerDevice
  }
}

export interface ImportedNode extends ParsedNode {
  id: string
  order: number
  altNames: string[]
}

export interface ParseResult {
  nodes: ImportedNode[]
  skipped: SkippedEntry[]
  total: number
  duplicates: number
  notices: string[]
  title: string | null
  meta: PlanMeta
}

export const MAX_BYTES = 10 * 1024 * 1024
const MAX_ENTRIES = 5000
const HOW_TO = 'Попросите у провайдера обычную ссылку на подписку (https://…) или вставьте ссылки серверов вида vless://, vmess://, trojan://, ss://, hysteria2:// по одной на строку.'

export const HAPP_MESSAGE = 'Это защищённая ссылка Happ. Прочитать её может только сам Happ, поэтому серверы из неё получить нельзя'

/** happ://add/https://… — обычная обёртка для добавления подписки. Возвращает вложенный адрес. */
export function unwrapHappLink(text: string): string | null {
  const m = /^happ:\/\/add\/(.+)$/i.exec(text.trim())
  if (!m) return null
  let inner = m[1]!
  if (/^https%3a/i.test(inner)) inner = decodeURIComponent(inner)
  return /^https:\/\/\S+$/i.test(inner) ? inner : null
}

const looksHtml = (t: string) => /^\s*(<!doctype html|<html|<head|<body)/i.test(t)

function decodeTitle(v: string): string | null {
  const text = v.startsWith('base64:') ? (decodeBase64(v.slice(7)) ?? '') : v
  const clean = text.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 80)
  return clean || null
}
export { decodeTitle }

export function parseSource(input: string, opts: { allowLoopback?: boolean } = {}): ParseResult {
  if (Buffer.byteLength(input) > MAX_BYTES) throw new ImportError('Источник слишком большой: больше 10 МБ')
  let text = input.replace(/^\uFEFF/, '').trim()
  if (!text) throw new ImportError('Источник пуст', HOW_TO)
  if (looksHtml(text)) throw new ImportError('Вместо подписки получена веб-страница', `Проверьте, что скопирована ссылка на саму подписку. ${HOW_TO}`)

  // Base64 и Base64URL, с переносами и без padding.
  if (!/:\/\//.test(text) && !/^proxies\s*:/m.test(text) && !/^[[{]/.test(text)) {
    const decoded = decodeBase64(text)
    if (decoded && (/:\/\//.test(decoded) || /^proxies\s*:/m.test(decoded) || /^\s*[[{]/.test(decoded))) text = decoded.replace(/^\uFEFF/, '').trim()
  }

  const entries: { position: number; label: string; parse: () => ParsedNode }[] = []
  let title: string | null = null
  const meta: PlanMeta = {}

  if (/^[[{]/.test(text)) {
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      throw new ImportError('Файл JSON повреждён', HOW_TO)
    }
    const kind = detectJson(data)
    if (kind === 'sing-box') throw new ImportError('Это конфигурация sing-box, такой формат не поддерживается', HOW_TO)
    if (kind === 'unknown') throw new ImportError('Неизвестный формат JSON', `Это не значит, что серверы не работают. ${HOW_TO}`)
    ;(Array.isArray(data) ? data : [data]).slice(0, MAX_ENTRIES).forEach((c, i) => {
      const remarks = (c as { remarks?: unknown })?.remarks
      entries.push({ position: i + 1, label: typeof remarks === 'string' ? remarks.trim().slice(0, 80) : `Запись ${i + 1}`, parse: () => parseXrayConfig(c) })
    })
  } else if (/^proxies\s*:/m.test(text)) {
    const proxies = extractYamlProxies(text)
    if (!proxies) throw new ImportError('YAML не удалось прочитать: файл повреждён', HOW_TO)
    proxies.slice(0, MAX_ENTRIES).forEach((p, i) => {
      const name = (p as { name?: unknown } | null)?.name
      entries.push({ position: i + 1, label: name !== undefined && name !== null ? String(name).trim().slice(0, 80) : `Запись ${i + 1}`, parse: () => parseYamlProxy(p) })
    })
  } else {
    if (/^(proxy-providers|proxy-groups|rules)\s*:/m.test(text)) {
      throw new ImportError('В этом YAML нет списка серверов (proxies)', `Внешние провайдеры приложение не загружает. ${HOW_TO}`)
    }
    const lines = text.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean)
    let position = 0
    for (const line of lines) {
      const t = /^#\s*profile-title\s*:\s*(.+)$/i.exec(line)
      if (t) title = decodeTitle(t[1]!)
      Object.assign(meta, planLine(line))
      // Служебные строки подписки: комментарии и правила маршрутизации.
      if (line.startsWith('#') || line.startsWith('//') || /^happ:\/\/routing/i.test(line)) continue
      if (++position > MAX_ENTRIES) break
      entries.push({ position, label: safeLabel(line), parse: () => parseLink(line) })
    }
    if (entries.length && entries.every((e) => e.label === 'Строка без ссылки')) {
      throw new ImportError('В тексте нет ссылок на серверы', HOW_TO)
    }
    if (lines.length === 1 && linkScheme(lines[0]!) === 'happ') throw new ImportError(HAPP_MESSAGE, `Это не значит, что серверы не работают. ${HOW_TO}`)
  }
  if (!entries.length) throw new ImportError('В источнике нет серверов', HOW_TO)

  const nodes: ImportedNode[] = []
  const skipped: SkippedEntry[] = []
  const seen = new Map<string, ImportedNode>()
  const messages: string[] = []
  let duplicates = 0
  for (const e of entries) {
    try {
      const n = e.parse()
      const { host, port } = serverOf(n)
      if (isPlaceholder(host, port, opts.allowLoopback ?? false)) {
        skipped.push({ position: e.position, label: e.label, reason: 'Сообщение провайдера, а не сервер' })
        if (n.name) messages.push(n.name)
        continue
      }
      const name = n.name || `${n.protocol} · запись ${e.position}`
      const fp = fingerprintOf(n.outbound)
      const same = seen.get(fp)
      if (same) {
        duplicates++
        if (name !== same.name && !same.altNames.includes(name)) same.altNames.push(name)
        continue
      }
      const node: ImportedNode = { ...n, name, id: `n${nodes.length + 1}`, order: nodes.length, altNames: [] }
      seen.set(fp, node)
      nodes.push(node)
    } catch (err) {
      skipped.push({ position: e.position, label: e.label, reason: err instanceof EntryError ? err.message : 'Повреждённая запись' })
    }
  }
  const notices = messages.length ? [`Сообщение провайдера: ${messages.slice(0, 5).join(' · ')}`] : []
  if (!nodes.length) {
    if (messages.length && messages.length === skipped.length) {
      throw new ImportError(`Провайдер прислал сообщение вместо серверов: ${messages.slice(0, 5).join(' · ').slice(0, 300)}`, 'Обычно так бывает, если подписка привязана к устройству или приложению, закончилась или достигнут лимит устройств.', true)
    }
    throw new ImportError(`Ни одну из ${entries.length} записей не удалось использовать. Первая причина: ${skipped[0]?.reason ?? 'нет данных'}`, HOW_TO)
  }
  return { nodes, skipped, total: entries.length, duplicates, notices, title, meta }
}
