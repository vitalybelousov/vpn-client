// Проверки подключения в настоящей Windows: настоящие реестр, маршруты, драйвер туннеля и защита. Ничего не подменено, кроме серверов.
// Меняет сетевые настройки компьютера, поэтому только на одноразовой машине: node tests/win/client.ts [часть названия]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Controller } from '../../src/main/controller.ts'
import { DeviceRegistry } from '../../src/main/import/device.ts'
import { Guard } from '../../src/main/mac/guard.ts'
import { Hold } from '../../src/main/mac/hold.ts'
import { Store } from '../../src/main/store.ts'
import { sys } from '../../src/main/system.ts'
import { barrierUp, readProxy } from '../../src/main/win/network.ts'
import type { VpnMode } from '../../src/shared/vpn.ts'
import { CORE, LAB, program, ps, run, sleep, world } from './world.ts'

const cipher = { available: () => true, encrypt: (t: string) => Buffer.from(t).map((b) => b ^ 90) as Buffer, decrypt: (d: Buffer) => Buffer.from(d.map((b) => b ^ 90)).toString() }
const NL = '🇳🇱 Нидерланды', DE = '🇩🇪 Германия'
const SITE = 'https://example.com/', OTHER = 'https://www.wikipedia.org/'

/** Всё, что открыла проверка: если она не прошла, следующей это мешать не должно. */
const opened: Controller[] = []
async function app(dir = mkdtempSync(path.join(os.tmpdir(), 'тест клиента ')), core = CORE) {
  const c = new Controller({ coreBinary: core, coreSha256: null, version: 'тест', testMode: true, store: new Store(dir, cipher), guard: new Guard(dir, sys.keeper), hold: new Hold(dir), device: new DeviceRegistry(path.join(dir, 'device.json')), onState: () => {}, notify: () => {} })
  await c.start(); opened.push(c)
  const con = () => c.state().connection
  const until = async (f: () => boolean, ms = 30_000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error(`Не дождались: ${f} ${JSON.stringify({ phase: con().phase, error: con().error, log: con().log.slice(0, 5).map((l) => l.text) })}`); await sleep(50) } }
  const connect = async (name: string | null = NL) => { await c.connect(name && c.state().servers.find((s) => s.name === name)!.id); assert.equal(con().phase, 'on', JSON.stringify([con().error, con().log.map((l) => l.text)])) }
  return { c, dir, con, until, connect }
}

// Приложение отдельным процессом: его можно убить, как это сделал бы сбой.
if (process.argv[2] === '--child') {
  const a = await app(process.argv[4]); await a.c.setPrefs({ mode: process.argv[3] as VpnMode })
  await a.connect(); console.log('ГОТОВО'); setInterval(() => {}, 1000)
} else {
  const w = await world(), [nl] = w.servers
  const links = w.servers.map((s) => s.link).join('\n')
  const safe = program('Защищённая'), free = program('Обычная'), aside = program('Мимо')
  const settings = async () => { const { raw } = await readProxy(); return raw }
  const once = () => ps(`(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce' -EA 0).Tonnel`)
  const tuns = () => Object.keys(os.networkInterfaces()).filter((n) => n.startsWith('tonnel'))
  const wait = async (what: string, f: () => boolean | Promise<boolean>, ms = 20_000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error(`Не дождались: ${what}`); await sleep(150) } return Date.now() - t }
  /** Прошёл ли запрос через наш сервер. null: не дошёл вовсе. */
  const via = async (p: { get(u: string): Promise<string | null> }, url: string): Promise<'vpn' | 'direct' | null> => {
    const from = w.servers.map((s) => s.seen.length); const ip = await p.get(url); await sleep(150)
    if (!ip) return null
    return w.servers.some((s, i) => s.seen.slice(from[i]).some((x) => x.includes(ip) || x.includes(new URL(url).hostname))) ? 'vpn' : 'direct'
  }
  const child = async (mode: VpnMode, dir: string) => {
    const p = spawn(process.execPath, [import.meta.filename, '--child', mode, dir], { stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; p.stdout.on('data', (b) => (out += b))
    await wait('приложение подключилось', () => { if (p.exitCode !== null) throw new Error(`приложение вышло: ${out}`); return out.includes('ГОТОВО') }, 60_000); return p
  }
  const cores = async () => (await run('tasklist.exe', ['/FI', 'IMAGENAME eq tonnel-core.exe', '/FO', 'CSV', '/NH'])).out.split('\n').filter((l) => l.includes('tonnel-core')).length
  const before = await settings()
  const clean = async () => {
    await wait('ядра закрыты', async () => (await cores()) === 0); assert.deepEqual(tuns(), [], 'остался туннель'); assert.equal(await barrierUp(), false, 'остались запасные маршруты')
    assert.deepEqual(await settings(), before, 'прокси не вернулся'); assert.equal(await once(), '', 'осталось задание на вход'); await wait('папка ядра убрана', () => !existsSync('C:\\Program Files\\Tonnel Core'), 40_000)
    assert.equal(await via(free, SITE), 'direct', 'после отключения сайт должен открываться напрямую')
  }
  let failed = 0
  /** Папки приложений, которые убивали: после неудачной проверки за ними могла остаться защита, а с ней и закрытый интернет. */
  const used: string[] = []
  const only = new RegExp(process.argv[2] ?? '.')
  const test = async (name: string, f: () => Promise<void>) => {
    if (!only.test(name)) return
    const t = Date.now(); opened.length = used.length = 0
    try { await f(); await clean(); console.log(`✓ ${name} (${((Date.now() - t) / 1000).toFixed(1)} с)`) } catch (e) {
      failed++; console.log(`✗ ${name}\n`, e)
      for (const v of ['-4', '-6']) console.log((await run(free.exe, [v, '-s', '-v', '-m', '6', '-o', 'NUL', SITE])).out.split(/\r?\n/).filter((l) => l.startsWith('*')).slice(0, 12).join('\n'))
      console.log((await run('route.exe', ['print', '-4'])).out.slice(0, 5000)); console.log(await ps('Get-Process powershell,tonnel-core -EA 0 | Format-Table Id,Name,Path -Auto | Out-String -Width 200; Get-ChildItem "C:\\Program Files\\Tonnel Core" -Recurse -EA 0 | Format-Table FullName,Length -Auto | Out-String -Width 200'))
      for (const dir of used) await app(dir).catch(() => {})
      for (const c of opened) { await c.shutdown().catch(() => {}); await c.release().catch(() => {}) }
    }
  }
  const ready = async (mode: VpnMode, dir?: string) => { const a = await app(dir); if (!a.c.state().source) assert.deepEqual(await a.c.importText(links), { ok: true }); await a.c.setPrefs({ mode }); return a }

  // Готовое приложение само прочитает подписку и правила из этой папки.
  const prepared = async (mode: VpnMode, rules: (a: Awaited<ReturnType<typeof app>>) => Promise<unknown> = async () => {}) => { const a = await ready(mode); await rules(a); await a.c.shutdown(); used.push(a.dir); return a.dir }
  const guardSafe = async (a: Awaited<ReturnType<typeof app>>) => assert.deepEqual(await a.c.routeApp(safe.exe, 'guard'), { ok: true })
  /** Всё это время защищённая программа стучится на сайт. Возвращает, сколько раз она прошла мимо VPN. */
  const watchLeaks = () => { let on = true, leaks = 0, through = 0, blocked = 0; const done = (async () => { while (on) { const r = await via(safe, 'https://www.iana.org/'); if (r === 'direct') leaks++; else if (r === 'vpn') through++; else blocked++ } })(); return async () => { on = false; await done; return { leaks, through, blocked } } }

  await test('прокси: программы Windows идут через VPN, настройки возвращаются слово в слово', async () => {
    const a = await ready('proxy'); await a.connect()
    const now = await readProxy(); assert.equal(now.proxies.secureweb.enabled, true); assert.match(await once(), /reg\.exe import/)
    nl!.seen.length = 0; await ps(`Invoke-WebRequest -UseBasicParsing ${SITE} | Out-Null`); assert.ok(nl!.seen.some((x) => x.includes('example.com')), `через сервер прошло: ${nl!.seen}`)
    await a.c.disconnect(); assert.equal(a.con().error, null); await a.c.shutdown()
  })
  await test('прокси: приложение убито, сторож всё вернул', async () => {
    const p = await child('proxy', await prepared('proxy')); assert.notDeepEqual(await settings(), before); p.kill()
    const ms = await wait('прокси вернулся', async () => JSON.stringify(await settings()) === JSON.stringify(before)); console.log(`   за ${(ms / 1000).toFixed(1)} с`)
  })
  await test('прокси: компьютер выключили, настройки возвращает вход в Windows', async () => {
    const a = await ready('proxy'); await a.connect(); const cmd = await once()
    // Выключение убивает и приложение, и сторожа. Остаётся только то, что записано на диске и в реестре.
    const m = /^(\S+) import "(.+)"$/.exec(cmd)!; assert.ok(existsSync(m[2]!)); assert.equal((await run(m[1]!, ['import', m[2]!])).code, 0); assert.deepEqual(await settings(), before); assert.equal(await once(), ''); await a.c.shutdown()
  })
  await test('прокси: чужой прокси, включённый позже, не трогаем', async () => {
    const a = await ready('proxy'); await a.connect(); await run('reg.exe', ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer', '/d', 'other.example:3128', '/f'])
    await a.c.shutdown(); assert.equal((await readProxy()).proxies.web.server, 'other.example')
    for (const [k, v] of Object.entries({ ProxyEnable: before?.ProxyEnable, ProxyServer: before?.ProxyServer, ProxyOverride: before?.ProxyOverride })) { const key = ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', k]; if (v === undefined) await run('reg.exe', ['delete', ...key, '/f']); else if (k === 'ProxyEnable') await run('reg.exe', ['add', ...key, '/t', 'REG_DWORD', '/d', String(parseInt(v.slice(6), 16)), '/f']) }
  })
  await test('прокси: сервер умер, переключились сами', async () => {
    const a = await ready('proxy'); await a.connect(); await sleep(2500); await nl!.stop(); await a.until(() => a.con().server?.name === DE && a.con().phase === 'on'); await nl!.start(); await a.c.shutdown()
  })

  await test('туннель: сайты и DNS идут через VPN, выбранные сайты и программы мимо', async () => {
    const a = await ready('tun'); assert.deepEqual(await a.c.routeApp(aside.exe, 'direct'), { ok: true }); assert.deepEqual(await a.c.routeSites('example.org', 'direct'), { ok: true })
    // Пакеты на порт DNS смотрим прямо на сетевой карте: мимо туннеля не должен уйти ни один. Обмен внутри самого туннеля не в счёт.
    let text = ''
    const dns = async (f: () => Promise<void>) => {
      await run('pktmon.exe', ['filter', 'remove']); await run('pktmon.exe', ['filter', 'add', 'dns', '-p', '53']); await run('pktmon.exe', ['start', '--capture', '--comp', 'nics', '--file-name', `${LAB}\\dns.etl`])
      try { await f() } finally { await run('pktmon.exe', ['stop']) }
      await run('pktmon.exe', ['etl2txt', `${LAB}\\dns.etl`, '--out', `${LAB}\\dns.txt`])
      text = readFileSync(`${LAB}\\dns.txt`, 'utf16le'); return text.split('\n').filter((l) => /\.53(:| >)/.test(l) && !/\b172\.19\.0\.\d/.test(l))
    }
    const lookup = (name: string) => ps(`(Resolve-DnsName -Type A -DnsOnly ${name}).Count`)
    const seen = await dns(async () => { await run('nslookup.exe', [`${Date.now()}.example.com`]); await sleep(1000) }); assert.ok(seen.length, `перехват не видит даже обычных запросов: ${text.slice(0, 3000)}`)
    const t = Date.now(); await a.connect(); console.log(`   подключение за ${((Date.now() - t) / 1000).toFixed(1)} с`)
    const leaked = await dns(async () => { assert.equal(await via(free, SITE), 'vpn'); assert.equal(await via(free, OTHER), 'vpn'); assert.notEqual(await lookup('www.python.org'), '') })
    assert.deepEqual(leaked, [], 'DNS ушёл мимо туннеля')
    assert.equal(await via(aside, OTHER), 'direct', 'программа «без VPN»'); assert.equal(await via(free, 'https://example.org/'), 'direct', 'сайт «без VPN»')
    const v6 = await run('curl.exe', ['-6', '-s', '-m', '4', 'https://ipv6.google.com/']); assert.notEqual(v6.code, 0, 'IPv6 ушёл мимо')
    await a.c.disconnect(); assert.equal(a.con().error, null); await a.c.shutdown()
  })
  await test('опыт', async () => {
    const a = await ready('tun'); let bad = 0
    const f = '%{http_code} имя %{time_namelookup} связь %{time_connect} защита %{time_appconnect} всего %{time_total}'
    for (let i = 0; i < 14 && bad < 2; i++) {
      const host = ['example.com', 'www.wikipedia.org', 'www.python.org', 'www.iana.org', 'nodejs.org', 'github.com'][i % 6]!
      const t0 = Date.now(); for (const s of w.servers) s.raw.length = 0
      await a.connect(); const t = Date.now()
      const out = await Promise.all([run(free.exe, ['-s', '-o', 'NUL', '-m', '15', '-w', f, `https://${host}/`]), run(aside.exe, ['-s', '-o', 'NUL', '-m', '15', '--interface', w.ip, '-w', f, 'https://1.1.1.1/'])])
      console.log(`${i} ${host} подключение ${t - t0}\n   vpn ${out[0]!.out}\n   мимо ${out[1]!.out}`)
      if (Date.now() - t > 2500 || t - t0 > 9000) { bad++; console.log('с', t0 % 1e6, 'вкл', t % 1e6, a.con().log.slice(0, 12).map((l) => l.text)); for (const s of w.servers) { console.log('СЕРВЕР'); console.log(s.raw.slice(-150).join('\n')) } }
      await a.c.disconnect()
    }
    await a.c.shutdown()
  })
  await test('туннель: сервер умер, переключились сами; сервер сменил человек', async () => {
    const a = await ready('tun'); await a.connect(); await sleep(2500); await nl!.stop(); await a.until(() => a.con().server?.name === DE && a.con().phase === 'on'); assert.equal(await via(free, SITE), 'vpn'); await nl!.start()
    await a.connect(NL); assert.equal(a.con().server!.name, NL); assert.equal(await via(free, SITE), 'vpn'); await a.c.shutdown()
  })
  await test('туннель: ядро туннеля упало и поднялось само', async () => {
    const a = await ready('tun'); await a.connect(); const pid = await ps(`Get-Content 'C:\\Program Files\\Tonnel Core\\*\\pid'`); await run('taskkill.exe', ['/F', '/PID', pid]); await wait('туннель пропал', () => tuns().length === 0); await a.until(() => a.con().phase === 'on' && tuns().length === 1, 40_000); await wait('сайт снова через VPN', async () => (await via(free, SITE)) === 'vpn'); await a.c.shutdown()
  })
  await test('туннель: приложение убито, интернет вернулся сам', async () => {
    const p = await child('tun', await prepared('tun')); assert.equal(await via(free, SITE), 'vpn'); p.kill(); const ms = await wait('сайт открылся напрямую', async () => (await via(free, SITE)) === 'direct', 30_000); console.log(`   за ${(ms / 1000).toFixed(1)} с`)
  })
  await test('туннель: подменённое ядро права администратора не получает', async () => {
    const dir = path.join(LAB, 'подмена'); mkdirSync(dir, { recursive: true }); for (const f of readdirSync(path.dirname(CORE))) copyFileSync(path.join(path.dirname(CORE), f), path.join(dir, f))
    const a = await ready('tun'); await a.c.shutdown(); const guard = new Guard(a.dir, sys.keeper)
    const c = new Controller({ coreBinary: path.join(dir, 'tonnel-core.exe'), coreSha256: 'ab'.repeat(32), version: 'тест', testMode: true, store: new Store(a.dir, cipher), guard, hold: new Hold(a.dir), device: new DeviceRegistry(null), onState: () => {}, notify: () => {} })
    await c.start(); await c.connect(null); assert.match(c.state().connection.error!.text, /изменён или повреждён/); await c.shutdown()
  })

  await test('защита: приложение убито, защищённая программа закрыта, остальные работают, потом защиту сняли', async () => {
    const dir = await prepared('tun', guardSafe), p = await child('tun', dir); assert.equal(await via(safe, SITE), 'vpn'); assert.equal(await via(free, SITE), 'vpn'); assert.equal(await barrierUp(), true)
    const leaks = watchLeaks(); await sleep(2000); p.kill(); const ms = await wait('обычная программа открыла сайт напрямую', async () => (await via(free, SITE)) === 'direct', 40_000); console.log(`   остальные вернулись за ${(ms / 1000).toFixed(1)} с`)
    for (let i = 0; i < 3; i++) assert.equal(await via(safe, SITE), null, 'защищённая программа вышла без VPN'); const l = await leaks(); console.log('  ', l); assert.equal(l.leaks, 0); assert.ok(l.through && l.blocked)
    const a = await app(dir); assert.equal(a.con().guard?.state, 'held'); assert.deepEqual(await a.c.release(), { ok: true }); assert.equal(await via(safe, SITE), 'direct'); await a.c.shutdown()
  })
  await test('защита: подключились снова, не открывая путь мимо VPN', async () => {
    const dir = await prepared('tun', guardSafe), p = await child('tun', dir), leaks = watchLeaks(); await sleep(1500); p.kill(); await wait('защита осталась', async () => tuns().length === 1 && (await via(free, SITE)) === 'direct', 40_000)
    const a = await app(dir); await a.connect(); assert.equal(a.con().guard?.state, 'on'); assert.equal(await via(safe, SITE), 'vpn'); assert.deepEqual(await a.c.reconnect(), { ok: true }); assert.equal(a.con().phase, 'on', JSON.stringify(a.con().error)); assert.equal(await via(safe, SITE), 'vpn')
    const l = await leaks(); console.log('  ', l); assert.equal(l.leaks, 0); await a.c.disconnect(); assert.equal(a.con().error, null); await a.c.shutdown()
  })
  await test('защита: ядро туннеля упало, мимо VPN никто не вышел', async () => {
    const a = await ready('tun'); await guardSafe(a); await a.connect(); const leaks = watchLeaks(); await sleep(1500); const pid = await ps(`Get-Content 'C:\\Program Files\\Tonnel Core\\*\\pid'`); await run('taskkill.exe', ['/F', '/PID', pid]); await wait('туннель пропал', () => tuns().length === 0); await a.until(() => a.con().phase === 'on' && tuns().length === 1, 40_000); await wait('сайт снова через VPN', async () => (await via(safe, SITE)) === 'vpn')
    const l = await leaks(); console.log('  ', l); assert.equal(l.leaks, 0); await a.c.shutdown()
  })
  await w.stop()
  writeFileSync(path.join(LAB, 'итог.txt'), String(failed))
  process.exit(failed ? 1 : 0)
}
