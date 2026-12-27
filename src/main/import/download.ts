import https from 'node:https'
import tls from 'node:tls'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import type { Readable } from 'node:stream'
import type { DeviceHeaders } from './device.ts'
import { decodeTitle, ImportError, MAX_BYTES } from './parse.ts'
import { PLAN_KEYS, type PlanMeta } from './plan.ts'

const TIMEOUT_MS = 20_000
const MAX_REDIRECTS = 4

export interface Downloaded {
  body: string
  title: string | null
  /** Остаток, срок и ссылки провайдера, как он их прислал. */
  meta: PlanMeta
  /** Провайдер сообщил, что мест для устройств больше нет. Может прийти и вместе с последней удачной регистрацией. */
  limitReached: boolean
}

export const DEVICE_HINT =
  'Можно добавить Тоннель как новое устройство. Оно займёт одно место в лимите вашей подписки. Провайдер увидит случайный номер, вашу систему и название приложения. Уже подключённые устройства продолжат работать.'

export const limitError = () =>
  new ImportError('В подписке закончились места для устройств', 'Удалите ненужное устройство в личном кабинете, боте или через поддержку провайдера и повторите. Другой вариант: вставьте список ссылок на серверы.')

/** Корни Node и системные: так подписка открывается и за корпоративной проверкой трафика. */
export function trustedRoots(extra?: string[]): string[] | undefined {
  try {
    const get = (tls as unknown as { getCACertificates?: (t: string) => string[] }).getCACertificates
    const system = get?.('system') ?? []
    if (!system.length && !extra) return undefined
    return [...new Set([...tls.rootCertificates, ...system, ...(extra ?? [])])]
  } catch {
    return extra ? [...tls.rootCertificates, ...extra] : undefined
  }
}

export function checkSubscriptionUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw new ImportError('Ссылка на подписку записана с ошибкой')
  }
  if (url.protocol !== 'https:') throw new ImportError('Нужна ссылка, которая начинается с https://', 'По незащищённому http адрес подписки виден в сети, поэтому такие ссылки не загружаются.')
  return url
}

export async function downloadSubscription(raw: string, opts: { ca?: string[]; timeoutMs?: number; maxBytes?: number; device?: DeviceHeaders | null } = {}): Promise<Downloaded> {
  const deadline = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS)
  let url = checkSubscriptionUrl(raw)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const r = await request(url, deadline, opts.maxBytes ?? MAX_BYTES, opts.ca, opts.device ?? null)
    if ('location' in r) {
      const next = new URL(r.location, url)
      if (next.protocol !== 'https:') throw new ImportError('Провайдер перенаправляет на незащищённый адрес. Загрузка остановлена')
      url = next
      continue
    }
    return r
  }
  throw new ImportError('Слишком много перенаправлений по этой ссылке')
}

function request(url: URL, signal: AbortSignal, maxBytes: number, ca: string[] | undefined, device: DeviceHeaders | null): Promise<Downloaded | { location: string }> {
  return new Promise((resolve, reject) => {
    const failWith = (e: ImportError) => {
      reject(e)
      req.destroy()
    }
    const fail = (message: string, hint?: string) => failWith(new ImportError(message, hint))
    const req = https.get(
      url,
      {
        agent: false,
        signal,
        ca,
        // Называемся своим именем и не притворяемся другим клиентом.
        headers: { 'User-Agent': 'Tonnel/0.1', Accept: 'text/plain, application/yaml, */*', 'Accept-Encoding': 'gzip, deflate, br', ...device },
      },
      (res) => {
        const status = res.statusCode ?? 0
        const h = res.headers
        if ([301, 302, 303, 307, 308].includes(status) && h.location) {
          res.resume()
          return resolve({ location: h.location })
        }
        // Лимит устройств: провайдер отвечает, только если программа назвала себя.
        const flag = (name: string) => String(h[name] ?? '').toLowerCase() === 'true'
        const limitReached = flag('x-hwid-max-devices-reached') || flag('x-hwid-limit')
        if (flag('x-hwid-not-supported')) {
          return failWith(
            device
              ? new ImportError('Провайдер не принял это приложение', 'Похоже, он отдаёт подписку только определённым программам. Обходить это приложение не будет. Попросите у провайдера обычную подписку или ссылки серверов.')
              : new ImportError('Провайдер выдаёт подписку только зарегистрированным устройствам', DEVICE_HINT, true),
          )
        }
        if (limitReached && status !== 200) return failWith(limitError())
        if (status === 401 || status === 403) return fail(`Провайдер отказал в доступе (${status})`, 'Возможно, ссылка устарела или подписка закончилась. Скопируйте её заново в личном кабинете.')
        if (status === 404 || status === 410) {
          // Часть панелей отвечает 404 и на неизвестное устройство, без пояснений.
          return failWith(
            device
              ? new ImportError(`Подписка по этой ссылке не найдена (${status})`, 'Скопируйте ссылку заново в личном кабинете. Если в Happ она работает, провайдер отдаёт её только определённым программам.')
              : new ImportError(`Подписка по этой ссылке не найдена (${status})`, `Проверьте, что ссылка скопирована целиком. Если в Happ она работает, провайдер, скорее всего, ждёт регистрацию устройства. ${DEVICE_HINT}`, true),
          )
        }
        if (status === 429) {
          const wait = Number(h['retry-after'])
          return fail('Провайдер ограничил частоту запросов (429)', wait > 0 ? `Повторите примерно через ${Math.ceil(wait / 60)} мин.` : 'Подождите несколько минут и повторите.')
        }
        if (status >= 500) return fail(`Сервер подписки временно не работает (${status})`, 'Повторите позже.')
        if (status !== 200) return fail(`Сервер подписки ответил неожиданным кодом ${status}`)
        if (Number(h['content-length']) > maxBytes) return fail('Ответ слишком большой для подписки')

        const enc = h['content-encoding']
        const dec = enc === 'gzip' ? createGunzip() : enc === 'br' ? createBrotliDecompress() : enc === 'deflate' ? createInflate() : null
        const stream: Readable = dec ? res.pipe(dec) : res
        const chunks: Buffer[] = []
        let size = 0
        stream.on('data', (c: Buffer) => {
          size += c.length
          if (size > maxBytes) return fail('Ответ слишком большой для подписки')
          chunks.push(c)
        })
        stream.on('error', () => fail('Ответ провайдера повреждён'))
        res.on('error', () => fail('Загрузка подписки оборвалась'))
        res.on('aborted', () => fail('Загрузка подписки оборвалась'))
        stream.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8')
          if (!body.trim()) return fail('Провайдер вернул пустой ответ', 'Проверьте, что подписка активна.')
          const title = h['profile-title']
          const meta = Object.fromEntries(PLAN_KEYS.flatMap((k) => (typeof h[k] === 'string' ? [[k, h[k]]] : []))) as PlanMeta
          resolve({ body, limitReached, meta, title: title ? decodeTitle(Array.isArray(title) ? title[0]! : title) : null })
        })
      },
    )
    req.on('error', (e: NodeJS.ErrnoException) => {
      // Исходный текст ошибки может содержать адрес подписки, поэтому наружу отдаём только свою формулировку.
      if (signal.aborted) return fail('Сервер подписки не ответил вовремя', 'Проверьте интернет и повторите.')
      const code = e.code ?? ''
      if (/ENOTFOUND|EAI_AGAIN/.test(code)) return fail('Адрес подписки не найден', 'Проверьте интернет и ссылку.')
      if (/CERT|SELF_SIGNED|ISSUER|ALTNAME|UNABLE_TO/.test(code)) return fail('Сертификат сервера подписки не прошёл проверку', 'Загрузка остановлена ради безопасности ссылки.')
      if (/ENETUNREACH|EHOSTUNREACH|ENETDOWN/.test(code)) return fail('Нет подключения к интернету')
      fail('Не удалось загрузить подписку', 'Проверьте интернет и повторите.')
    })
  })
}
