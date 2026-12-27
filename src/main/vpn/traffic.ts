import http from 'node:http'
import type { Traffic } from '../../shared/vpn.ts'
import type { RouteAccess } from '../core/coreProcess.ts'

type Counter = { downlink?: number; uplink?: number } | undefined
interface Counters {
  inbound?: Record<string, Counter>
  outbound?: Record<string, Counter>
}

/**
 * Сколько прошло через VPN с запуска ядра: всё, что пришло от компьютера, минус ушедшее напрямую.
 * У проверок приложения отдельные входы, поэтому в общий вход они не попадают, а из прямого выхода их вычитаем.
 */
export function vpnTraffic(s: Counters, directTag: number): Traffic {
  const one = (k: 'downlink' | 'uplink') =>
    Math.max(0, (s.inbound?.main?.[k] ?? 0) - Math.max(0, (s.outbound?.[`out-${directTag}`]?.[k] ?? 0) - (s.inbound?.[`in-${directTag}`]?.[k] ?? 0)))
  return { down: one('downlink'), up: one('uplink') }
}

/** Спрашивает счётчики у ядра. Запрос не покидает компьютер. null, если ядро не ответило. */
export function readTraffic(access: RouteAccess, directTag: number, timeoutMs = 500): Promise<Traffic | null> {
  return new Promise((resolve) => {
    const auth = Buffer.from(`${access.user}:${access.pass}`).toString('base64')
    const req = http.get(
      { host: access.host, port: access.port, path: 'http://stats/debug/vars', agent: false, headers: { Host: 'stats', 'Proxy-Authorization': `Basic ${auth}` } },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (t: string) => (text += t))
        res.on('error', () => done(null))
        res.on('end', () => {
          try {
            const { stats } = JSON.parse(text) as { stats?: Counters }
            done(stats ? vpnTraffic(stats, directTag) : null)
          } catch {
            done(null)
          }
        })
      },
    )
    const timer = setTimeout(() => done(null), timeoutMs)
    function done(r: Traffic | null) {
      clearTimeout(timer)
      req.destroy()
      resolve(r)
    }
    req.on('error', () => done(null))
  })
}
