// Общее для проверок в настоящей Windows: два своих VPN-сервера на этом же компьютере и программы, которые ходят в интернет.
// Свой сервер привязан к сетевой карте и пишет, куда через него ходили: так видно, что прошло через VPN, а что мимо.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { defaultInterface } from '../../src/main/win/network.ts'

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export const CORE = path.resolve('vendor/core/win32-x64/tonnel-core.exe')
export const LAB = 'C:\\tonnel-lab'
mkdirSync(LAB, { recursive: true })

export const run = (file: string, args: string[], timeout = 30_000) =>
  new Promise<{ code: number; out: string }>((r) => execFile(file, args, { timeout, windowsHide: true, maxBuffer: 1 << 26 }, (e, o, er) => r({ code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, out: o + er })))
export const ps = async (script: string, timeout?: number) => (await run('powershell.exe', ['-NoProfile', '-Command', `$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=New-Object Text.UTF8Encoding $false; ${script}`], timeout)).out.trim()

/** Имя процесса у сервера своё: проверки ищут оставшиеся ядра приложения по имени. */
const SERVER = path.join(LAB, 'lab-server.exe')

export class Server {
  link: string
  /** Все адреса, к которым ходили через этот сервер. */
  seen: string[] = []
  #config: string
  #p: ChildProcess | null = null
  constructor(name: string, port: number, ip: string, card: string) {
    const id = randomUUID()
    this.link = `vless://${id}@${ip}:${port}?type=tcp&security=none&encryption=none#${encodeURIComponent(name)}`
    this.#config = JSON.stringify({
      log: { loglevel: 'warning', access: '' },
      inbounds: [{ listen: '0.0.0.0', port, protocol: 'vless', settings: { clients: [{ id }], decryption: 'none' } }],
      // Своим DNS сервер на порт 53 не ходит: всё, что видно там на сетевой карте, ушло мимо туннеля.
      dns: { servers: ['https://1.1.1.1/dns-query'], queryStrategy: 'UseIPv4' },
      outbounds: [{ protocol: 'freedom', settings: { domainStrategy: 'UseIPv4', finalRules: [{ action: 'allow' }] }, streamSettings: { sockopt: { interface: card } } }, { protocol: 'dns', tag: 'dns' }],
      routing: { rules: [{ port: '53', outboundTag: 'dns' }] },
    })
  }
  async start() {
    const p = (this.#p = spawn(SERVER, ['run', '-config', 'stdin:', '-format', 'json'], { stdio: ['pipe', 'pipe', 'inherit'] }))
    p.stdin!.end(this.#config)
    let rest = ''
    p.stdout!.on('data', (b) => { rest += b; const l = rest.split('\n'); rest = l.pop()!; for (const x of l) { const m = /accepted (\S+)/.exec(x); if (m) this.seen.push(m[1]!); else if (process.env.TONNEL_DEBUG) console.log('  сервер:', x) } })
    await sleep(700)
  }
  async stop() {
    const p = this.#p
    this.#p = null
    if (p) await new Promise((r) => (p.once('exit', r), p.kill()))
  }
}

export async function world() {
  copyFileSync(CORE, SERVER)
  await run('netsh.exe', ['advfirewall', 'firewall', 'add', 'rule', 'name=tonnel-lab', 'dir=in', 'action=allow', `program=${SERVER}`])
  const card = (await defaultInterface())!
  const ip = os.networkInterfaces()[card]!.find((a) => a.family === 'IPv4')!.address
  const servers = [new Server('🇳🇱 Нидерланды', 24431, ip, card), new Server('🇩🇪 Германия', 24432, ip, card)]
  await Promise.all(servers.map((s) => s.start()))
  return { card, ip, servers, stop: () => Promise.all(servers.map((s) => s.stop())) }
}

/** Отдельная программа в своей папке: по папке её и различает туннель. */
export function program(name: string) {
  const exe = path.join(LAB, name, 'curl.exe')
  mkdirSync(path.dirname(exe), { recursive: true })
  copyFileSync('C:\\Windows\\System32\\curl.exe', exe)
  /** Адрес сайта, до которого дошли, или null. */
  const get = async (url: string, timeout = 6): Promise<string | null> => {
    // Без проверки отзыва: её делает служба Windows отдельным запросом и после смены сети иногда думает шесть секунд. К самому сайту это не относится.
    const r = await run(exe, ['-s', '--ssl-no-revoke', '-o', 'NUL', '-m', String(timeout), '-w', '%{http_code} %{remote_ip}', url])
    const [code, ip] = r.out.trim().split(' ')
    return r.code === 0 && code !== '000' ? ip! : null
  }
  return { exe, get }
}
