import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { hasGlobalIpv6 } from '../mac/network.ts'
import { SystemError } from '../mac/shell.ts'
import { tunIsUp, until, type TunHandle, type TunOptions } from '../mac/tun.ts'
import { barrierRoutes, buildHoldConfig, buildTunConfig, TUN_LOCAL } from '../vpn/config.ts'
import { barrierUp } from './network.ts'
import { POWERSHELL, powershell, psq } from './shell.ts'

const DRIVER = 'wintun.dll'
const sum = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Запасные маршруты в никуда: через сетевую карту номер 1, то есть обратно в сам компьютер. После перезагрузки их нет. */
const routes = (what: 'add' | 'delete', v6: boolean) => barrierRoutes(v6).map((n) => `interface ipv${v6 ? 6 : 4} ${what} route ${n} 1 store=active`)
// Приложение судит о них по последнему маршруту IPv4, поэтому он ставится и убирается последним.
const UP = [...routes('add', true), ...routes('add', false)]
const DOWN = [...routes('delete', true), ...routes('delete', false)]

/**
 * Общее начало для всего, что выполняется с правами администратора. Рабочая папка лежит в Program Files:
 * писать туда может только администратор, поэтому подменить ядро или вмешаться в защиту другая программа не может.
 */
const base = (id: string) => `$ErrorActionPreference='Stop'
$root=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Tonnel Core'
$dir=Join-Path $root ${psq(id)}
[void][IO.Directory]::CreateDirectory($dir)
$netsh=Join-Path ([Environment]::SystemDirectory) 'netsh.exe'
$s=@{ core=$null; keep=$true; hold=$false }
function Reply($t) { try { $b=[Text.Encoding]::ASCII.GetBytes("$t\`n"); $p.Write($b, 0, $b.Length); $p.Flush() } catch {} }
function Routes($name, $lines) { $f=Join-Path $dir $name; [IO.File]::WriteAllLines($f, [string[]]$lines); & $netsh -f $f | Out-Null }
function Barrier-Up { Routes 'up.txt' @(${UP.map(psq).join(',')}) }
function Barrier-Down { Routes 'down.txt' @(${DOWN.map(psq).join(',')}) }
function Clean($d) { try { [IO.Directory]::Delete($d, $true) } catch {} }
# Просит прежних стражей уйти. 'keep' — не открывая запасные маршруты. Кто не ушёл сам, того уже нет: закрываем его ядро.
function Retire($last) {
  foreach ($d in [IO.Directory]::GetDirectories($root)) {
    if ($d -eq $dir) { continue }
    $f=Join-Path $d 'pid'
    if ([IO.File]::Exists($f)) {
      try { [IO.File]::WriteAllText((Join-Path $d 'next'), $last) } catch {}
      for ($n=0; $n -lt 40 -and [IO.File]::Exists($f); $n++) { Start-Sleep -Milliseconds 200 }
      if ([IO.File]::Exists($f)) {
        try { $q=[Diagnostics.Process]::GetProcessById([int][IO.File]::ReadAllText($f)); if ($q.ProcessName -eq 'tonnel-core') { $q.Kill(); [void]$q.WaitForExit(5000) } } catch {}
        try { [IO.File]::Delete($f) } catch {}
      }
    }
    Clean $d
  }
}
`

/**
 * Часть с правами администратора. Как и на Mac, она намеренно глухая: не слушает порты и не принимает команд.
 * Умеет одно: поднять туннель, а когда приложение исчезнет или попросит, убрать всё за собой.
 * Если есть программы, которые нельзя выпускать без VPN, то вместо уборки она остаётся на страже, пока защиту не снимут.
 *
 * DNS и защита от утечек живут вместе с туннелем: их ставит ядро, а убирает сама Windows, даже если ядро упало.
 */
export function tunScript(o: { id: string; core: string; sha256: string; driverSha256: string; config: string; name: string; stopFile: string; appPid: number; hold: { config: string; file: string } | null; takeover: boolean }): string {
  return `${base(o.id)}
$exe=Join-Path $dir 'tonnel-core.exe'
$stop=${psq(o.stopFile)}
# Ядро на время работы выключает у сетевой карты одну редкую настройку. Если оно упадёт, вернуть её некому, поэтому запоминаем.
$weak=@(); try { $weak=@(Get-NetIPInterface | Where-Object { "$($_.WeakHostSend)" -eq 'Enabled' -and $_.InterfaceIndex -ne 1 }) } catch {}
function Stop-Core {
  if ($s.core) { try { if (!$s.core.HasExited) { $s.core.Kill() }; [void]$s.core.WaitForExit(5000) } catch {} }
  foreach ($w in $weak) { try { Set-NetIPInterface -InterfaceIndex $w.InterfaceIndex -AddressFamily $w.AddressFamily -WeakHostSend Enabled -PolicyStore ActiveStore } catch {} }
}
function Start-Core {
  $i=New-Object Diagnostics.ProcessStartInfo $exe, 'run -config stdin: -format json'
  $i.UseShellExecute=$false; $i.CreateNoWindow=$true; $i.RedirectStandardInput=$true; $i.WorkingDirectory=$dir
  $s.core=[Diagnostics.Process]::Start($i)
  $b=[Text.Encoding]::ASCII.GetBytes($(if ($s.hold) { $holdConfig } else { $tunConfig }))
  try { $s.core.StandardInput.BaseStream.Write($b, 0, $b.Length); $s.core.StandardInput.Close() } catch {}
  [IO.File]::WriteAllText((Join-Path $dir 'pid'), "$($s.core.Id)")
}
function Wait-Tun {
  for ($n=0; $n -lt 75; $n++) {
    foreach ($a in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
      if ($a.Name -eq ${psq(o.name)}) { foreach ($u in $a.GetIPProperties().UnicastAddresses) { if ("$($u.Address)" -eq '${TUN_LOCAL}') { return $true } } }
    }
    if ($s.core.HasExited) { return $false }
    Start-Sleep -Milliseconds 200
  }
  return $false
}
function Finish {
  Stop-Core
  if (!$s.keep) { Barrier-Down }
  try { [IO.File]::Delete((Join-Path $dir 'pid')) } catch {}
  # Просьба убрана: по этому приложение видит, что туннель больше не поднимется.
  try { [IO.File]::Delete($stop) } catch {}
  # Из этой же папки работает второе ядро приложения. Его закроют чуть позже.
  for ($n=0; $n -lt 60 -and [IO.Directory]::Exists($dir); $n++) { Clean $dir; Start-Sleep -Milliseconds 500 }
  try { [IO.Directory]::Delete($root) } catch {}
}
function Copy-Checked($from, $to, $want) {
  $b=[IO.File]::ReadAllBytes($from)
  $h=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-', '')
  if ($h -ne $want) { throw 'sum' }
  [IO.File]::WriteAllBytes($to, $b)
}
$tunConfig=${psq(o.config)}
$holdConfig=${psq(o.hold?.config ?? '')}
try {
  Copy-Checked ${psq(o.core)} $exe ${psq(o.sha256)}
  Copy-Checked ${psq(path.win32.join(path.win32.dirname(o.core), DRIVER))} (Join-Path $dir '${DRIVER}') ${psq(o.driverSha256)}
} catch { Reply '71'; Finish; exit }
try {
  $app=[Diagnostics.Process]::GetProcessById(${o.appPid}); [void]$app.Handle
  ${o.takeover ? 'Barrier-Up' : ''}
  Retire ${o.takeover ? "'keep'" : "''"}
  Start-Core
  if (!(Wait-Tun)) { throw 'tun' }
  Start-Sleep -Milliseconds 300
  if ($s.core.HasExited) { throw 'tun' }
  ${o.hold ? '$s.keep=$false; Barrier-Up' : o.takeover ? 'Barrier-Down' : ''}
} catch { Reply '72'; Finish; exit }
Reply 'ok'
$p.Dispose()
$restarts=0
while (![IO.File]::Exists($stop)) {
  try {
    if ([IO.File]::Exists((Join-Path $dir 'next'))) { if ([IO.File]::ReadAllText((Join-Path $dir 'next')) -eq 'keep') { $s.keep=$true }; break }
${o.hold ? `    if (!$s.hold -and ([IO.File]::Exists(${psq(o.hold.file)}) -or $app.HasExited)) {
      # Пока ядро меняет настройки, путь мимо VPN закрывают запасные маршруты.
      $s.hold=$true
      Barrier-Up
      Stop-Core
      Start-Core
      [void](Wait-Tun)
      [IO.File]::Delete(${psq(o.hold.file)})
      $restarts=0
    } elseif ($s.core.HasExited) {
      # Сдаваться нельзя: без ядра интернет закрыт для всех. После пяти неудач пробуем реже.
      $restarts++
      if ($restarts -le 5 -or $restarts % 10 -eq 0) { Start-Core; Start-Sleep -Seconds 1 }
    }` : `    if ($app.HasExited) { break }
    if ($s.core.HasExited) {
      $restarts++
      if ($restarts -gt 5) { break }
      Start-Core
      Start-Sleep -Seconds 1
    }`}
  } catch {}
  Start-Sleep -Milliseconds 500
}
Finish
`
}

/** Снимает защиту, если тот, кто её держал, сам исчез и на просьбу не отвечает. */
export const releaseScript = () => `${base(randomUUID())}
Retire 'keep'
Barrier-Down
Reply 'ok'
Clean $dir
try { [IO.Directory]::Delete($root) } catch {}
`

const DENIED = 23

/**
 * Выполняет скрипт с правами администратора. Разрешение спрашивает сама Windows.
 * В командной строке идёт только сумма скрипта, а сам он приходит по каналу и до выполнения сверяется с ней.
 */
export async function runAsAdmin(script: string, signal?: AbortSignal): Promise<void> {
  const body = Buffer.from(script, 'utf8')
  const name = `tonnel-${randomUUID()}`
  const hash = createHash('sha256').update(body).digest('hex')
  const boot = `$env:PSModulePath=$PSHOME+'\\Modules'; $p=New-Object IO.Pipes.NamedPipeClientStream('.','${name}',[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Anonymous); $p.Connect(15000); $b=(New-Object IO.BinaryReader($p)).ReadBytes(${body.length}); if ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-','') -ne '${hash}') { exit 1 }; & ([scriptblock]::Create([Text.Encoding]::UTF8.GetString($b)))`
  let answer!: (code: string) => void
  const answered = new Promise<string>((r) => (answer = r))
  const server = net.createServer((c) => {
    let got = ''
    c.on('error', () => {})
    c.on('data', (d) => {
      got += d.toString('latin1')
      if (got.includes('\n')) answer(got.split('\n')[0]!.trim())
    })
    c.write(body)
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(`\\\\.\\pipe\\${name}`, resolve))
  const stop = () => answer('stopped')
  signal?.addEventListener('abort', stop, { once: true })
  try {
    const r = await powershell(`try { Start-Process -FilePath ${psq(POWERSHELL)} -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-NonInteractive','-Command',${psq(boot)} } catch { exit ${DENIED} }`, 180_000, signal)
    if (r.code !== 0) throw Object.assign(new SystemError('Разрешение не дано, поэтому весь трафик направить в VPN нельзя'), { cancelled: true })
    const timer = setTimeout(stop, 60_000)
    const code = await answered.finally(() => clearTimeout(timer))
    if (code === 'ok') return
    if (code === '71') throw new SystemError('Файл сетевого ядра изменён или повреждён. Скачайте приложение заново')
    throw new SystemError(code === '72' ? 'Не удалось создать туннель. Если включён другой VPN, отключите его и повторите' : 'Windows не ответила вовремя. Повторите подключение')
  } finally {
    signal?.removeEventListener('abort', stop)
    server.close()
  }
}

/** Имена повторяем: каждую карту с новым именем Windows запоминает как новую сеть. */
export function freeName(busy: string[], used = Object.keys(os.networkInterfaces())): string {
  for (let i = 0; ; i++) if (![...busy, ...used].includes(`tonnel${i}`)) return `tonnel${i}`
}

const ascii = (v: unknown) => JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

export async function startTun(o: TunOptions): Promise<TunHandle> {
  const name = freeName(o.takeover ? o.hold.read().tunnels : [])
  const guard = o.apps.guard.length > 0
  const stopFile = guard ? o.hold.stopFile(name) : path.join(o.dir, `stop-${name}`)
  const id = randomUUID()
  let started = false
  const stop = async () => {
    const asked = existsSync(path.dirname(stopFile))
    if (asked) writeFileSync(stopFile, '')
    // Туннеля может не быть прямо сейчас, потому что его ядро перезапускается. Поэтому ждём и ответа, а не только пропажи.
    if (asked && started) await until(() => !existsSync(stopFile), 80)
    return (await until(() => !tunIsUp(name), 40)) && (!guard || until(async () => !(await barrierUp()), 20))
  }
  const hold = async () => {
    o.hold.hold(name)
    // Туннель удаляет просьбу, когда перешёл на новые настройки.
    return until(() => !existsSync(o.hold.holdFile(name)), 120)
  }
  // Записываем до запуска: если приложение исчезнет на середине, при следующем запуске будет видно, кого просить.
  if (guard) o.hold.write({ tunnels: [...o.hold.read().tunnels.filter(() => o.takeover), name], apps: o.names })
  try {
    await runAsAdmin(tunScript({
      id, core: o.core, name, stopFile, appPid: process.pid, takeover: o.takeover,
      sha256: o.sha256 ?? sum(o.core), driverSha256: o.driverSha256 ?? sum(path.join(path.dirname(o.core), DRIVER)),
      config: ascii(buildTunConfig(name, o.link, o.ipv6, o.apps, 'win')),
      // После сбоя туннель выпускает программы напрямую. Если IPv6 у сети нет, а туннель его берёт, сайт сначала «открывается» по IPv6 и тут же обрывается.
      // Без туннеля IPv6 всё равно закрыт запасными маршрутами.
      hold: guard ? { config: ascii(buildHoldConfig(name, hasGlobalIpv6(), o.apps, 'win')), file: o.hold.holdFile(name) } : null,
    }), o.signal)
  } catch (e) {
    if (!o.takeover) await stop()
    else if (guard) o.hold.hold(name)
    throw e
  }
  started = true
  if (guard) o.hold.write({ tunnels: [name], apps: o.names })
  else if (o.takeover) o.hold.clear()
  // Пока туннель стоит, спрашивать домашний DNS Windows разрешает только ядру из этой папки. Запустить его можно и без прав администратора.
  return { name, stop, hold, core: path.win32.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Tonnel Core', id, 'tonnel-core.exe') }
}
