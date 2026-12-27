// Маленький интернет для проверки режима «весь трафик». Нужны Linux и права администратора.
// Компьютер пользователя — отдельное сетевое пространство client с «Wi-Fi» en0. Всё остальное снаружи.
// Утилиты macOS заменены подменами из shims, поэтому код для Mac выполняется целиком.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import dgram from 'node:dgram'
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..', '..')
const core = path.join(root, 'vendor/core/linux-x64/tonnel-core')
const sh = (c: string) => execFileSync('/bin/bash', ['-c', c], { stdio: ['ignore', 'pipe', 'pipe'] }).toString()
const FAKE = '/var/tmp/fakemac'
export const ME = '192.168.77.2'
const SITE = '198.51.100.10'
const DNS = '198.51.100.53'
const SERVERS = ['198.51.100.21', '198.51.100.22', '198.51.100.23', '198.51.100.24', '198.51.100.25', '198.51.100.26']
const POISON = '198.51.100.66'

export function resetMac() {
  mkdirSync(FAKE, { recursive: true })
  mkdirSync('/etc/netns/client', { recursive: true })
  const off = { on: false, server: '', port: 0 }
  const service = (name: string, extra = {}) => ({ name, dns: [], bypass: ['*.local', '169.254/16'], proxy: { web: off, secureweb: off, socks: off }, ...extra })
  writeFileSync(`${FAKE}/state.json`, JSON.stringify({ dhcpDns: '192.168.77.1', resolv: '/etc/netns/client/resolv.conf', services: [service('Wi-Fi'), service('Thunderbolt Bridge', { off: true }), service("Адаптер 'USB' 10/100", { dns: ['9.9.9.9'] })] }))
  writeFileSync(`${FAKE}/osascript`, 'ok')
  writeFileSync(`${FAKE}/prompts`, '')
  for (const f of ['keychain', 'opened', 'mark']) writeFileSync(`${FAKE}/${f}`, '')
  writeFileSync('/etc/netns/client/resolv.conf', 'nameserver 192.168.77.1\noptions timeout:2 attempts:1\n')
  // sudo ищет адрес своего компьютера. Без этой строки он спрашивает DNS, а при упавшем туннеле ждёт его секунд восемь, и проверка чинит туннель слишком поздно.
  writeFileSync('/etc/netns/client/hosts', `127.0.0.1 localhost ${os.hostname()}\n::1 localhost\n`)
  sh(`chmod -R a+rwX ${FAKE}; chmod a+rw /etc/netns/client/resolv.conf`)
}

/** Защита программ нарочно переживает приложение, поэтому после оборвавшейся проверки её остатки убираем сами. */
const sweep = () => sh("pkill -9 -f '/var/run/[t]onnel[.]'; rm -rf /var/run/tonn[e]l.*; true")

/** Прерванный силой прогон оставляет свои серверы на тех же адресах, и они отвечают вместо новых. По адресам их и находим. */
const evict = () => sh("ss -Hlntup 'src 198.51.100.0/24' | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u | xargs -r kill -9; true")

function network() {
  sweep()
  evict()
  sh(`ip netns del client 2>/dev/null; ip link del w0 2>/dev/null; for a in ${[SITE, DNS, POISON, ...SERVERS].join(' ')}; do ip addr del $a/32 dev lo 2>/dev/null; done; true`)
  sh(`set -e; ip netns add client; ip link add w0 type veth peer name en0; ip link set en0 netns client; ip addr add 192.168.77.1/24 dev w0; ip link set w0 up
for a in ${[SITE, DNS, POISON, ...SERVERS].join(' ')}; do ip addr add $a/32 dev lo; done
ip netns exec client sh -c 'ip link set lo up; ip addr add ${ME}/24 dev en0; ip link set en0 up; ip route add default via 192.168.77.1 metric 100'`)
}

function installShims() {
  const dir = path.join(root, 'tests/tun/shims')
  const at: Record<string, string> = { networksetup: '/usr/sbin', scutil: '/usr/sbin', route: '/sbin', netstat: '/usr/sbin', ifconfig: '/sbin', osascript: '/usr/bin', dscacheutil: '/usr/bin', security: '/usr/bin', open: '/usr/bin' }
  for (const [f, to] of Object.entries(at)) sh(`install -m 755 ${dir}/${f} ${to}/${f}`)
  writeFileSync('/etc/sudoers.d/tonnel-lab', 'Defaults:tester !use_pty\ntester ALL=(ALL) NOPASSWD: /bin/sh\n', { mode: 0o440 })
  const bin = `${FAKE}/core`
  mkdirSync(bin, { recursive: true })
  cpSync(core, `${bin}/real-core`)
  chmodSync(`${bin}/real-core`, 0o755)
  writeFileSync(`${bin}/tonnel-core`, readFileSync(`${dir}/core-wrapper`, 'utf8').replace('REAL_CORE', `-a tonnel-core ${bin}/real-core`), { mode: 0o755 })
  sh(`chmod a+rx ${FAKE} ${bin}`)
}

const NAMES: Record<string, string> = { 'site.test': SITE, 'probe.test': SITE, 'whoami.test': SITE, 'speed.test': SITE, 'game.test': SITE, 'lavka.ru': SITE, 'sub.test': SITE, 'updates.test': SITE, 'srv1.test': SERVERS[0]!, 'srv2.test': SERVERS[1]!, 'srv4.test': SERVERS[3]! }
const log = { site: [] as { ip: string; host: string; path: string }[], dns: [] as { at: string; from: string; name: string }[], udp: [] as string[] }

function answer(q: Buffer, at: string, from: string, table: Record<string, string>): Buffer {
  let p = 12
  const labels: string[] = []
  while (q[p]) {
    labels.push(q.toString('latin1', p + 1, p + 1 + q[p]!))
    p += q[p]! + 1
  }
  const name = labels.join('.').toLowerCase()
  const type = q.readUInt16BE(p + 1)
  const end = p + 5
  log.dns.push({ at, from, name })
  const ip = type === 1 ? table[name] : undefined
  const head = Buffer.from(q.subarray(0, 12))
  head.writeUInt16BE(name in table ? 0x8180 : 0x8183, 2)
  head.writeUInt16BE(ip ? 1 : 0, 6)
  head.writeUInt32BE(0, 8)
  const rr = ip ? Buffer.concat([Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4]), Buffer.from(ip.split('.').map(Number))]) : Buffer.alloc(0)
  return Buffer.concat([head, q.subarray(12, end), rr])
}

function dnsServer(ip: string, at: string, table: Record<string, string>) {
  const u = dgram.createSocket('udp4')
  u.on('message', (m, r) => u.send(answer(m, at, r.address, table), r.port, r.address))
  u.bind(53, ip)
  net.createServer((s) => {
    let buf = Buffer.alloc(0)
    s.on('error', () => {})
    s.on('data', (b) => {
      buf = Buffer.concat([buf, b])
      while (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
        const n = buf.readUInt16BE(0)
        const a = answer(buf.subarray(2, 2 + n), at, s.remoteAddress!, table)
        s.write(Buffer.concat([Buffer.from([a.length >> 8, a.length & 255]), a]))
        buf = buf.subarray(2 + n)
      }
    })
  }).listen(53, ip)
}

async function main() {
  network()
  resetMac()
  installShims()
  const names = Object.keys(NAMES)
  const cert = JSON.parse(execFileSync(core, ['tls', 'cert', '-ca', ...names.map((n) => `-domain=${n}`), '-name=lab', '-expire=48h', '-json']).toString()) as { certificate: string[]; key: string[] }
  const pem = cert.certificate.join('\n')
  const keyPem = cert.key.join('\n').replaceAll('RSA PRIVATE KEY', 'PRIVATE KEY')
  const pin = createHash('sha256').update(Buffer.from(cert.certificate.filter((l) => l && !l.startsWith('-')).join(''), 'base64')).digest('hex')
  let subscription = ''
  /** Что «провайдер» сообщает об остатке: потрачено ГБ из 100 и сколько дней осталось. */
  let plan = { used: 38, days: 18 }
  /** Подставной репозиторий обновлений. */
  let release: { version: string; file: Buffer } | null = null
  const site: http.RequestListener = async (req, res) => {
    const ip = req.socket.remoteAddress!
    log.site.push({ ip, host: String(req.headers.host), path: String(req.url) })
    if (req.url === '/generate_204') return void res.writeHead(204).end()
    if (req.url === '/cdn-cgi/trace') return void res.end(`fl=1\nip=${ip}\nloc=NL\n`)
    if (req.url === '/sub') {
      const at = (days: number) => Math.floor(Date.now() / 1000) + days * 86400
      return void res.writeHead(200, { 'Subscription-Userinfo': `upload=0; download=${plan.used * 1024 ** 3}; total=${100 * 1024 ** 3}; expire=${at(plan.days)}`, 'Subscription-Refill-Date': String(at(5)), 'Profile-Web-Page-Url': 'https://lk.test/' }).end(subscription)
    }
    if (req.headers.host === 'updates.test') {
      if (release && req.url === '/repo/latest.json') return void res.end(JSON.stringify({ version: release.version }))
      if (release && req.url === `/repo/Tonnel-${release.version}.tonnelupdate`) return void res.end(release.file)
      return void res.writeHead(404).end('404: Not Found')
    }
    // Сервис замера скорости: 16 Мбит/с на соединение, чтобы замер шёл несколько секунд, как у людей.
    const speed = /^\/__(down|up)\?bytes=(\d+)$/.exec(req.url!)
    if (speed) {
      const bytes = Number(speed[2]), step = 100_000
      if (speed[1] === 'up') {
        for await (const _ of req);
        await new Promise((r) => setTimeout(r, bytes / 1000))
        return void res.end('ok')
      }
      res.writeHead(200, { 'Content-Length': bytes })
      for (let sent = 0; sent < bytes && !res.destroyed; sent += step) {
        res.write(Buffer.alloc(Math.min(step, bytes - sent), 7))
        await new Promise((r) => setTimeout(r, 50))
      }
      return void res.end()
    }
    if (req.url === '/big') return void res.end(Buffer.alloc(20 << 20, 7))
    res.end(ip)
  }
  const tlsSite = https.createServer({ cert: pem, key: keyPem, ALPNProtocols: ['h2', 'http/1.1'], keepAliveTimeout: 60_000 }, site).listen(443, SITE)
  tlsSite.on('tlsClientError', () => {})
  http.createServer(site).listen(80, SITE)
  // Подменённый ответ DNS ведёт сюда. Если кто-то дошёл, значит, имя узнали мимо VPN.
  https.createServer({ cert: pem, key: keyPem }, (req, res) => (log.site.push({ ip: 'ПОДМЕНА', host: String(req.headers.host), path: String(req.url) }), res.end('подмена'))).listen(443, POISON)
  const game = dgram.createSocket('udp4')
  game.on('message', (m, r) => (log.udp.push(r.address), game.send(Buffer.from(`${r.address}:${r.port}|${m}`), r.port, r.address)))
  game.bind(27015, SITE)
  dnsServer(DNS, 'vpn', NAMES)
  dnsServer('192.168.77.1', 'router', { ...NAMES, 'site.test': POISON, 'game.test': POISON })
  http.createServer((_q, r) => r.end('принтер')).listen(631, '192.168.77.1')

  const keys = execFileSync(core, ['x25519']).toString()
  const priv = /PrivateKey: (\S+)/.exec(keys)![1]!
  const pub = /PublicKey\): (\S+)/.exec(keys)![1]!
  const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
  const reality = { security: 'reality', realitySettings: { target: `${SITE}:443`, serverNames: ['site.test'], privateKey: priv, shortIds: ['0123456789abcdef'] } }
  const tls = (alpn: string[]) => ({ security: 'tls', tlsSettings: { certificates: [{ certificate: cert.certificate, key: cert.key }], alpn } })
  const inbound = [
    { protocol: 'vless', settings: { clients: [{ id: ids[0], flow: 'xtls-rprx-vision' }], decryption: 'none' }, streamSettings: { method: 'raw', ...reality } },
    { protocol: 'trojan', settings: { clients: [{ password: ids[1] }] }, streamSettings: { method: 'raw', ...tls(['http/1.1']) } },
    { protocol: 'hysteria', settings: { version: 2, users: [{ auth: ids[2] }] }, streamSettings: { method: 'hysteria', hysteriaSettings: { version: 2, auth: ids[2] }, ...tls(['h3']) } },
    { protocol: 'vless', settings: { clients: [{ id: ids[3], flow: '' }], decryption: 'none' }, streamSettings: { method: 'xhttp', xhttpSettings: { path: '/x' }, ...reality } },
  ]
  const real = `security=reality&sni=site.test&fp=chrome&pbk=${pub}&sid=0123456789abcdef`
  const links = [
    `vless://${ids[0]}@srv1.test:8443?encryption=none&type=tcp&flow=xtls-rprx-vision&${real}#${encodeURIComponent('🇳🇱 Нидерланды')}`,
    `trojan://${ids[1]}@srv2.test:8443?type=tcp&security=tls&sni=site.test&fp=chrome&pcs=${pin}#${encodeURIComponent('🇩🇪 Германия')}`,
    `hysteria2://${ids[2]}@${SERVERS[2]}:8443/?sni=site.test&pinSHA256=${pin}#${encodeURIComponent('🇫🇮 Финляндия')}`,
    `vless://${ids[3]}@srv4.test:8443?encryption=none&type=xhttp&path=%2Fx&mode=auto&${real}#${encodeURIComponent('🇸🇪 Швеция')}`,
  ]
  subscription = Buffer.from(links.join('\n')).toString('base64')
  // Ещё два сервера для проверок, где нужна подписка побольше. В обычную они не входят.
  const extra = [4, 5].map((i) => {
    const pass = randomUUID()
    inbound.push({ protocol: 'trojan', settings: { clients: [{ password: pass }] }, streamSettings: { method: 'raw', ...tls(['http/1.1']) } })
    return `trojan://${pass}@${SERVERS[i]}:8443?type=tcp&security=tls&sni=site.test&fp=chrome&pcs=${pin}#${encodeURIComponent(i === 4 ? '🇨🇭 Швейцария' : '🇬🇧 Длинное Название | Великобритания')}`
  })
  const procs: (ChildProcess | null)[] = SERVERS.map(() => null)
  /** Скачущий сервер: то и дело замирает на полсекунды. Промежутки случайные, чтобы не совпасть с ритмом проверок. */
  const shakes = new Map<number, NodeJS.Timeout>()
  const shake = (i: number, on: boolean, all = false) => {
    const kill = (s: NodeJS.Signals) => (all ? procs : [procs[i]]).forEach((p) => p?.kill(s))
    clearTimeout(shakes.get(i))
    shakes.delete(i)
    kill('SIGCONT')
    const step = (stop: boolean) => {
      kill(stop ? 'SIGSTOP' : 'SIGCONT')
      shakes.set(i, setTimeout(step, stop ? 500 : 200 + Math.random() * 800, !stop))
    }
    if (on) step(true)
  }
  const start = async (i: number) => {
    if (procs[i]) return
    const cfg = {
      log: { loglevel: 'warning', access: 'none' },
      inbounds: [{ listen: SERVERS[i], port: 8443, ...inbound[i] }],
      dns: { hosts: NAMES, servers: [DNS] },
      outbounds: [{ protocol: 'freedom', settings: { domainStrategy: 'UseIPv4', finalRules: [{ action: 'allow' }] }, sendThrough: SERVERS[i] }],
    }
    const p = spawn(core, ['run', '-config', 'stdin:', '-format', 'json'], { stdio: ['pipe', 'pipe', 'inherit'] })
    p.stdin!.end(JSON.stringify(cfg))
    procs[i] = p
    await new Promise<void>((r) => p.stdout!.on('data', (b) => /started/.test(String(b)) && r()))
  }
  const stop = (i: number) => {
    procs[i]?.kill('SIGKILL')
    procs[i] = null
  }
  for (let i = 0; i < SERVERS.length; i++) await start(i)

  // Пульт стенда: клиент управляет «миром» из своего пространства по домашней сети.
  http.createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x')
    const i = Number(u.searchParams.get('i'))
    let out: unknown = 'ok'
    if (u.pathname === '/info') out = { ca: pem, links, extra, me: ME, servers: SERVERS }
    else if (u.pathname === '/kill') stop(i)
    else if (u.pathname === '/start') await start(i)
    else if (u.pathname === '/shake') shake(i, u.searchParams.get('on') === '1', u.searchParams.get('all') === '1')
    else if (u.pathname === '/more') subscription = Buffer.from([...links, ...(u.searchParams.get('on') === '1' ? extra : [])].join('\n')).toString('base64')
    else if (u.pathname === '/silent') sh(`nft delete table inet lab 2>/dev/null; nft 'table inet lab { chain c { type filter hook input priority 0; policy accept; ip daddr ${SERVERS[i]} drop; }; }'`)
    else if (u.pathname === '/internet-off') sh(`nft delete table inet lab 2>/dev/null; nft 'table inet lab { chain c { type filter hook input priority 0; policy accept; iif w0 ip daddr 198.51.100.0/24 drop; }; }'`)
    else if (u.pathname === '/internet-on') sh('nft delete table inet lab 2>/dev/null; true')
    else if (u.pathname === '/log') out = log
    else if (u.pathname === '/clear') (log.site.length = 0), (log.dns.length = 0), (log.udp.length = 0)
    else if (u.pathname === '/publish') release = { version: u.searchParams.get('v')!, file: Buffer.concat(await req.toArray()) }
    else if (u.pathname === '/plan') plan = { used: Number(u.searchParams.get('used')), days: Number(u.searchParams.get('days')) }
    else if (u.pathname === '/reset') resetMac(), SERVERS.forEach((_, k) => shake(k, false)), (release = null), (plan = { used: 38, days: 18 })
    else if (u.pathname === '/swap') {
      // Ответ уходит раньше, чем пропадёт связь.
      const [from, to] = [u.searchParams.get('from'), u.searchParams.get('to')]
      setTimeout(() => sh(`ip netns exec client sh -ec 'ip link set ${from} down; ip link set ${from} name ${to}; ip link set ${to} up; ip addr replace ${ME}/24 dev ${to}; sleep ${Number(u.searchParams.get('gap') ?? 0)}; ip route replace default via 192.168.77.1 dev ${to} metric 100'`), 150)
    }
    res.end(JSON.stringify(out))
  }).listen(9999, '192.168.77.1', () => console.log('МИР ГОТОВ'))
  const quit = () => {
    for (let i = 0; i < SERVERS.length; i++) stop(i)
    sweep()
    sh('nft delete table inet lab 2>/dev/null; ip netns del client; rm -f /etc/sudoers.d/tonnel-lab; true')
    process.exit(0)
  }
  process.on('uncaughtException', (e) => console.error('МИР ОШИБСЯ', e.message.slice(0, 300)))
  process.on('exit', () => procs.forEach((p) => p?.kill('SIGKILL')))
  process.on('SIGTERM', quit)
  process.on('SIGINT', quit)
}
await main()
