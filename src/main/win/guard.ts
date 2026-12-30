import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Keeper } from '../mac/guard.ts'
import { CORE_NAME } from '../core/runtimeDir.ts'
import { encodeReg, NOTIFY, restoreFrom } from './network.ts'
import { POWERSHELL, psq, tool } from './shell.ts'

/** У сторожа нет своего окна, и консольная программа открыла бы новое. Поэтому reg.exe запускается явно без окна. */
const watchdog = (dir: string, pid: number) => `$d=${psq(dir)}
try { $app=[Diagnostics.Process]::GetProcessById(${pid}); while (!$app.HasExited) { if ([IO.File]::Exists("$d\\done")) { exit }; Start-Sleep -Milliseconds 700 } } catch {}
if ([IO.File]::Exists("$d\\done") -or ![IO.File]::Exists("$d\\restore.reg")) { exit }
$text=[IO.File]::ReadAllText("$d\\restore.reg", [Text.Encoding]::Unicode)
$now=[Microsoft.Win32.Registry]::GetValue('HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', 'ProxyServer', '')
if ($text -match '(?m)^;(\\S+)' -and $Matches[1] -eq $now) {
  $i=New-Object Diagnostics.ProcessStartInfo ${psq(tool('reg.exe'))}, ('import "' + $d + '\\restore.reg"')
  $i.UseShellExecute=$false; $i.CreateNoWindow=$true
  $r=[Diagnostics.Process]::Start($i); $r.WaitForExit()
  if ($r.ExitCode -ne 0) { exit 1 }
  try { ${NOTIFY.replaceAll('\n', '; ')} } catch {}
}
if ([IO.File]::Exists("$d\\core.pid")) { foreach ($p in [IO.File]::ReadAllLines("$d\\core.pid")) { Get-Process -Id $p -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq '${CORE_NAME}' } | Stop-Process -Force } }
[IO.Directory]::Delete($d, $true)
`

/** Путь идёт через переменную: в нём бывают пробелы и кавычки. */
const LAUNCH = `Start-Process -WindowStyle Hidden -FilePath "$PSHOME\\powershell.exe" -ArgumentList '-NoProfile','-NonInteractive','-Command','& ([scriptblock]::Create([IO.File]::ReadAllText((Join-Path $env:TONNEL_SESSION watch.ps1))))'`

export const keeper: Keeper = {
  file: 'restore.reg',
  encode: encodeReg,
  restore: restoreFrom,
  watch(dir) {
    writeFileSync(path.win32.join(dir, 'watch.ps1'), watchdog(dir, process.pid))
    // PowerShell без консоли сразу завершается, а обычный дочерний процесс закрылся бы вместе с приложением. Поэтому сторожа со скрытой консолью запускает посредник.
    spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', LAUNCH], { windowsHide: true, stdio: 'ignore', cwd: process.env.SystemRoot, env: { ...process.env, TONNEL_SESSION: dir } })
      .on('error', () => {})
      .unref()
  },
}
