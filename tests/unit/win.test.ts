import assert from 'node:assert/strict'
import { test } from 'vitest'
import { freeName, releaseScript, tunScript } from '../../src/main/win/tun.ts'
import { APP_PATH, scopeOf } from '../../src/main/win/apps.ts'
import { barrierIn, bestRoute, encodeReg, parseReg, parseRoutes, parseServer, proxyApplyScript, proxyRestoreScript } from '../../src/main/win/network.ts'
import { psq } from '../../src/main/win/shell.ts'
import { buildHoldConfig, buildTunConfig } from '../../src/main/vpn/config.ts'
import { popupBounds } from '../../src/main/popup.ts'

const REG = 'Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings]\r\n"User Agent"="Mozilla"\r\n"ProxyEnable"=dword:00000001\r\n"ProxyServer"="proxy.example:3128"\r\n"ProxyOverride"="*.corp;C:\\\\x"\r\n"AutoConfigURL"=hex(2):68,00,\\\r\n  74,00\r\n\r\n[HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\ZoneMap]\r\n"ProxyServer"="чужое"\r\n'

test('настройки прокси Windows читаются и возвращаются слово в слово', async () => {
  const raw = parseReg(REG)
  assert.deepEqual(raw, { ProxyEnable: 'dword:00000001', ProxyServer: '"proxy.example:3128"', ProxyOverride: '"*.corp;C:\\\\x"', AutoConfigURL: 'hex(2):68,00,74,00' })
  const before = { service: 'Windows', raw, proxies: parseServer('proxy.example:3128', true), autoUrl: true, bypass: [] }
  const back = await proxyRestoreScript([before], 5000)
  assert.deepEqual(parseReg(back), raw)
  assert.match(back, /"Tonnel"=-/)
  assert.match(back, /^;127\.0\.0\.1:5000\r?$/m)
  // Чего раньше не было, того не будет и после. Мёртвый локальный прокси обратно не включаем.
  assert.match(await proxyRestoreScript([{ ...before, raw: {} }], 5000), /"ProxyServer"=-/)
  const dead = await proxyRestoreScript([{ ...before, proxies: parseServer('127.0.0.1:1', true) }], 5000)
  assert.equal(parseReg(dead).ProxyEnable, 'dword:00000000')
})

test('вместе с прокси остаётся задание на следующий вход', () => {
  const text = proxyApplyScript([], 5000, 'C:\\Users\\Ян Ли\\session\\restore.reg')
  assert.match(text, /"Tonnel"="[^\r\n]*reg\.exe import \\"C:\\\\Users\\\\Ян Ли\\\\session\\\\restore\.reg\\""/)
  assert.equal(encodeReg(text).subarray(0, 2).toString('hex'), 'fffe')
  assert.match(proxyApplyScript([], 5000, `C:\\${'я'.repeat(260)}`), /"Tonnel"=-/)
})

test('прокси по протоколам', () => {
  const p = parseServer('http=127.0.0.1:1080;https=127.0.0.1:1081;socks=127.0.0.1:1082', true)
  assert.deepEqual([p.web.port, p.secureweb.port, p.socksfirewall.port], [1080, 1081, 1082])
  assert.equal(parseServer('', true).web.enabled, false)
})

// Слова зависят от языка Windows, числа нет.
const TABLE = `
IPv4 таблица маршрута
Активные маршруты:
Сетевой адрес           Маска сети      Адрес шлюза       Интерфейс  Метрика
          0.0.0.0          0.0.0.0      192.168.1.1     192.168.1.23     35
          0.0.0.0          0.0.0.0         On-link        172.19.0.2      5
        127.0.0.0        255.0.0.0         On-link         127.0.0.1    331
      192.168.1.0    255.255.255.0   Связь с адресом    192.168.1.23    291
        128.0.0.0        128.0.0.0         On-link         127.0.0.1     76
Постоянные маршруты:
  Сетевой адрес            Маска    Адрес шлюза      Метрика
          0.0.0.0          0.0.0.0      192.168.1.9       1
`.replaceAll('\n', '\r\n')

test('таблица маршрутов Windows читается на любом языке', () => {
  const list = parseRoutes(TABLE)
  assert.equal(list.length, 5)
  assert.equal(bestRoute(list, '1.1.1.1')!.via, '172.19.0.2')
  assert.equal(bestRoute(list, '192.168.1.77')!.via, '192.168.1.23')
  assert.equal(bestRoute(list, '200.1.1.1')!.via, '127.0.0.1')
  assert.equal(barrierIn(list), true)
  assert.equal(barrierIn(list.slice(0, 4)), false)
})

test('правило для программы действует на её папку, но не на общую', () => {
  assert.equal(scopeOf('C:\\Users\\Ян\\AppData\\Local\\Discord\\Update.exe'), 'C:\\Users\\Ян\\AppData\\Local\\Discord\\')
  for (const p of ['C:\\Users\\Ян\\Downloads\\игра.exe', 'C:\\Users\\Ян\\Рабочий стол\\a.exe', 'C:\\Windows\\System32\\notepad.exe', 'D:\\a.exe', 'C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE']) assert.equal(scopeOf(p), p)
  for (const p of ['C:\\a\\b.exe', 'appx:OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0']) assert.match(p, APP_PATH)
  for (const p of ['/Applications/Safari.app', 'C:\\a\\b.bat', "appx:x' ; calc_2p2nqsd0c76g0"]) assert.doesNotMatch(p, APP_PATH)
})

test('туннель Windows: DNS внутри, мимо закрыт, после сбоя его нет', () => {
  const link = { port: 5000, ids: { rest: 'a', vpn: 'b', direct: 'c', guard: 'd' } }
  const apps = { vpn: [], direct: [], guard: ['C:\\Claude\\'], shared: [] }
  const on = (buildTunConfig('tonnel0', link, true, apps, 'win') as any).inbounds[0].settings
  assert.deepEqual([on.gateway, on.dns, on.autoSystemWfpBlockLeak], [['172.19.0.2/30'], ['172.19.0.1'], ['dns', 'misconfigtun']])
  const hold = buildHoldConfig('tonnel0', true, apps, 'win') as any
  assert.equal(hold.inbounds[0].settings.dns, undefined)
  assert.ok(hold.routing.rules[1].process.includes('C:/'))
  assert.equal((buildTunConfig('utun5', link, true, apps) as any).inbounds[0].settings.dns, undefined)
})

test('скрипт для администратора: чужой текст остаётся текстом', () => {
  assert.equal(psq("O'Нил ’; calc"), "'O''Нил ’’; calc'")
  const s = tunScript({ id: 'x', core: "C:\\Users\\O'Нил\\tonnel-core.exe", sha256: 'aa', driverSha256: 'bb', config: '{}', name: 'tonnel0', stopFile: 'C:\\s', appPid: 1, hold: null, takeover: false })
  assert.ok(s.includes("'C:\\Users\\O''Нил\\tonnel-core.exe'") && s.includes("'C:\\Users\\O''Нил\\wintun.dll'"))
  assert.match(releaseScript(), /Barrier-Down/)
  assert.equal(freeName(['tonnel0'], ['Ethernet', 'tonnel1']), 'tonnel2')
})

test('окошко встаёт над панелью задач Windows', () => {
  const b = popupBounds({ x: 1700, y: 1040, width: 24, height: 40 }, { x: 0, y: 0, width: 1920, height: 1040 }, 420)
  assert.equal(b.y + b.height, 1036)
})
