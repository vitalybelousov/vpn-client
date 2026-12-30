import { spawn } from 'node:child_process'
import type { Keeper } from '../mac/guard.ts'
import { CORE_NAME } from '../core/runtimeDir.ts'
import { encodeReg, NOTIFY, restoreFrom } from './network.ts'
import { POWERSHELL, PS_ARGS, psq, tool } from './shell.ts'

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

export const keeper: Keeper = {
  file: 'restore.reg',
  encode: encodeReg,
  restore: restoreFrom,
  watch(dir) {
    const p = spawn(POWERSHELL, PS_ARGS, { detached: true, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], cwd: process.env.SystemRoot })
    p.on('error', () => {})
    p.stdin.on('error', () => {})
    p.stdin.end(watchdog(dir, process.pid))
    p.unref()
  },
}
