// Проверки подключения целиком: настоящий контроллер, настоящее ядро, подменены только утилиты macOS.
// Запускается внутри сетевого пространства client от обычного пользователя.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import dgram from 'node:dgram'
import dns from 'node:dns/promises'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { Controller } from '../../src/main/controller.ts'
import { DeviceRegistry } from '../../src/main/import/device.ts'
import { Guard } from '../../src/main/mac/guard.ts'
import { barrierUp, Hold } from '../../src/main/mac/hold.ts'
import { keychainCipher } from '../../src/main/mac/keychain.ts'
import { Store } from '../../src/main/store.ts'
import type { AppState, VpnMode } from '../../src/shared/vpn.ts'

export const world = async (p: string) => (await fetch(`http://192.168.77.1:9999${p}`, { headers: { connection: 'close' } })).json() as Promise<any>
export const info = await world('/info')
const CORE = '/var/tmp/fakemac/core/tonnel-core'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export const mac = () => JSON.parse(readFileSync('/var/tmp/fakemac/state.json', 'utf8'))
const setMac = (f: (s: any) => void) => { const s = mac(); f(s); writeFileSync('/var/tmp/fakemac/state.json', JSON.stringify(s)) }
const dnsNow = () => readFileSync('/etc/resolv.conf', 'utf8').match(/(?<=nameserver ).*/g)

/** Обычный запрос компьютера: DNS системы, маршруты системы, никакого прокси. Возвращает адрес, под которым нас увидел сайт. */
const direct = (host: string, p = '/') => new Promise<string>((resolve) => {
  const req = https.get(`https://${host}${p}`, { agent: false, ca: info.ca, timeout: 6000, checkServerIdentity: () => undefined }, (r) => { let t = ''; r.on('data', (b) => (t += b)); r.on('end', () => resolve(t)) })
  req.on('timeout', () => req.destroy(new Error('тайм-аут')))
  req.on('error', (e) => resolve(`ошибка: ${(e as NodeJS.ErrnoException).code ?? e.message}`))
})
/** Как браузер: через прокси из системных настроек. */
const browser = (url: string) => new Promise<string>((resolve) => {
  const p = mac().services[0].proxy.secureweb
  execFile('curl', ['-sk', '--http1.1', '-m', '6', ...(p.on ? ['-x', `http://${p.server}:${p.port}`] : []), url], (e, out) => resolve(e ? `ошибка: ${e.code}` : out))
})
/** Как игра: UDP с одного порта. Возвращает адрес и порт, которые видит игровой сервер. */
const game = (n = 1, host = 'game.test') => new Promise<string[]>((resolve) => {
  const s = dgram.createSocket('udp4'); const got: string[] = []
  s.on('message', (m) => { got.push(String(m)); if (got.length === n) done() })
  const done = () => { clearTimeout(t); s.close(); resolve(got) }
  const t = setTimeout(done, 4000)
  dns.lookup(host, 4).then(async (a) => { for (let i = 0; i < n; i++) { s.send(`пакет ${i}`, 27015, a.address); await sleep(30) } }, done)
})

/** Четыре сервера обычной подписки. Ещё два есть в info.extra. */
const S = (info.servers as string[]).slice(0, 4)
const NL = '🇳🇱 Нидерланды', DE = '🇩🇪 Германия', FI = '🇫🇮 Финляндия', SE = '🇸🇪 Швеция'
const cipher = { available: () => true, encrypt: (t: string) => Buffer.from(t).map((b) => b ^ 90) as Buffer, decrypt: (d: Buffer) => Buffer.from(d.map((b) => b ^ 90)).toString() }

/** Что осталось от туннеля, если проверка не прошла. Состояние Z: ядро убито, но система ещё не убрала его из списка. */
const remains = () => new Promise<string>((r) => execFile('ps', ['-eo', 'pid,ppid,stat,etimes,args'], (_e, o) => r([Object.keys(os.networkInterfaces()).join(), ...o.split('\n').filter((l) => /onnel/.test(l) && !/linux-x64/.test(l)).map((l) => l.slice(0, 140))].join('\n'))))

export async function app(dir = mkdtempSync(path.join(os.tmpdir(), 'тест клиента ')), coreSha256: string | null = null, more: { adviceMs?: number } = {}) {
  let state!: AppState
  const notes: string[] = []
  const guard = new Guard(dir)
  const c = new Controller({
    coreBinary: CORE, coreSha256, version: 'тест', testMode: true, store: new Store(dir, cipher), guard, hold: new Hold(dir), device: new DeviceRegistry(path.join(dir, 'device.json')),
    test: { ca: [info.ca], probeUrl: 'https://probe.test/generate_204', internetUrl: 'https://198.51.100.10/', whoamiUrl: 'https://whoami.test/cdn-cgi/trace', speedUrl: 'https://speed.test/', upstreamDns: ['tcp://198.51.100.53'], finalMs: 3000, ...more, timing: { intervalMs: 100, samples: 30 } },
    onState: (s) => (state = s), notify: (t) => notes.push(t),
  })
  await c.start()
  const until = async (f: () => boolean, ms = 20_000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) { const { phase, error, log } = c.state().connection; throw new Error(`Не дождались: ${f} | ${JSON.stringify({ phase, error, log: log.slice(0, 4) })}\n${await remains()}`) }; await sleep(30) } }
  const id = (name: string) => c.state().servers.find((s) => s.name === name)!.id
  const con = () => c.state().connection
  return { c, dir, guard, notes, until, id, con, get state() { return state } }
}
export type App = Awaited<ReturnType<typeof app>>

const clean = async (what: string) => {
  const ps = await new Promise<string>((r) => execFile('ps', ['-eo', 'pid,args'], (_e, o) => r(o)))
  // Ядра самого «мира» запущены от root и из другой папки.
  assert.deepEqual(ps.split('\n').filter((l) => /tonnel-core run/.test(l) && !/linux-x64/.test(l)), [], `${what}: остались процессы`)
  assert.deepEqual(Object.keys(os.networkInterfaces()).filter((n) => n.startsWith('utun')), [], `${what}: остался туннель`)
  assert.equal(await barrierUp(), false, `${what}: остались запасные маршруты`)
  for (const s of mac().services) for (const p of Object.values(s.proxy) as any[]) assert.equal(p.on, false, `${what}: остался прокси`)
  assert.deepEqual(mac().services.map((s: any) => s.dns), [[], [], ['9.9.9.9']], `${what}: DNS не вернулся`)
}
// --list печатает названия, --one запускает одну проверку по точному названию: так их вызывает lab.sh.
const [how, exact] = process.argv.slice(2)
const only = how === '--list' || how === '--one' ? exact : how
let passed = 0
const test = async (name: string, f: () => Promise<void>) => {
  if (only && !(how === '--one' ? name === only : new RegExp(only).test(name))) return
  if (how === '--list') return console.log(name)
  await world('/internet-on'); await world('/reset'); for (let i = 0; i < 4; i++) await world(`/start?i=${i}`); await world('/clear')
  const t = Date.now()
  try { await f(); await sleep(300); await clean(name); passed++; console.log(`✓ ${name} (${((Date.now() - t) / 1000).toFixed(1)} с)`) } catch (e) { console.log(`✗ ${name}\n`, e); process.exitCode = 1; throw e }
}
const connect = async (mode: VpnMode, name: string | null = NL) => {
  const a = await app(); assert.deepEqual(await a.c.importText(info.links.join('\n')), { ok: true }); await a.c.setPrefs({ mode })
  await a.c.connect(name && a.id(name)); assert.equal(a.con().phase, 'on', JSON.stringify(a.con().error)); return a
}

try {
  await test('история: кто работал, почему сменился, и всё это переживает перезапуск', async () => {
    const a = await connect('proxy'); await a.c.connect(a.id(SE)); await world('/kill?i=3'); await a.until(() => a.con().phase === 'on' && a.con().server!.name !== SE); const next = a.con().server!.name
    const brief = (x: App) => x.c.state().history.map((h) => [h.name, h.why, h.end ?? null, h.to === null])
    const was = [[next, 'replaced', null, true], [SE, 'switched', 'died', false], [NL, 'user', null, false]]; assert.deepEqual(brief(a), was); assert.equal(a.c.state().history[0]!.id, a.id(next))
    // Как при обновлении: приложение закрылось, открылось и вернуло подключение само.
    await a.c.shutdown(); const b = await app(a.dir); assert.equal(b.c.state().history[0]!.to === null, false); await b.c.resume(); assert.equal(b.con().phase, 'on'); assert.deepEqual(brief(b), was)
    await b.c.disconnect(); await b.c.connect(null); assert.equal(b.c.state().history.length, 4); assert.equal(b.c.state().history[0]!.why, 'best'); await b.c.forget(); assert.deepEqual(b.c.state().history, []); assert.deepEqual((await app(a.dir)).c.state().history, []); await b.c.shutdown()
  })
  await test('прокси: браузер идёт через VPN, настройки возвращаются', async () => {
    setMac((s) => { s.services[0].proxy.web = { on: false, server: 'old.corp', port: 3128 }; s.services[0].bypass = ['*.corp'] })
    assert.equal(await browser('https://lavka.ru/'), info.me)
    const a = await connect('proxy')
    assert.equal(await browser('https://site.test/'), S[0]); assert.equal(await browser('http://site.test/'), S[0])
    await a.until(() => a.con().exit !== null); assert.deepEqual(a.con().exit, { ip: S[0], country: 'NL' })
    await a.c.disconnect(); assert.equal(a.con().phase, 'off'); assert.equal(a.con().error, null)
    assert.deepEqual(mac().services[0].proxy.web, { on: false, server: 'old.corp', port: 3128 }); assert.deepEqual(mac().services[0].bypass, ['*.corp'])
    assert.equal(await browser('https://lavka.ru/'), info.me); await a.c.shutdown()
  })
  await test('весь трафик: сайты, DNS и игра идут через VPN, домашняя сеть напрямую', async () => {
    const a = await connect('tun')
    assert.deepEqual(dnsNow(), ['172.19.0.1', '1.1.1.1'])
    await world('/clear')
    assert.equal(await direct('site.test'), S[0]); assert.equal(await direct('lavka.ru'), S[0])
    const g = await game(5); assert.equal(g.length, 5, `потеряны пакеты: ${g}`); assert.ok(g.every((x) => x.startsWith(S[0]!)), g[0]); assert.equal(new Set(g.map((x) => x.split('|')[0])).size, 1, 'адрес игрока меняется от пакета к пакету')
    assert.equal(await (await fetch('http://192.168.77.1:631/')).text(), 'принтер')
    const log = await world('/log'); assert.ok(log.site.every((r: any) => r.ip === S[0]), JSON.stringify(log.site)); assert.ok(log.dns.length > 0); assert.ok(log.dns.every((d: any) => d.at === 'vpn' && d.from === S[0]), `DNS утёк: ${JSON.stringify(log.dns)}`)
    await a.c.disconnect(); assert.deepEqual(dnsNow(), ['192.168.77.1']); assert.equal(await direct('lavka.ru'), info.me); await a.c.shutdown()
  })
  for (const [i, name] of [[1, DE], [2, FI], [3, SE]] as const) await test(`весь трафик через ${name}`, async () => {
    const a = await connect('tun', name); assert.equal(await direct('site.test'), S[i]); const g = await game(3); assert.equal(g.length, 3); assert.ok(g[0]!.startsWith(S[i]!)); await a.c.shutdown()
  })
  for (const mode of ['proxy', 'tun'] as const) {
    const see = () => (mode === 'tun' ? direct('site.test') : browser('https://site.test/'))
    await test(`${mode}: сервер умер, переключились сами`, async () => {
      const a = await connect(mode); await sleep(2500); await world('/kill?i=0'); const t = Date.now()
      await a.until(() => a.con().server?.name !== NL && a.con().phase === 'on'); console.log('   переключение за', ((Date.now() - t) / 1000).toFixed(1), 'с →', a.con().server!.name)
      const r = a.con().reserves.map((x) => x.id); assert.equal(new Set(r).size, r.length, 'запасные повторяются'); const seen = await see(); assert.ok(S.slice(1).includes(seen), seen); assert.ok(a.notes.some((n) => n.startsWith('Переключено на')))
      await world('/start?i=0'); await sleep(4000); assert.notEqual(a.con().server!.name, NL, 'сам вернулся на прежний сервер')
      // Подбор снова находит его живым, но сутки он стоит после остальных. Это помнится и после перезапуска.
      const last = (c: App['c']) => { const l = c.state().servers; assert.deepEqual(l.map((s) => s.failed), [false, false, false, true]); assert.equal(l[3]!.name, NL); assert.equal(l[3]!.quality?.tier, 'final') }
      await a.c.search(); last(a.c); assert.notEqual(a.c.state().searchNote!.bestId, a.id(NL)); await a.c.shutdown()
      const b = await app(a.dir); last(b.c); await b.c.shutdown()
    })
    await test(`${mode}: скорость измеряется через сервер, а без VPN напрямую`, async () => {
      const a = await connect(mode); const speed = () => a.c.state().speed, asked = async () => { const l = (await world('/log')).site.filter((r: any) => r.path.startsWith('/__')); return { ips: [...new Set(l.map((r: any) => r.ip))], kinds: new Set(l.map((r: any) => r.path.slice(3, 5))).size } }
      await a.until(() => a.con().pings.length > 2); const before = a.con().pings.length
      const done = a.c.measureSpeed(); await a.until(() => (speed()?.down ?? 0) > 0); assert.equal((await a.c.search()).ok, false); assert.equal((await a.c.measureSpeed()).ok, false); await done
      assert.equal(speed()!.stage, 'done', JSON.stringify(speed())); assert.ok(speed()!.down! > 35 && speed()!.down! < 80, `скачивание ${speed()!.down}`); assert.ok(speed()!.up! > 0)
      assert.deepEqual(await asked(), { ips: [S[0]], kinds: 2 }); assert.equal(a.con().server!.name, NL); assert.ok(a.con().pings.length <= before + 2, 'проверки во время замера попали в историю')
      await a.until(() => a.con().pings.length > before + 2); await a.c.disconnect(); assert.equal(speed(), null, 'скорость через сервер показана без VPN')
      await world('/clear'); await a.c.measureSpeed(); assert.equal(speed()!.stage, 'done'); assert.deepEqual(await asked(), { ips: [info.me], kinds: 2 })
      const again = a.c.measureSpeed(); await sleep(500); await a.c.stopSpeed(); await again; assert.equal(speed(), null); await a.c.shutdown()
    })
    await test(`${mode}: сервер умер во время замера скорости`, async () => {
      const a = await connect(mode); await sleep(2500); const done = a.c.measureSpeed(); await sleep(1500); await world('/silent?i=0'); const t = Date.now()
      await a.until(() => a.con().server?.name !== NL && a.con().phase === 'on', 30_000); console.log('   переключение за', ((Date.now() - t) / 1000).toFixed(1), 'с'); await done; assert.equal(a.c.state().speed, null); assert.ok(S.slice(1).includes(await see())); await a.c.shutdown()
    })
    await test(`${mode}: сервер завис молча`, async () => {
      const a = await connect(mode); await sleep(2500); await world('/silent?i=0'); const t = Date.now()
      await a.until(() => a.con().server?.name !== NL && a.con().phase === 'on', 30_000); console.log('   переключение за', ((Date.now() - t) / 1000).toFixed(1), 'с'); assert.ok(S.slice(1).includes(await see())); await a.c.shutdown()
    })
    await test(`${mode}: пропал и вернулся интернет, сервер прежний`, async () => {
      const a = await connect(mode); await sleep(1000); await world('/internet-off'); await a.until(() => a.con().phase === 'offline', 30_000); await sleep(3000); assert.equal(a.con().phase, 'offline')
      await world('/internet-on'); await a.until(() => a.con().phase === 'on'); assert.equal(a.con().server!.name, NL); assert.equal(await see(), S[0]); assert.ok(a.c.state().servers.every((s) => !s.failed), 'сбой интернета приписан серверу'); await a.c.shutdown()
    })
    await test(`${mode}: умерли все, потом ожил один`, async () => {
      const a = await connect(mode); for (let i = 0; i < 4; i++) await world(`/kill?i=${i}`)
      await a.until(() => a.con().phase === 'searching', 30_000); await sleep(3000); assert.match(await see(), /ошибка/); await world('/start?i=3'); await a.until(() => a.con().phase === 'on', 60_000); assert.equal(a.con().server!.name, SE); assert.equal(await see(), S[3]); await a.c.shutdown()
    })
    await test(`${mode}: ручная смена сервера и смена на мёртвый`, async () => {
      const a = await connect(mode); await a.c.connect(a.id(SE)); assert.equal(await see(), S[3]); await world('/kill?i=1'); await a.c.connect(a.id(DE)); assert.equal(a.con().server!.name, SE); assert.equal(await see(), S[3]); assert.match(a.con().log[0]!.text, /не отвечает, остаёмся/); await a.c.shutdown()
    })
    await test(`${mode}: приложение убито, сеть возвращается сама`, async () => {
      const child = spawn(process.execPath, [import.meta.filename, 'ДЕРЖАТЬ', mode], { stdio: ['ignore', 'pipe', 'inherit'] })
      await new Promise<void>((r) => child.stdout!.on('data', (b) => String(b).includes('ПОДКЛЮЧЕНО') && r()))
      assert.equal(await see(), S[0]); child.kill('SIGKILL'); const t = Date.now()
      for (;;) { try { await clean('после аварии'); break } catch (e) { if (Date.now() - t > 12_000) throw e; await sleep(200) } }
      console.log('   сеть вернулась за', ((Date.now() - t) / 1000).toFixed(1), 'с'); assert.equal(mode === 'tun' ? await direct('lavka.ru') : await browser('https://lavka.ru/'), info.me)
    })
  }
  await test('ядро убито: поднимается само', async () => {
    const a = await connect('tun'); const n = () => execOut("pgrep -u tester -f 'tonnel-core run'")
    const pid = Number((await n()).trim().split('\n')[0]); process.kill(pid, 'SIGKILL'); await a.until(() => a.con().log.some((l) => l.text.includes('ядро перезапущено'))); await sleep(500); assert.equal(await direct('site.test'), S[0]); await a.c.shutdown()
  })
  const root = (c: string) => execOut(`sudo -n /bin/sh -c "${c}"`)
  const failed = (a: App) => a.c.state().servers.filter((x) => x.failed).map((x) => x.name)
  const TUN_CORE = 'tonnel-core run -config /var/run/[t]onnel'
  const has = (a: App, text: string) => a.con().log.some((l) => l.text.includes(text))
  await test('сбой: туннель пропал на миг, приложение это заметило и дождалось его', async () => {
    const a = await connect('tun')
    // Не даём ядру подняться, пока приложение не посмотрит на туннель: само оно смотрит раз в две секунды и может не застать перезапуск.
    await root(`chmod 000 /var/run/tonnel.*/tonnel-core; pkill -9 -f '${TUN_CORE}'`); await a.until(() => has(a, 'Туннель перезапускается')); await root('chmod 700 /var/run/tonnel.*/tonnel-core')
    await a.until(() => a.con().phase === 'on'); assert.equal(await direct('site.test'), S[0]); assert.deepEqual(failed(a), []); await a.c.shutdown()
  })
  await test('сбой: туннель не вернулся, интернет открыт, подключиться можно снова', async () => {
    const a = await connect('tun'); await root(`chmod 000 /var/run/tonnel.*/tonnel-core; pkill -9 -f '${TUN_CORE}'`)
    await a.until(() => a.con().phase === 'off', 40_000); assert.match(a.con().error!.text, /Туннель закрылся/); assert.deepEqual(dnsNow(), ['192.168.77.1']); assert.equal(await direct('lavka.ru'), info.me)
    await a.c.search(); assert.equal(a.c.state().servers.filter((x) => x.quality?.ok).length, 4, 'серверы не отвечают после сбоя')
    await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'on', JSON.stringify(a.con().error)); assert.equal(await direct('site.test'), S[0]); await a.c.shutdown()
  })
  await test('сбой: ядро не запускается несколько раз подряд, потом VPN возвращается сам', async () => {
    const a = await connect('tun'); await root(`chmod 000 ${CORE}`)
    try { await execOut("pkill -9 -u tester -f 'tonnel-core run'"); await a.until(() => a.con().phase === 'lost'); await sleep(4000) } finally { await root(`chmod 755 ${CORE}`) }
    await a.until(() => a.con().phase === 'on'); assert.equal(await direct('site.test'), S[0]); assert.deepEqual(failed(a), []); await a.c.shutdown()
  })
  await test('сбой: ядро не запускается, а человек отключается', async () => {
    const a = await connect('tun'); await root(`chmod 000 ${CORE}`)
    try { await execOut("pkill -9 -u tester -f 'tonnel-core run'"); await a.until(() => a.con().phase === 'lost'); await a.c.disconnect() } finally { await root(`chmod 755 ${CORE}`) }
    assert.equal(a.con().phase, 'off'); assert.equal(a.con().error, null); assert.equal(await direct('lavka.ru'), info.me); await a.c.shutdown()
  })
  await test('сбой: новая сеть есть, а интернет в ней появился позже', async () => {
    const a = await connect('tun'); await world('/swap?from=en0&to=en7&gap=4')
    try { await a.until(() => has(a, 'Сеть изменилась'), 25_000); await a.until(() => a.con().phase === 'on'); assert.equal(await direct('site.test'), S[0]); assert.deepEqual(failed(a), []); await a.c.shutdown() } finally { await world('/swap?from=en7&to=en0'); await sleep(600) }
  })
  await test('долго не было интернета: сервер не виноват и остаётся прежним', async () => {
    const a = await connect('proxy'); await a.until(() => a.con().pings.length >= 12, 40_000); await world('/internet-off')
    await a.until(() => a.con().pings.slice(-20).filter((p) => p.ms === null).length >= 8, 90_000); await world('/internet-on'); await a.until(() => a.con().phase === 'on'); await sleep(6000)
    assert.equal(a.con().server!.name, NL); assert.deepEqual(failed(a), []); await a.c.shutdown()
  })
  await test('сервер теряет запросы: сменился один раз, и виноват только он', async () => {
    const a = await connect('proxy'); await a.until(() => a.con().pings.length >= 14, 40_000)
    for (let i = 0; i < 9 && a.con().server!.name === NL; i++) {
      // Молчит ровно столько, чтобы проверка не дождалась ответа, а новое соединение уже прошло.
      const n = a.con().pings.length; await a.until(() => a.con().pings.length > n || a.con().server!.name !== NL); await world('/silent?i=0'); await sleep(4000); await world('/internet-on')
    }
    await a.until(() => has(a, 'теряет запросы')); await sleep(6000)
    assert.equal(a.con().log.filter((l) => l.text.includes('теряет запросы')).length, 1, JSON.stringify(a.con().log)); assert.deepEqual(failed(a), [NL]); await a.c.shutdown()
  })
  const cores = async () => (await execOut("pgrep -u tester -f 'tonnel-[c]ore run'")).trim().split('\n').map(Number)
  const five = async (mode: VpnMode = 'proxy') => {
    const a = await app(undefined, null, { adviceMs: 60_000 }); assert.deepEqual(await a.c.importText([...info.links, ...info.extra].join('\n')), { ok: true }); await a.c.setPrefs({ mode }); await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'on'); return a
  }
  await test('сервер скачет: предлагаем ровный запасной, но сами не переключаемся', async () => {
    const a = await five(); await a.until(() => a.con().reserves.length === 4 && a.con().reserves.every((r) => r.ms !== null))
    await world('/shake?i=0&on=1'); await a.until(() => a.con().advice !== null, 100_000)
    const to = a.con().advice!; assert.equal(to.why, 'rough'); assert.equal(a.con().server!.name, NL); assert.ok(a.con().reserves.some((r) => r.id === to.id)); assert.equal(a.notes.filter((n) => n.includes('можно переключиться')).length, 1, JSON.stringify(a.notes)); assert.deepEqual(failed(a), [NL])
    await sleep(6000); assert.equal(a.con().server!.name, NL, 'переключились без спроса'); assert.equal(a.notes.filter((n) => n.includes('можно переключиться')).length, 1)
    // Согласие: связь переходит на предложенный сервер, предложение исчезает.
    await a.c.connect(to.id); assert.equal(a.con().server!.id, to.id); assert.equal(a.con().advice, null); assert.ok(info.servers.slice(1).includes(await browser('https://site.test/'))); await a.c.shutdown()
  })
  await test('сервер скачет, а человек отказался: больше не напоминаем', async () => {
    const a = await five(); await world('/shake?i=0&on=1'); await a.until(() => a.con().advice !== null, 100_000); a.c.dismissAdvice(); assert.equal(a.con().advice, null)
    await sleep(12_000); assert.equal(a.con().advice, null); assert.equal(a.con().server!.name, NL); await a.c.shutdown()
  })
  await test('скачут все серверы сразу: виновата сеть, предложения нет', async () => {
    const a = await five(); await world('/shake?i=0&on=1&all=1') // Все замирают одновременно, как при плохом Wi‑Fi.
    await sleep(85_000); assert.ok(a.con().pings.filter((p) => (p.ms ?? 0) > 150).length > 4, 'скачков не было'); assert.equal(a.con().server!.name, NL); assert.deepEqual(failed(a), []); await a.c.shutdown()
  })
  await test('медленные ответы во время замера скорости не вызывают предложения', async () => {
    const a = await five(); await sleep(10_000)
    for (let i = 0; i < 3; i++) { const done = a.c.measureSpeed(); await world('/shake?i=0&on=1'); await done; await world('/shake?i=0&on=0'); assert.equal(a.c.state().speed!.stage, 'done') }
    await sleep(65_000); assert.equal(a.con().advice, null); assert.ok(a.con().pings.every((p) => (p.ms ?? 0) < 150), 'ответы во время замера попали в историю'); assert.equal(a.con().server!.name, NL); assert.deepEqual(failed(a), []); await a.c.shutdown()
  })
  for (const mode of ['proxy', 'tun'] as const) await test(`${mode}: запасной замолчал, его место занял другой, связь не прерывалась`, async () => {
    const a = await five(mode); const spare = () => a.con().reserves.map((r) => r.id), [main] = await cores()
    await a.until(() => spare().length === 4 && a.con().reserves.every((r) => r.ms !== null)); const gone = a.id(DE), out = a.c.state().servers.find((x) => x.id !== a.id(NL) && !spare().includes(x.id))!.id; assert.ok(spare().includes(gone))
    await world('/kill?i=1'); const t = Date.now(); await a.until(() => spare().includes(out), 60_000); console.log('   замена через', ((Date.now() - t) / 1000).toFixed(0), 'с')
    assert.ok(Date.now() - t > 20_000, 'заменили слишком рано'); assert.equal(spare().length, 4); assert.ok(!spare().includes(gone)); assert.ok(has(a, 'Запасной «🇩🇪 Германия» не отвечает')); assert.deepEqual(failed(a), [])
    await a.until(() => a.con().reserves.every((r) => r.ms !== null)); const now = await cores(); assert.ok(now.includes(main!), 'ядро подключения перезапущено'); assert.equal(now.length, 2); assert.equal(a.con().server!.name, NL); assert.equal(await (mode === 'tun' ? direct('site.test') : browser('https://site.test/')), S[0])
    assert.equal(a.c.state().servers.find((x) => x.id === gone)!.quality!.ok, false, 'замолчавший показан хорошим')
    // Новый запасной настоящий: на него можно переключиться, когда остальные пропали.
    for (const i of [2, 3]) await world(`/kill?i=${i}`); await world('/kill?i=0'); await a.until(() => a.con().phase === 'on' && a.con().server!.name !== NL, 40_000); assert.ok(info.servers.slice(4).includes(await (mode === 'tun' ? direct('site.test') : browser('https://site.test/')))); await a.c.shutdown()
  })
  await test('запасной сильно скачет: заменён, включённый прежний', async () => {
    const a = await five(); const spare = () => a.con().reserves.map((r) => r.id); await a.until(() => a.con().reserves.every((r) => r.ms !== null)); const gone = a.id(DE); assert.ok(spare().includes(gone))
    await world('/shake?i=1&on=1'); await a.until(() => !spare().includes(gone), 200_000); assert.equal(spare().length, 4); assert.ok(has(a, 'сильно скачет')); assert.equal(a.con().server!.name, NL); assert.equal(await browser('https://site.test/'), S[0]); await a.c.shutdown()
  })
  await test('запасной замолчал, а заменить некем: остаётся на месте', async () => {
    const a = await connect('proxy'); const was = a.con().reserves.map((r) => r.id); await world('/kill?i=1'); await sleep(40_000); assert.deepEqual(a.con().reserves.map((r) => r.id), was); assert.equal(a.con().server!.name, NL); assert.equal((await cores()).length, 1)
    await world('/start?i=1'); await a.until(() => a.con().reserves.every((r) => r.ms !== null)); await a.c.shutdown()
  })
  // После «Найти лучший» запасные другие, а ядро, через которое идёт трафик, то же самое.
  const research = async (mode: VpnMode) => {
    const a = await app(); assert.deepEqual(await a.c.importText([...info.links, ...info.extra].join('\n')), { ok: true }); await a.c.setPrefs({ mode }); await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'on', JSON.stringify(a.con().error))
    const old = a.con().reserves.map((r) => r.id), [main] = await cores(); assert.equal(old.length, 4); const out = a.c.state().servers.find((x) => x.id !== a.id(NL) && !old.includes(x.id))!
    const gone = a.id(DE); assert.ok(old.includes(gone)); await world('/kill?i=1'); await a.c.search(); await a.until(() => a.con().reserves.some((r) => r.id === out.id))
    return { a, main: main!, out, gone }
  }
  await test('после подбора не подключаемся, если человек передумал', async () => {
    const a = await app(); assert.deepEqual(await a.c.importText(info.links.join('\n')), { ok: true }); const going = () => a.until(() => a.c.state().search?.stage === 'final', 60_000)
    let done = a.c.searchAndConnect(); await going(); await a.c.stopSearch(); await done; assert.equal(a.con().phase, 'off')
    await a.c.connect(a.id(NL)); done = a.c.searchAndConnect(); await going(); await a.c.disconnect(); await done; assert.equal(a.con().phase, 'off'); assert.ok(a.c.state().searchNote!.bestId)
    await a.c.connect(a.id(NL)); await world('/shake?i=0&on=1'); done = a.c.searchAndConnect(); await going(); await a.c.connect(a.id(DE)); await world('/shake?i=1&on=1'); await done; await sleep(1000); assert.equal(a.con().server!.name, DE); await a.c.shutdown()
  })
  for (const mode of ['proxy', 'tun'] as const) {
    const see = () => (mode === 'tun' ? direct('site.test') : browser('https://site.test/'))
    await test(`${mode}: после подбора запасные новые, связь не прерывалась`, async () => {
      const { a, main, out, gone } = await research(mode); const spare = () => a.con().reserves.map((r) => r.id)
      assert.equal(spare().length, 4); assert.ok(!spare().includes(gone)); assert.equal(a.con().server!.name, NL); const now = await cores(); assert.ok(now.includes(main), 'ядро подключения перезапущено'); assert.equal(now.length, 2); assert.equal(await see(), S[0])
      await a.until(() => a.con().reserves.every((r) => r.ms !== null)); const rated = () => a.c.state().servers.filter((x) => spare().includes(x.id) || x.name === NL); assert.ok(rated().every((x) => x.quality!.tier !== 'scan'))
      // Повторный подбор с тем же итогом ничего не перезапускает, а упавшее второе ядро поднимается само.
      const side = now.find((p) => p !== main)!; await a.c.search(); await sleep(1000); if (spare().includes(out.id)) assert.deepEqual((await cores()).sort(), now.sort())
      process.kill(side, 'SIGKILL'); await a.until(() => a.con().reserves.every((r) => r.ms !== null)); await sleep(1500); const after = await cores(); assert.ok(after.includes(main)); assert.equal(after.length, 2); assert.ok(!after.includes(side)); assert.equal(await see(), S[0])
      await a.c.connect(out.id); assert.equal(a.con().server!.id, out.id); assert.ok(info.servers.slice(4).includes(await see())); assert.equal((await cores()).length, 1, 'второе ядро больше не нужно'); await a.c.shutdown()
    })
    await test(`${mode}: «Найти лучший и подключиться» включает VPN, а потом меняет сервер`, async () => {
      const a = await app(); assert.deepEqual(await a.c.importText(info.links.join('\n')), { ok: true }); await a.c.setPrefs({ mode })
      const best = () => a.c.state().searchNote!.bestId!, now = () => a.con().server!.id
      assert.deepEqual(await a.c.searchAndConnect(), { ok: true }); assert.equal(a.con().phase, 'on', JSON.stringify(a.con().error)); assert.equal(now(), best()); const first = now(); assert.ok(S.includes(await see()))
      // Включённый стал скакать: подбор находит другой и сам на него переходит.
      const at = info.servers.indexOf(await see()); await world(`/shake?i=${at}&on=1`); assert.deepEqual(await a.c.searchAndConnect(), { ok: true }); assert.notEqual(now(), first); assert.equal(now(), best()); assert.equal(a.con().phase, 'on'); assert.notEqual(await see(), info.servers[at]); await a.c.shutdown()
    })
    await test(`${mode}: сервер умер после подбора, переключились на нового запасного`, async () => {
      const { a } = await research(mode); for (const i of [2, 3]) await world(`/kill?i=${i}`); await world('/kill?i=0')
      await a.until(() => a.con().phase === 'on' && a.con().server!.name !== NL, 40_000); assert.ok(info.servers.slice(4).includes(await see())); await a.c.shutdown()
    })
    await test(`${mode}: приложение убито после подбора, оба ядра закрыты`, async () => {
      const child = spawn(process.execPath, [import.meta.filename, 'ДЕРЖАТЬ', mode, 'подбор'], { stdio: ['ignore', 'pipe', 'inherit'] }); await new Promise<void>((r) => child.stdout!.on('data', (b) => String(b).includes('ПОДКЛЮЧЕНО') && r()))
      assert.equal((await cores()).length, 2); child.kill('SIGKILL'); const t = Date.now()
      for (;;) { try { await clean('после аварии'); break } catch (e) { if (Date.now() - t > 12_000) throw e; await sleep(200) } }
    })
  }
  await test('оценка у запасных появляется и без подробной проверки', async () => {
    const a = await app(); await a.c.importText(info.links.join('\n')); await a.c.connect(a.id(NL)); assert.ok(a.c.state().servers.every((x) => x.quality === null)); const t = Date.now()
    await a.until(() => a.c.state().servers.every((x) => x.quality?.p95 != null), 60_000); console.log('   оценка через', ((Date.now() - t) / 1000).toFixed(0), 'с'); await a.c.disconnect(); assert.ok(a.c.state().servers.every((x) => x.quality === null)); await a.c.shutdown()
  })
  await test('пароль не ввели: ничего не изменилось', async () => {
    writeFileSync('/var/tmp/fakemac/osascript', 'cancel'); const a = await app(); await a.c.importText(info.links.join('\n')); await a.c.setPrefs({ mode: 'tun' }); await a.c.connect(a.id(NL))
    assert.equal(a.con().phase, 'off'); assert.match(a.con().error!.text, /Пароль не введён/); assert.deepEqual(dnsNow(), ['192.168.77.1']); await a.c.shutdown()
  })
  await test('отмена, пока открыто окно с паролем', async () => {
    writeFileSync('/var/tmp/fakemac/osascript', 'wait'); const a = await app(); await a.c.importText(info.links.join('\n')); await a.c.setPrefs({ mode: 'tun' }); const p = a.c.connect(a.id(NL))
    await a.until(() => readFileSync('/var/tmp/fakemac/prompts', 'utf8').includes('пароль')); const t = Date.now(); await a.c.disconnect(); await p; assert.ok(Date.now() - t < 8000); assert.equal(a.con().phase, 'off'); assert.equal(a.con().error, null); await a.c.shutdown()
  })
  await test('macOS не дала менять прокси', async () => {
    setMac((s) => (s.deny = true)); const a = await app(); await a.c.importText(info.links.join('\n')); await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'off'); assert.match(a.con().error!.text, /не разрешила/); await a.c.shutdown()
  })
  await test('обычный пользователь без прав: весь трафик работает, настройки возвращаются', async () => {
    setMac((s) => (s.deny = true)); const a = await connect('tun'); assert.equal(await direct('site.test'), S[0]); await a.c.disconnect(); assert.equal(a.con().error, null); await a.c.shutdown()
  })
  await test('подменённое ядро не получает прав администратора', async () => {
    const a = await app(undefined, 'f'.repeat(64)); await a.c.importText(info.links.join('\n')); await a.c.setPrefs({ mode: 'tun' }); await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'off'); assert.match(a.con().error!.text, /изменён или повреждён/); await a.c.shutdown()
  })
  await test('включён другой VPN', async () => {
    const srv = (await import('node:net')).createServer().listen(10809, '127.0.0.1'); setMac((s) => (s.services[0].proxy.secureweb = { on: true, server: '127.0.0.1', port: 10809 }))
    const a = await app(); await a.c.importText(info.links.join('\n')); await a.c.connect(a.id(NL)); assert.deepEqual(a.con().error, { text: 'Сейчас включён другой VPN. Отключите его, например в Happ, и повторите', canForce: true })
    srv.close(); await sleep(100); await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'on'); await a.c.shutdown()
  })
  await test('выбранный сервер мёртв: подключились к другому', async () => { await world('/kill?i=0'); const a = await connect('tun', NL); assert.equal(a.con().server!.name, DE); await a.c.shutdown() })
  await test('без автопереключения: остаёмся и ждём', async () => {
    const a = await connect('proxy'); await a.c.setPrefs({ autoSwitch: false }); await world('/kill?i=0'); await a.until(() => a.con().phase === 'lost'); await world('/start?i=0'); await a.until(() => a.con().phase === 'on'); assert.equal(a.con().server!.name, NL); await a.c.shutdown()
  })
  await test('российские сайты напрямую', async () => {
    const a = await connect('tun'); await a.c.setPrefs({ russianDirect: true }); assert.equal(await direct('lavka.ru'), info.me); assert.equal(await direct('site.test'), S[0]); await a.c.shutdown()
    const b = await connect('proxy'); await b.c.setPrefs({ russianDirect: true }); assert.equal(await browser('https://lavka.ru/'), info.me); assert.equal(await browser('https://site.test/'), S[0]); await b.c.shutdown()
  })
  await test('свои сайты: через VPN и без него, в обоих режимах', async () => {
    for (const mode of ['tun', 'proxy'] as const) {
      const see = (h: string) => (mode === 'tun' ? direct(h) : browser(`https://${h}/`))
      const a = await connect(mode); assert.deepEqual(await a.c.routeSites('https://www.lavka.ru/скидки', 'direct'), { ok: true }); assert.equal(await see('lavka.ru'), info.me); assert.equal(await see('site.test'), S[0])
      // Свой адрес важнее готового списка. Имя при этом узнаём через VPN: домашний DNS для site.test отвечает подделкой.
      await a.c.routeSites('lavka.ru', 'vpn'); await a.c.setPrefs({ russianDirect: true }); await world('/clear'); assert.equal(await see('lavka.ru'), S[0])
      if (mode === 'tun') assert.ok((await world('/log')).dns.every((d: any) => d.at === 'vpn'), 'имя узнали мимо VPN')
      await a.c.routeSites('lavka.ru', null); await a.c.setPrefs({ russianDirect: false })
      await a.c.setRest('direct'); await a.c.routeSites('site.test', 'vpn'); assert.equal(await see('site.test'), S[0]); assert.equal(await see('lavka.ru'), info.me); assert.equal(await see('whoami.test'), info.me)
      assert.equal((await a.c.routeSites('чепуха', 'vpn')).ok, false); assert.equal(a.con().appsOutdated, false); await a.c.shutdown()
    }
  })
  await test('свои программы: через VPN и без него, TCP и UDP', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'Программы ')); const make = (name: string) => { const bin = path.join(dir, `${name}.app`, 'Contents', 'MacOS'); mkdirSync(bin, { recursive: true }); copyFileSync(process.execPath, path.join(bin, name)); return path.join(dir, `${name}.app`) }
    const G = make('Игра «Х»'), M = make('Мессенджер'); execFile('chmod', ['-R', 'a+rx', dir]); await sleep(300)
    const code = `const h=process.argv[1];require('node:https').get('https://'+h+'/',{agent:false,rejectUnauthorized:false,timeout:5000},r=>{let t='';r.on('data',b=>t+=b);r.on('end',()=>{const s=require('node:dgram').createSocket('udp4');const end=u=>{console.log(t+' '+u);process.exit()};s.on('message',m=>end(String(m).split(':')[0]));setTimeout(()=>end('нет'),4000);require('node:dns').lookup('game.test',4,(e,a)=>s.send('x',27015,a))})}).on('error',e=>{console.log(e.code);process.exit()})`
    const from = (p: string, host = 'whoami.test') => new Promise<string>((r) => execFile(path.join(p, 'Contents', 'MacOS', path.basename(p, '.app')), ['-e', code, host], (_e, o) => r(o.trim())))
    const both = (ip: string) => `${ip} ${ip}`, V = both(S[0]!), D = both(info.me)
    const a = await connect('proxy'); await a.c.disconnect(); await a.c.setPrefs({ mode: 'tun' }); assert.deepEqual(await a.c.routeApp(G, 'direct'), { ok: true }); await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'on', JSON.stringify(a.con().error))
    assert.equal(await from(G), D); assert.equal(await from(M), V); assert.equal(await direct('site.test'), S[0]); assert.equal(a.con().appsOutdated, false)
    // Адрес важнее программы.
    await a.c.routeSites('lavka.ru', 'vpn'); assert.equal((await from(G, 'lavka.ru')).split(' ')[0], S[0]); await a.c.routeSites('lavka.ru', null)
    // Общее правило меняется на ходу, программы ждут нового подключения.
    await a.c.setRest('direct'); assert.equal(await direct('lavka.ru'), info.me); assert.equal(await from(M), D)
    await a.c.routeApp(M, 'vpn'); assert.equal(a.con().appsOutdated, true); assert.equal(await from(M), D); await a.c.reconnect(); assert.equal(a.con().phase, 'on'); assert.equal(a.con().appsOutdated, false); assert.equal(a.con().server!.name, NL)
    assert.equal(await from(M), V); assert.equal(await from(G), D); assert.equal(await direct('lavka.ru'), info.me)
    // Правила переживают смену сервера и не попадают в счёт VPN.
    await a.c.connect(a.id(SE)); assert.equal(await from(M), both(S[3]!)); assert.equal(await from(G), D)
    writeFileSync('/var/tmp/fakemac/osascript', 'cancel'); await a.c.routeApp(M, null); await a.c.reconnect(); assert.equal(a.con().phase, 'off'); assert.match(a.con().error!.text, /Пароль не введён/); await a.c.shutdown()
  })
  await test('авто с нуля и подбор при включённом VPN', async () => {
    await world('/kill?i=0'); const a = await connect('tun', null); assert.notEqual(a.con().server!.name, NL); assert.equal(a.c.state().servers.find((s) => s.name === NL)!.quality!.ok, false)
    await world('/start?i=0'); await world('/clear'); await a.c.search(); const s = a.c.state(); assert.equal(s.servers.filter((x) => x.quality?.tier === 'final').length, 4); assert.ok(s.searchNote && !s.searchNote.bad, JSON.stringify(s.searchNote)); assert.equal(a.con().phase, 'on')
    // Замер каждого сервера обязан прийти с его собственного адреса, а не из туннеля.
    const ips = new Set((await world('/log')).site.map((r: any) => r.ip)); assert.deepEqual([...ips].sort(), [...S].sort()); await a.c.shutdown()
  })
  await test('подписка по ссылке, перезапуск приложения и сон', async () => {
    const a = await app(); assert.deepEqual(await a.c.importText('https://sub.test/sub'), { ok: true }); await a.c.connect(null); assert.equal(a.con().phase, 'on'); a.c.wake(); await sleep(1500); assert.equal(a.con().phase, 'on'); assert.match(await browser('https://site.test/'), /^198/); await a.c.shutdown()
    const text = readdirSync(a.dir).map((f) => { try { return readFileSync(path.join(a.dir, f), 'latin1') } catch { return '' } }).join(''); assert.ok(!text.includes('vless://') && !text.includes('sub.test'))
    const b = await app(a.dir); assert.equal(b.c.state().servers.length, 4); assert.equal(b.c.state().source!.canRefresh, true); assert.ok(b.c.state().servers[0]!.quality?.ok); await b.c.refresh(); assert.equal(b.c.state().servers.length, 4); await b.c.shutdown()
  })
  await test('«Связка ключей»: старый файл читается прежним способом и сразу пересохраняется', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ключи ')); const s = { url: null, name: 'n', kind: 'text' as const, body: 'vless://секрет', updatedAt: 1, quality: {}, last: null }
    assert.equal(new Store(dir, cipher).save(s), true); const file = path.join(dir, 'subscription.bin'); const old = readFileSync(file)
    assert.deepEqual(new Store(dir, await keychainCipher(cipher)).load(), s); assert.notDeepEqual(readFileSync(file), old); assert.equal(readFileSync(file).subarray(0, 2).toString(), 'T1')
    const broken = { ...cipher, decrypt: () => { throw new Error('прежний способ больше не нужен') } }; assert.deepEqual(new Store(dir, await keychainCipher(broken)).load(), s)
    writeFileSync('/var/tmp/fakemac/keychain', 'f'.repeat(64)); const other = new Store(dir, await keychainCipher(broken)); assert.equal(other.load(), null); assert.equal(other.locked, true)
  })
  await test('смена Wi-Fi на кабель', async () => {
    const a = await connect('tun'); await world('/swap?from=en0&to=en7'); await a.until(() => a.con().log.some((l) => l.text.includes('Сеть изменилась')), 25_000); await a.until(() => a.con().phase === 'on'); await sleep(500); assert.equal(await direct('site.test'), S[0]); assert.equal(a.con().server!.name, NL); assert.ok((await game(3)).length === 3); await a.c.shutdown(); await world('/swap?from=en7&to=en0'); await sleep(600)
  })
  await test('игра во время смены сервера: тот же сокет снова получает ответы', async () => {
    const a = await connect('tun'); const s = dgram.createSocket('udp4'); const got: { t: number; from: string }[] = []; s.on('message', (m) => got.push({ t: Date.now(), from: String(m).split(':')[0]! }))
    const ip = (await dns.lookup('game.test', 4)).address; const timer = setInterval(() => s.send('ход', 27015, ip), 50)
    await sleep(2500); const before = got.length; await world('/kill?i=0'); await a.until(() => a.con().server?.name !== NL && a.con().phase === 'on'); await sleep(2500); clearInterval(timer); s.close()
    const gaps = got.slice(1).map((x, i) => x.t - got[i]!.t); console.log('   ответов до обрыва', before, 'всего', got.length, 'самый долгий перерыв', (Math.max(...gaps) / 1000).toFixed(1), 'с, адреса', [...new Set(got.map((x) => x.from))].join(' → '))
    assert.ok(got.at(-1)!.t > Date.now() - 1000 && got.at(-1)!.from !== S[0], 'после переключения игра не ожила'); await a.c.shutdown()
  })
  await test('большая загрузка не прерывается проверками запасных', async () => {
    const a = await connect('tun'); const t = Date.now(); for (let i = 0; i < 10; i++) { const n = await new Promise<number>((r) => { let n = 0; https.get('https://site.test/big', { agent: false, ca: info.ca }, (x) => { x.on('data', (b) => (n += b.length)); x.on('end', () => r(n)); x.on('error', () => r(-1)) }) }); assert.equal(n, 20 << 20) }
    console.log('   200 МБ за', ((Date.now() - t) / 1000).toFixed(1), 'с'); assert.equal(a.con().server!.name, NL); assert.ok(a.con().pings.every((p) => p.ms !== null)); await a.c.shutdown()
  })
  for (const mode of ['proxy', 'tun'] as const) await test(`${mode}: счётчик трафика считает только VPN и переживает смену сервера`, async () => {
    const load = (host: string) => mode === 'tun'
      ? new Promise<number>((r) => { https.get(`https://${host}/big`, { agent: false, ca: info.ca, checkServerIdentity: () => undefined }, (x) => { let n = 0; x.on('data', (b) => (n += b.length)); x.on('end', () => r(n)) }).on('error', () => r(-1)) })
      : new Promise<number>((r) => execFile('curl', ['-sk', '--http1.1', '-m', '20', '-o', '/dev/null', '-w', '%{size_download}', '-x', `http://127.0.0.1:${mac().services[0].proxy.secureweb.port}`, `https://${host}/big`], (_e, out) => r(Number(out))))
    const MB = 1 << 20, big = 20 * MB, near = (n: number, want: number) => assert.ok(n >= want && n < want + MB, `${n} вместо ${want}`)
    const a = await connect(mode); await a.until(() => a.con().traffic !== null); await sleep(6000); assert.ok(a.con().traffic!.down < 100_000, `проверки попали в счёт: ${a.con().traffic!.down}`)
    assert.equal(await load('site.test'), big); await sleep(4500); near(a.con().traffic!.down, big); assert.ok(a.con().traffic!.up < MB)
    await a.c.connect(a.id(SE)); assert.equal(a.con().server!.name, SE); near(a.con().traffic!.down, big)
    assert.equal(await load('site.test'), big); await a.c.connect(a.id(NL)); near(a.con().traffic!.down, 2 * big)
    await a.c.setPrefs({ russianDirect: true }); await sleep(1500); assert.equal(await load('lavka.ru'), big); await sleep(4500); near(a.con().traffic!.down, 2 * big); console.log('   насчитано', JSON.stringify(a.con().traffic))
    await a.c.disconnect(); await a.c.connect(a.id(NL)); assert.ok((a.con().traffic?.down ?? 0) < 100_000, 'новое подключение начинается с нуля'); await a.c.shutdown()
  })
  // ───── защита программ, которые нельзя выпускать без VPN ─────
  const programs = mkdtempSync(path.join(os.tmpdir(), 'Защита ')); const C = path.join(programs, 'Claude.app'), T = path.join(programs, 'Другая.app')
  for (const p of [C, T]) { mkdirSync(path.join(p, 'Contents', 'MacOS'), { recursive: true }); copyFileSync(process.execPath, path.join(p, 'Contents', 'MacOS', 'x')) } execFile('chmod', ['-R', 'a+rx', programs]); await sleep(300)
  // Без остановки стучится на сайт по TCP и UDP, как программа, которая переподключается изо всех сил. Числовой адрес: DNS не должен её тормозить.
  const knock = (p: string, mark: string) => { const ch = spawn(path.join(p, 'Contents', 'MacOS', 'x'), ['-e', `const u=require('node:dgram').createSocket('udp4');u.on('error',()=>{});setInterval(()=>{const r=require('node:http').get({host:'198.51.100.10',path:'/${mark}',agent:false,timeout:1500},x=>x.resume());r.on('timeout',()=>r.destroy());r.on('error',()=>{});${mark === 'guard' ? "u.send('x',27015,'198.51.100.10',()=>{})" : ''}},40)`], { stdio: 'ignore' }); return () => void ch.kill('SIGKILL') }
  const seen = async (mark: string) => [...new Set((await world('/log')).site.filter((r: any) => r.path === `/${mark}`).map((r: any) => r.ip))] as string[]
  const noLeak = async (what: string) => { assert.ok(!(await seen('guard')).includes(info.me), `${what}: TCP ушёл мимо VPN`); assert.ok(!(await world('/log')).udp.includes(info.me), `${what}: UDP ушёл мимо VPN`) }
  const protect = async (dir?: string) => { const a = await app(dir); await a.c.importText(info.links.join('\n')); await a.c.setPrefs({ mode: 'tun' }); assert.deepEqual(await a.c.routeApp(C, 'guard'), { ok: true }); await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'on', JSON.stringify(a.con().error)); assert.deepEqual(a.con().guard, { state: 'on', all: false, apps: ['Claude'] }); return a }
  const rootCore = "ps -eo pid,user,args | grep 'tonnel-core run -config /var/run' | grep -v grep"
  const killRoot = async () => { const pid = (await execOut(rootCore)).trim().split(/\s+/)[0]; assert.ok(pid, 'ядро туннеля не найдено'); await execOut(`sudo -n /bin/sh -c 'kill -9 ${pid}'`) }
  const crash = async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'авария ')); const child = spawn(process.execPath, [import.meta.filename, 'ДЕРЖАТЬ', 'guard', dir, C], { stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise<void>((r) => child.stdout!.on('data', (b) => String(b).includes('ПОДКЛЮЧЕНО') && r())); await world('/clear'); const stop = knock(C, 'guard'), stopOther = knock(T, 'other'); await sleep(1500); assert.deepEqual(await seen('guard'), [S[0]])
    child.kill('SIGKILL'); const t = Date.now(); while (!(await seen('other')).includes(info.me)) { if (Date.now() - t > 15_000) throw new Error('остальные программы остались без интернета'); await sleep(100) } console.log('   остальные снова в сети за', ((Date.now() - t) / 1000).toFixed(1), 'с')
    return { dir, stop: () => { stop(); stopOther() } }
  }
  await test('защита: программа идёт через VPN вопреки правилам, отключение всё убирает', async () => {
    const a = await protect(); await a.c.setPrefs({ russianDirect: true }); await a.c.setRest('direct'); await a.c.routeSites('198.51.100.10', 'direct'); await world('/clear')
    const stop = knock(C, 'guard'), stopOther = knock(T, 'other'); await sleep(2000); assert.deepEqual(await seen('guard'), [S[0]]); 
    // Изредка ядро не успевает узнать, чьё это соединение. Такое идёт через VPN: ошибка в безопасную сторону, но она должна оставаться редкой.
    const other = (await world('/log')).site.filter((r: any) => r.path === '/other'), missed = other.filter((r: any) => r.ip !== info.me).length; console.log('   не узнано соединений', missed, 'из', other.length); assert.ok(other.length > 20 && missed / other.length < 0.1); await noLeak('при работе VPN'); stop(); stopOther()
    await a.c.connect(a.id(SE)); assert.equal(a.con().server!.name, SE); await a.c.disconnect(); assert.equal(a.con().guard, null); assert.equal(a.con().error, null); assert.equal(await direct('lavka.ru'), info.me); await a.c.shutdown()
  })
  await test('защита: приложение убито, программа закрыта, остальные работают, новое подключение без щели', async () => {
    const { dir, stop } = await crash(); await sleep(3000); await noLeak('после аварии'); assert.equal(await direct('lavka.ru'), info.me); assert.deepEqual(dnsNow(), ['192.168.77.1'])
    const a = await app(dir); assert.deepEqual(a.con().guard, { state: 'held', all: false, apps: ['Claude'] }); assert.equal((await a.c.setPrefs({ mode: 'proxy' })).ok, false)
    // Пароль не ввели: защита на месте.
    writeFileSync('/var/tmp/fakemac/osascript', 'cancel'); await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'off'); assert.match(a.con().error!.text, /Пароль не введён/); assert.equal(a.con().guard?.state, 'held'); writeFileSync('/var/tmp/fakemac/osascript', 'ok')
    await a.c.connect(a.id(NL)); assert.equal(a.con().phase, 'on', JSON.stringify(a.con().error)); assert.equal(a.con().guard?.state, 'on'); await sleep(1500); await noLeak('при новом подключении'); assert.equal(await direct('site.test'), S[0]); stop(); await a.c.shutdown()
  })
  await test('защита: после аварии снимается по просьбе', async () => {
    const { dir, stop } = await crash(); const a = await app(dir); await noLeak('до снятия'); assert.deepEqual(await a.c.release(), { ok: true }); assert.equal(a.con().guard, null); await sleep(500); assert.ok((await seen('guard')).includes(info.me)); stop(); await a.c.shutdown()
  })
  await test('защита: ядро туннеля убито, мимо VPN не ушло ничего, VPN вернулся сам', async () => {
    const a = await protect(); await world('/clear'); const stop = knock(C, 'guard'), stopOther = knock(T, 'other')
    for (let i = 0; i < 3; i++) { await sleep(1000); await killRoot(); const t = Date.now(); while (!(await seen('other')).length || (await direct('site.test')) !== S[0]) { if (Date.now() - t > 15_000) throw new Error('туннель не вернулся'); await sleep(200) } } await a.until(() => a.con().phase === 'on')
    await noLeak('пока туннель поднимался'); assert.deepEqual(await seen('other'), [S[0]]); assert.equal(await direct('site.test'), S[0]); stop(); stopOther(); await a.c.shutdown()
  })
  await test('защита: туннель не поднимается совсем, а потом исчезает и страж', async () => {
    const a = await protect(); await world('/clear'); const stop = knock(C, 'guard'); const wrapper = '/var/run/tonnel.*/tonnel-core'
    await execOut(`sudo -n /bin/sh -c 'for f in ${wrapper}; do mv $f $f.off; done'`); await killRoot(); await a.until(() => a.con().phase === 'off', 60_000); assert.deepEqual(a.con().guard, { state: 'held', all: true, apps: ['Claude'] }); assert.match(await direct('lavka.ru'), /ошибка/); await noLeak('без туннеля')
    await execOut(`sudo -n /bin/sh -c 'pkill -9 -f "[m]ktemp -d /var/run/tonnel"'`); assert.deepEqual(await a.c.release(), { ok: true }); assert.equal(a.con().guard, null); assert.match(readFileSync('/var/tmp/fakemac/prompts', 'utf8'), /снять защиту/); assert.equal(await direct('lavka.ru'), info.me); stop(); await a.c.shutdown()
  })
  await test('защита: переподключение и обновление приложения без щели', async () => {
    const a = await protect(); await world('/clear'); const stop = knock(C, 'guard'); await a.c.routeApp(T, 'direct'); await a.c.reconnect(); assert.equal(a.con().phase, 'on'); assert.equal(a.con().guard?.state, 'on'); await noLeak('при переподключении')
    await a.c.shutdown(true); const b = await app(a.dir); assert.equal(b.con().guard?.state, 'held'); await b.c.resume(); assert.equal(b.con().phase, 'on'); await noLeak('при обновлении')
    // Отметку сняли: при переподключении защита уходит.
    await b.c.routeApp(C, null); await b.c.reconnect(); assert.equal(b.con().phase, 'on'); assert.equal(b.con().guard, null); assert.equal(await barrierUp(), false); stop(); await b.c.shutdown()
  })
  if (only === 'ДЕРЖАТЬ' && process.argv[3] === 'guard') { const a = await app(process.argv[4]); await a.c.importText(info.links.join('\n')); await a.c.setPrefs({ mode: 'tun' }); await a.c.routeApp(process.argv[5]!, 'guard'); await a.c.connect(a.id(NL)); assert.equal(a.con().guard?.state, 'on'); console.log('ПОДКЛЮЧЕНО'); await sleep(1e8) }
  if (only === 'ДЕРЖАТЬ' && process.argv[4] === 'подбор') { await research(process.argv[3] as VpnMode); console.log('ПОДКЛЮЧЕНО'); await sleep(1e8) }
  if (only === 'ДЕРЖАТЬ') { await connect(process.argv[3] as VpnMode); console.log('ПОДКЛЮЧЕНО'); await sleep(1e8) }
  if (how === '--one') assert.equal(passed, 1); else if (how !== '--list') console.log(`\nПройдено: ${passed}`)
} catch { process.exitCode = 1 }
function execOut(c: string) { return new Promise<string>((r) => execFile('/bin/sh', ['-c', c], (_e, o) => r(o))) }
void existsSync
process.exit()
