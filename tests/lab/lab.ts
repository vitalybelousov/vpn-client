// Локальный стенд: тестовая точка, «серверы» на настоящем ядре и управляемые выходы.
// Всё живёт на 127.0.0.1. Используется только тестами и smoke-проверкой сборки.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tls from 'node:tls'
import { WebSocketServer } from 'ws'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

export function coreBinary(): string {
  const file = path.join(root, 'vendor', 'core', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'tonnel-core.exe' : 'tonnel-core')
  if (!existsSync(file)) throw new Error('Ядро не загружено. Выполните: npm run core')
  return file
}

export type Kind =
  | 'ss'
  | 'vless-tcp'
  | 'vless-reality-vision'
  | 'vless-reality-xhttp'
  | 'vless-reality-grpc'
  | 'vless-ws-tls'
  | 'vless-httpupgrade-tls'
  | 'vless-xhttp-tls'
  | 'vmess-ws-tls'
  | 'vmess-tcp'
  | 'trojan-tls'
  | 'hysteria2'
  | 'hysteria2-obfs'

export type Behaviour = number | 'drop' | 'close' | { status: number; delay?: number }

export interface RouteSpec {
  id: string
  name?: string
  kind?: Kind
  /** Поведение по номеру запроса на маршруте (с единицы, прогрев тоже считается). */
  behaviour?: Behaviour | ((n: number) => Behaviour)
}

export interface LoggedRequest {
  route: string
  at: number
  conn: number
  type: 'http' | 'ping'
}

interface LabRoute {
  spec: RouteSpec
  link: string
  count: number
  exit: http.Server
  exitSockets: Set<net.Socket>
  front: net.Server | null
  frontPort: number
  frontSockets: Set<net.Socket>
  frontMode: 'ok' | 'hang'
}

const listen = (s: net.Server, port = 0) =>
  new Promise<number>((resolve, reject) => {
    s.once('error', reject)
    s.listen(port, '127.0.0.1', () => resolve((s.address() as net.AddressInfo).port))
  })

const b64 = (s: string) => Buffer.from(s).toString('base64')
const b64url = (s: string) => Buffer.from(s).toString('base64url')

export class Lab {
  requests: LoggedRequest[] = []
  /** Запросы, пришедшие к тестовой точке мимо стенда, то есть напрямую. */
  direct = 0
  connections = 0
  overlap = 0
  ca = ''
  /** Общий ответ точки для всех маршрутов: имитация её сбоя. */
  globalStatus: number | null = null
  /** Точка закрывает соединение после каждого N-го запроса. */
  closeAfter = 0
  httpsUrl = ''
  wssUrl = ''
  #routes = new Map<string, LabRoute>()
  #peer = new Map<number, string>()
  #endpoint!: https.Server
  #decoy!: tls.Server
  #server: ChildProcess | null = null
  #dir = mkdtempSync(path.join(os.tmpdir(), 'pslab-'))
  #active = new Map<string, number>()
  #reality = { privateKey: '', publicKey: '' }

  static async create(specs: RouteSpec[]): Promise<Lab> {
    const lab = new Lab()
    await lab.#start(specs)
    return lab
  }

  get link() {
    return (id: string) => this.#routes.get(id)!.link
  }

  subscription(): string {
    return [...this.#routes.values()].map((r) => r.link).join('\n')
  }

  count(id: string) {
    return this.#routes.get(id)!.count
  }

  setBehaviour(id: string, b: RouteSpec['behaviour']) {
    this.#routes.get(id)!.spec.behaviour = b
  }

  /** Сервер пропал: порт закрыт, живые соединения разорваны. */
  async kill(id: string) {
    const r = this.#routes.get(id)!
    for (const s of [...r.frontSockets, ...r.exitSockets]) s.destroy()
    if (r.front) await new Promise((done) => r.front!.close(done))
  }

  async revive(id: string) {
    const r = this.#routes.get(id)!
    if (r.front) await listen(r.front, r.frontPort)
  }

  /** Сервер принимает соединения, но молчит. */
  hang(id: string) {
    this.#routes.get(id)!.frontMode = 'hang'
  }

  #respond(route: string, reply: (b: Behaviour) => void, type: LoggedRequest['type'], conn: number) {
    const r = this.#routes.get(route)!
    r.count++
    this.requests.push({ route, at: performance.now(), conn, type })
    const active = (this.#active.get(route) ?? 0) + 1
    this.#active.set(route, active)
    this.overlap = Math.max(this.overlap, active)
    const raw = typeof r.spec.behaviour === 'function' ? r.spec.behaviour(r.count) : (r.spec.behaviour ?? 5)
    const b: Behaviour = this.globalStatus ? { status: this.globalStatus } : raw
    const delay = typeof b === 'number' ? b : typeof b === 'object' ? (b.delay ?? 5) : 0
    setTimeout(() => {
      this.#active.set(route, this.#active.get(route)! - 1)
      reply(b)
    }, delay)
  }

  async #start(specs: RouteSpec[]) {
    const core = coreBinary()
    // Самоподписанный сертификат на прогон. Ключей в репозитории нет.
    const cert = JSON.parse(execFileSync(core, ['tls', 'cert', '-ca', '-domain=localhost', '-domain=lab.test', '-name=localhost', '-expire=48h', '-json']).toString()) as { certificate: string[]; key: string[] }
    const certPem = cert.certificate.join('\n')
    // Ядро подписывает PKCS#8 заголовком RSA, Node ждёт точный тип.
    const keyPem = cert.key.join('\n').replaceAll('RSA PRIVATE KEY', 'PRIVATE KEY')
    this.ca = certPem
    const der = Buffer.from(cert.certificate.filter((l) => l && !l.startsWith('-')).join(''), 'base64')
    const pin = createHash('sha256').update(der).digest('hex')
    const keys = execFileSync(core, ['x25519']).toString()
    this.#reality = {
      privateKey: /PrivateKey: (\S+)/.exec(keys)![1]!,
      publicKey: /PublicKey\): (\S+)/.exec(keys)![1]!,
    }

    this.#endpoint = https.createServer({ cert: certPem, key: keyPem, keepAliveTimeout: 60_000 }, (req, res) => {
      const route = this.#peer.get(req.socket.remotePort!)
      if (!route) {
        this.direct++
        res.writeHead(204).end()
        return
      }
      const conn = (req.socket as unknown as { labConn: number }).labConn
      this.#respond(
        route,
        (b) => {
          if (b === 'drop') return
          if (b === 'close') return void req.socket.destroy()
          const status = typeof b === 'object' ? b.status : 204
          const n = ((req.socket as unknown as { labCount?: number }).labCount ?? 0) + 1
          ;(req.socket as unknown as { labCount?: number }).labCount = n
          if (this.closeAfter && n >= this.closeAfter) res.setHeader('Connection', 'close')
          res.writeHead(status).end()
        },
        'http',
        conn,
      )
    })
    this.#endpoint.on('secureConnection', (s: tls.TLSSocket) => {
      ;(s as unknown as { labConn: number }).labConn = ++this.connections
    })
    const wss = new WebSocketServer({ server: this.#endpoint, autoPong: false })
    wss.on('connection', (ws, req) => {
      const route = this.#peer.get(req.socket.remotePort!)
      if (!route) return void this.direct++
      const conn = (req.socket as unknown as { labConn: number }).labConn
      ws.on('error', () => {})
      ws.on('ping', (data) =>
        this.#respond(
          route,
          (b) => {
            if (b === 'drop') return
            if (b === 'close') return void ws.terminate()
            if (ws.readyState === ws.OPEN) ws.pong(data)
          },
          'ping',
          conn,
        ),
      )
    })
    const endpointPort = await listen(this.#endpoint)
    this.httpsUrl = `https://localhost:${endpointPort}/generate_204`
    this.wssUrl = `wss://localhost:${endpointPort}/ws`

    // «Чужой сайт» для Reality.
    this.#decoy = tls.createServer({ cert: certPem, key: keyPem, ALPNProtocols: ['h2', 'http/1.1'], minVersion: 'TLSv1.3' }, (s) => {
      s.on('error', () => {})
      s.end()
    })
    this.#decoy.on('tlsClientError', () => {})
    const decoyPort = await listen(this.#decoy)

    const inbounds: unknown[] = []
    const outbounds: unknown[] = [{ tag: 'block', protocol: 'blackhole' }]
    const rules: unknown[] = []
    const tlsServer = (alpn?: string[]) => ({ security: 'tls', tlsSettings: { certificates: [{ certificate: cert.certificate, key: cert.key }], ...(alpn ? { alpn } : {}) } })
    const realityServer = {
      security: 'reality',
      realitySettings: { target: `127.0.0.1:${decoyPort}`, serverNames: ['lab.test'], privateKey: this.#reality.privateKey, shortIds: ['0123456789abcdef'] },
    }

    // Порты ядра держим занятыми до самого запуска, иначе их перехватят другие части стенда.
    const held: net.Server[] = []
    for (const spec of specs) {
      const kind = spec.kind ?? 'ss'
      const exitSockets = new Set<net.Socket>()
      const exit = http.createServer()
      exit.on('connect', (_req, client: net.Socket, head: Buffer) => {
        const up = net.connect(endpointPort, '127.0.0.1', () => {
          this.#peer.set(up.localPort!, spec.id)
          client.write('HTTP/1.1 200 OK\r\n\r\n')
          if (head.length) up.write(head)
          up.pipe(client)
          client.pipe(up)
        })
        for (const s of [up, client]) {
          exitSockets.add(s)
          s.setNoDelay(true)
          s.on('error', () => {})
          s.on('close', () => {
            exitSockets.delete(s)
            up.destroy()
            client.destroy()
          })
        }
      })
      const exitPort = await listen(exit)

      const udp = kind.startsWith('hysteria2')
      const serverPort = await holdPort(held)
      let front: net.Server | null = null
      const frontSockets = new Set<net.Socket>()
      let publicPort = serverPort
      const route = { spec, link: '', count: 0, exit, exitSockets, front, frontPort: 0, frontSockets, frontMode: 'ok' } as LabRoute
      if (!udp) {
        front = net.createServer((client) => {
          frontSockets.add(client)
          client.on('close', () => frontSockets.delete(client))
          client.on('error', () => {})
          if (route.frontMode === 'hang') return
          const up = net.connect(serverPort, '127.0.0.1')
          client.setNoDelay(true)
          up.setNoDelay(true)
          up.on('error', () => client.destroy())
          up.on('close', () => client.destroy())
          client.on('close', () => up.destroy())
          client.pipe(up)
          up.pipe(client)
        })
        publicPort = await listen(front)
        route.front = front
        route.frontPort = publicPort
      }

      const uuid = randomUUID()
      const pass = randomBytes(12).toString('hex')
      const name = encodeURIComponent(spec.name ?? spec.id)
      const at = `127.0.0.1:${publicPort}`
      const tlsQ = `security=tls&sni=lab.test&fp=chrome&pcs=${pin}`
      const realQ = `security=reality&sni=lab.test&fp=chrome&pbk=${this.#reality.publicKey}&sid=0123456789abcdef&spx=%2F`
      const vlessIn = (flow = '') => ({ protocol: 'vless', settings: { clients: [{ id: uuid, flow }], decryption: 'none' } })
      const vless = (q: string) => `vless://${uuid}@${at}?encryption=none&${q}#${name}`
      let inbound: Record<string, unknown>
      switch (kind) {
        case 'ss':
          inbound = { protocol: 'shadowsocks', settings: { method: 'aes-128-gcm', password: pass, network: 'tcp' } }
          route.link = `ss://${b64url(`aes-128-gcm:${pass}`)}@${at}#${name}`
          break
        case 'vless-tcp':
          inbound = { ...vlessIn(), streamSettings: { method: 'raw' } }
          route.link = vless('type=tcp&security=none')
          break
        case 'vless-reality-vision':
          inbound = { ...vlessIn('xtls-rprx-vision'), streamSettings: { method: 'raw', ...realityServer } }
          route.link = vless(`type=tcp&flow=xtls-rprx-vision&${realQ}`)
          break
        case 'vless-reality-xhttp':
          inbound = { ...vlessIn(), streamSettings: { method: 'xhttp', xhttpSettings: { path: '/x' }, ...realityServer } }
          route.link = vless(`type=xhttp&path=%2Fx&mode=auto&${realQ}`)
          break
        case 'vless-reality-grpc':
          inbound = { ...vlessIn(), streamSettings: { method: 'grpc', grpcSettings: { serviceName: 'svc' }, ...realityServer } }
          route.link = vless(`type=grpc&serviceName=svc&mode=gun&${realQ}`)
          break
        case 'vless-ws-tls':
          inbound = { ...vlessIn(), streamSettings: { method: 'websocket', wsSettings: { path: '/ws' }, ...tlsServer(['http/1.1']) } }
          route.link = vless(`type=ws&path=%2Fws&host=lab.test&${tlsQ}`)
          break
        case 'vless-httpupgrade-tls':
          inbound = { ...vlessIn(), streamSettings: { method: 'httpupgrade', httpupgradeSettings: { path: '/up' }, ...tlsServer(['http/1.1']) } }
          route.link = vless(`type=httpupgrade&path=%2Fup&host=lab.test&${tlsQ}`)
          break
        case 'vless-xhttp-tls':
          inbound = { ...vlessIn(), streamSettings: { method: 'xhttp', xhttpSettings: { path: '/xh' }, ...tlsServer(['h2']) } }
          route.link = vless(`type=xhttp&path=%2Fxh&host=lab.test&mode=stream-up&alpn=h2&extra=${encodeURIComponent('{"xPaddingBytes":"100-200"}')}&${tlsQ}`)
          break
        case 'vmess-ws-tls':
          inbound = { protocol: 'vmess', settings: { clients: [{ id: uuid }] }, streamSettings: { method: 'websocket', wsSettings: { path: '/vm' }, ...tlsServer(['http/1.1']) } }
          route.link = `vmess://${b64(JSON.stringify({ v: '2', ps: spec.name ?? spec.id, add: '127.0.0.1', port: String(publicPort), id: uuid, aid: '0', scy: 'auto', net: 'ws', type: 'none', host: 'lab.test', path: '/vm', tls: 'tls', sni: 'lab.test', fp: 'chrome', pcs: pin }))}`
          break
        case 'vmess-tcp':
          inbound = { protocol: 'vmess', settings: { clients: [{ id: uuid }] } }
          route.link = `vmess://${b64(JSON.stringify({ v: '2', ps: spec.name ?? spec.id, add: '127.0.0.1', port: publicPort, id: uuid, aid: 0, net: 'tcp', type: 'none', tls: '' }))}`
          break
        case 'trojan-tls':
          inbound = { protocol: 'trojan', settings: { clients: [{ password: pass }] }, streamSettings: { method: 'raw', ...tlsServer() } }
          route.link = `trojan://${pass}@${at}?type=tcp&${tlsQ}#${name}`
          break
        case 'hysteria2':
        case 'hysteria2-obfs': {
          const obfs = kind === 'hysteria2-obfs'
          inbound = {
            protocol: 'hysteria',
            settings: { version: 2, users: [{ auth: pass }] },
            streamSettings: {
              method: 'hysteria',
              hysteriaSettings: { version: 2, auth: pass },
              ...tlsServer(['h3']),
              ...(obfs ? { finalmask: { udp: [{ type: 'salamander', settings: { password: 'obfs-pass' } }] } } : {}),
            },
          }
          route.link = `hysteria2://${pass}@${at}/?sni=lab.test&pinSHA256=${pin}${obfs ? '&obfs=salamander&obfs-password=obfs-pass' : ''}#${name}`
          break
        }
      }
      inbounds.push({ tag: `srv-${spec.id}`, listen: '127.0.0.1', port: serverPort, ...inbound })
      outbounds.push({ tag: `exit-${spec.id}`, protocol: 'http', settings: { address: '127.0.0.1', port: exitPort } })
      rules.push({ type: 'field', inboundTag: [`srv-${spec.id}`], outboundTag: `exit-${spec.id}` })
      this.#routes.set(spec.id, route)
    }

    await Promise.all(held.map((h) => new Promise((r) => h.close(r))))
    const child = spawn(core, ['run', '-config', 'stdin:', '-format', 'json'], { cwd: this.#dir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, XRAY_LOCATION_ASSET: this.#dir } })
    this.#server = child
    let log = ''
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Серверное ядро стенда не запустилось:\n${log}`)), 15_000)
      const onData = (b: Buffer) => {
        log = (log + b.toString()).slice(-20_000)
        if (/core: Xray .* started/.test(log)) {
          clearTimeout(timer)
          resolve()
        }
      }
      child.stdout!.on('data', onData)
      child.stderr!.on('data', onData)
      child.once('exit', () => reject(new Error(`Серверное ядро стенда завершилось:\n${log}`)))
      child.stdin!.end(JSON.stringify({ log: { loglevel: process.env.LAB_DEBUG ? 'debug' : 'warning', access: 'none' }, inbounds, outbounds, routing: { rules } }))
    })
    this.serverLog = () => log
  }

  serverLog: () => string = () => ''

  async close() {
    const child = this.#server
    if (child && child.exitCode === null) {
      child.removeAllListeners('exit')
      const gone = new Promise((r) => child.once('exit', r))
      child.kill('SIGKILL')
      await gone
    }
    for (const r of this.#routes.values()) {
      for (const s of [...r.exitSockets, ...r.frontSockets]) s.destroy()
      r.exit.closeAllConnections()
      r.exit.close()
      r.front?.close()
    }
    this.#endpoint.closeAllConnections()
    this.#endpoint.close()
    this.#decoy.close()
    rmSync(this.#dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

async function holdPort(held: net.Server[]): Promise<number> {
  const s = net.createServer()
  held.push(s)
  return listen(s)
}
