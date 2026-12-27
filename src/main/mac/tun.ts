import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildTunConfig, TUN_LOCAL, type LocalPorts, type ProcessRules } from '../vpn/config.ts'
import { MacError, q, run } from './shell.ts'

/**
 * Часть с правами администратора. Она намеренно глухая: не слушает порты и не принимает команд.
 * Умеет одно: поднять туннель, направить в него DNS, а когда приложение исчезнет или попросит, убрать всё за собой.
 *
 * Текст скрипта уходит системе целиком вместе с запросом пароля, поэтому подменить его файлом на диске нельзя.
 * Ядро сначала копируется в каталог, доступный только администратору, и сверяется по контрольной сумме.
 */
export function tunScript(o: { core: string; sha256: string; config: string; name: string; stopFile: string; appPid: number; dnsApply: string; dnsRestore: string }): string {
  return `umask 077
R=$(/usr/bin/mktemp -d /var/run/tonnel.XXXXXX) || exit 70
C=0
restore_dns() {
${o.dnsRestore}
/usr/bin/dscacheutil -flushcache
/usr/bin/killall -HUP mDNSResponder
} >/dev/null 2>&1
finish() {
  trap '' HUP INT TERM
  restore_dns
  if [ "$C" -gt 1 ]; then
    kill "$C" 2>/dev/null
    n=0
    while kill -0 "$C" 2>/dev/null && [ "$n" -lt 15 ]; do sleep 0.1; n=$((n+1)); done
    kill -9 "$C" 2>/dev/null
  fi
  rm -rf "$R"
}
start_core() {
  "$R/tonnel-core" run -config "$R/tun.json" </dev/null >"$R/log" 2>&1 &
  C=$!
}
fail() { tail -n 3 "$R/log" >&2 2>/dev/null; finish; exit "$1"; }
cat ${q(o.core)} >"$R/tonnel-core" || fail 71
chmod 700 "$R/tonnel-core"
S=$(/usr/bin/shasum -a 256 "$R/tonnel-core" 2>/dev/null || /usr/bin/openssl dgst -sha256 -r "$R/tonnel-core")
[ "$(printf '%s' "$S" | cut -c 1-64)" = ${q(o.sha256)} ] || fail 71
printf '%s' ${q(o.config)} >"$R/tun.json"
start_core
n=0
until /sbin/ifconfig ${q(o.name)} 2>/dev/null | grep -q ${q(TUN_LOCAL)}; do
  sleep 0.2
  n=$((n+1))
  [ "$n" -gt 50 ] && fail 72
  kill -0 "$C" 2>/dev/null || fail 72
done
sleep 0.3
kill -0 "$C" 2>/dev/null || fail 72
{
${o.dnsApply}
/usr/bin/dscacheutil -flushcache
/usr/bin/killall -HUP mDNSResponder
} >/dev/null 2>&1
watch_app() {
  trap 'finish; exit 0' HUP INT TERM
  restarts=0
  while [ ! -e ${q(o.stopFile)} ] && kill -0 ${o.appPid} 2>/dev/null; do
    if ! kill -0 "$C" 2>/dev/null; then
      restarts=$((restarts+1))
      [ "$restarts" -gt 5 ] && break
      start_core
      sleep 1
    fi
    sleep 0.5
  done
  finish
}
# Именно exec: иначе оболочка придержит копию вывода, и окно запуска не закроется, пока включён VPN.
( exec </dev/null >/dev/null 2>&1; watch_app ) &
exit 0
`
}

const PROMPT = 'Тоннель направит весь трафик компьютера через VPN. Для этого macOS просит пароль администратора.'

/** Выполняет скрипт с правами администратора. Пароль спрашивает сама macOS, приложение его не видит. */
export async function runAsAdmin(script: string, signal?: AbortSignal, prompt = PROMPT): Promise<void> {
  const r = await run('/usr/bin/osascript', [
    '-e', 'on run argv', '-e', 'do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges', '-e', 'end run', script, prompt,
  ], 180_000, signal)
  if (r.code === 0) return
  const code = Number(/\((-?\d+)\)\s*$/.exec(r.stderr.trim())?.[1] ?? 0)
  if (code === -128) throw Object.assign(new MacError('Пароль не введён, поэтому весь трафик направить в VPN нельзя'), { cancelled: true })
  if (code === 71) throw new MacError('Файл сетевого ядра изменён или повреждён. Скачайте приложение заново')
  if (code === 72) throw new MacError(/file exists/i.test(r.stderr) ? 'Маршруты занял другой VPN. Отключите его и повторите' : 'Не удалось создать туннель')
  throw new MacError('macOS не дала прав администратора')
}

export const tunIsUp = (name: string) => (os.networkInterfaces()[name] ?? []).some((a) => a.address === TUN_LOCAL)

/** Свободное имя интерфейса. Занятые видны не все, поэтому номер берём из середины диапазона. */
function freeName(): string {
  const used = new Set(Object.keys(os.networkInterfaces()))
  for (;;) {
    const name = `utun${100 + Math.floor(Math.random() * 800)}`
    if (!used.has(name)) return name
  }
}

/**
 * Путь к программе может быть на русском, а настройки идут через osascript и оболочку.
 * Без букв вне ASCII они дойдут байт в байт, и путь совпадёт с тем, что видит ядро.
 */
export const asciiJson = (v: unknown) => JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

export interface TunHandle {
  name: string
  stop(): Promise<boolean>
}

export async function startTun(o: { signal: AbortSignal; core: string; sha256: string | null; dir: string; link: NonNullable<LocalPorts['link']>; ipv6: boolean; apps: ProcessRules; dns: { apply: string; restore: string } }): Promise<TunHandle> {
  const name = freeName()
  const stopFile = path.join(o.dir, `stop-${name}`)
  const stop = async () => {
    if (existsSync(o.dir)) writeFileSync(stopFile, '')
    for (let i = 0; i < 40 && tunIsUp(name); i++) await new Promise((r) => setTimeout(r, 150))
    return !tunIsUp(name)
  }
  try {
    await runAsAdmin(tunScript({
      core: o.core,
      sha256: o.sha256 ?? createHash('sha256').update(readFileSync(o.core)).digest('hex'),
      config: asciiJson(buildTunConfig(name, o.link, o.ipv6, o.apps)),
      name, stopFile, appPid: process.pid, dnsApply: o.dns.apply || ':', dnsRestore: o.dns.restore || ':',
    }), o.signal)
  } catch (e) {
    // Окно с паролем закрыли или запуск оборвался на середине: всё, что успело подняться, должно уйти.
    await stop()
    throw e
  }
  return { name, stop }
}
