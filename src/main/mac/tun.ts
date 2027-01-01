import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { barrierRoutes, buildHoldConfig, buildTunConfig, TUN_LOCAL, type LocalPorts, type ProcessRules } from '../vpn/config.ts'
import { barrierUp, type Hold } from './hold.ts'
import { SystemError, q, run } from './shell.ts'

/**
 * Запасные маршруты в никуда: пока они стоят, упавший туннель не открывает путь мимо VPN.
 * Приложение судит о них по последнему маршруту IPv4, поэтому он ставится и убирается последним из своей группы.
 */
const BARRIER = `barrier_up() {
${barrierRoutes(false).map((n) => `/sbin/route -q -n add -inet ${n} 127.0.0.1 -blackhole`).join('\n')}
${barrierRoutes(true).map((n) => `/sbin/route -q -n add -inet6 ${n} ::1 -blackhole`).join('\n')}
:
} >/dev/null 2>&1
barrier_down() {
for n in ${barrierRoutes(true).join(' ')}; do /sbin/route -q -n delete -inet6 "$n" ::1; done
for n in ${barrierRoutes(false).join(' ')}; do /sbin/route -q -n delete -inet "$n" 127.0.0.1; done
:
} >/dev/null 2>&1`

/**
 * Просит прежних стражей уйти, не открывая запасные маршруты. Их каталоги доступны только администратору,
 * поэтому другая программа не может вмешаться. Кто не ушёл сам, того уже нет: закрываем его ядро.
 */
const RETIRE = `for d in /var/run/tonnel.*; do
  [ -d "$d" ] && [ "$d" != "$R" ] || continue
  : >"$d/next"
  n=0
  while [ -d "$d" ] && [ "$n" -lt 40 ]; do sleep 0.2; n=$((n+1)); done
  [ -d "$d" ] || continue
  P=$(cat "$d/pid" 2>/dev/null)
  [ -n "$P" ] && ps -p "$P" -o command= | grep -q tonnel-core && kill -9 "$P"
  rm -rf "$d"
done`

/**
 * Часть с правами администратора. Она намеренно глухая: не слушает порты и не принимает команд.
 * Умеет одно: поднять туннель, направить в него DNS, а когда приложение исчезнет или попросит, убрать всё за собой.
 * Если есть программы, которые нельзя выпускать без VPN, то вместо уборки она остаётся на страже, пока защиту не снимут.
 *
 * Текст скрипта уходит системе целиком вместе с запросом пароля, поэтому подменить его файлом на диске нельзя.
 * Ядро сначала копируется в каталог, доступный только администратору, и сверяется по контрольной сумме.
 */
export function tunScript(o: { core: string; sha256: string; config: string; name: string; stopFile: string; appPid: number; dnsApply: string; dnsRestore: string; hold?: { config: string; file: string } | null; takeover?: boolean }): string {
  const { hold = null, takeover = false } = o
  return `umask 077
R=$(/usr/bin/mktemp -d /var/run/tonnel.XXXXXX) || exit 70
C=0
CONFIG=tun
DNS=0
# Чужие запасные маршруты не трогаем: прежний туннель может закрываться, когда новый уже поставил свои.
KEEP=1
${BARRIER}
restore_dns() {
[ "$DNS" = 1 ] || return 0
DNS=0
${o.dnsRestore}
/usr/bin/dscacheutil -flushcache
/usr/bin/killall -HUP mDNSResponder
} >/dev/null 2>&1
stop_core() {
  if [ "$C" -gt 1 ]; then
    kill "$C" 2>/dev/null
    n=0
    while kill -0 "$C" 2>/dev/null && [ "$n" -lt 15 ]; do sleep 0.1; n=$((n+1)); done
    kill -9 "$C" 2>/dev/null
  fi
}
finish() {
  trap '' HUP INT TERM
  restore_dns
  stop_core
  [ "$KEEP" = 1 ] || barrier_down
  rm -rf "$R"
  # Просьба убрана последней: по этому приложение видит, что туннель больше не поднимется.
  rm -f ${q(o.stopFile)}
}
start_core() {
  "$R/tonnel-core" run -config "$R/$CONFIG.json" </dev/null >"$R/log" 2>&1 &
  C=$!
  echo "$C" >"$R/pid"
}
wait_tun() {
  n=0
  until /sbin/ifconfig ${q(o.name)} 2>/dev/null | grep -q ${q(TUN_LOCAL)}; do
    sleep 0.2
    n=$((n+1))
    [ "$n" -gt 50 ] && return 1
    kill -0 "$C" 2>/dev/null || return 1
  done
}
fail() { tail -n 3 "$R/log" >&2 2>/dev/null; finish; exit "$1"; }
cat ${q(o.core)} >"$R/tonnel-core" || fail 71
chmod 700 "$R/tonnel-core"
S=$(/usr/bin/shasum -a 256 "$R/tonnel-core" 2>/dev/null || /usr/bin/openssl dgst -sha256 -r "$R/tonnel-core")
[ "$(printf '%s' "$S" | cut -c 1-64)" = ${q(o.sha256)} ] || fail 71
printf '%s' ${q(o.config)} >"$R/tun.json"
${hold ? `printf '%s' ${q(hold.config)} >"$R/hold.json"` : ''}
${takeover ? `barrier_up
${RETIRE}` : ''}
start_core
wait_tun || fail 72
sleep 0.3
kill -0 "$C" 2>/dev/null || fail 72
${hold ? 'KEEP=0\nbarrier_up' : takeover ? 'barrier_down' : ''}
DNS=1
{
${o.dnsApply}
/usr/bin/dscacheutil -flushcache
/usr/bin/killall -HUP mDNSResponder
} >/dev/null 2>&1
watch_app() {
  trap 'finish; exit 0' HUP INT TERM
  restarts=0
  while [ ! -e ${q(o.stopFile)} ]; do
${hold ? `    [ -e "$R/next" ] && { KEEP=1; break; }
    if [ "$CONFIG" = tun ] && { [ -e ${q(hold.file)} ] || ! kill -0 ${o.appPid} 2>/dev/null; }; then
      # Пока ядро меняет настройки, путь мимо VPN закрывают запасные маршруты.
      CONFIG=hold
      barrier_up
      stop_core
      start_core
      wait_tun
      restore_dns
      rm -f ${q(hold.file)}
      restarts=0
    elif ! kill -0 "$C" 2>/dev/null; then
      # Сдаваться нельзя: без ядра интернет закрыт для всех. После пяти неудач пробуем реже.
      restarts=$((restarts+1))
      if [ "$restarts" -le 5 ] || [ $((restarts % 10)) = 0 ]; then
        start_core
        sleep 1
      fi
    fi` : `    kill -0 ${o.appPid} 2>/dev/null || break
    if ! kill -0 "$C" 2>/dev/null; then
      restarts=$((restarts+1))
      [ "$restarts" -gt 5 ] && break
      start_core
      sleep 1
    fi`}
    sleep 0.5
  done
  finish
}
# Именно exec: иначе оболочка придержит копию вывода, и окно запуска не закроется, пока включён VPN.
( exec </dev/null >/dev/null 2>&1; watch_app ) &
exit 0
`
}

/** Снимает защиту, если тот, кто её держал, сам исчез и на просьбу не отвечает. */
export const releaseScript = () => `R=
${BARRIER}
${RETIRE}
barrier_down
exit 0
`

const PROMPT = 'Тоннель направит весь трафик компьютера через VPN. Для этого macOS просит пароль администратора.'

/** Выполняет скрипт с правами администратора. Пароль спрашивает сама macOS, приложение его не видит. */
export async function runAsAdmin(script: string, signal?: AbortSignal, prompt = PROMPT): Promise<void> {
  const r = await run('/usr/bin/osascript', [
    '-e', 'on run argv', '-e', 'do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges', '-e', 'end run', script, prompt,
  ], 180_000, signal)
  if (r.code === 0) return
  const code = Number(/\((-?\d+)\)\s*$/.exec(r.stderr.trim())?.[1] ?? 0)
  if (code === -128) throw Object.assign(new SystemError('Пароль не введён, поэтому весь трафик направить в VPN нельзя'), { cancelled: true })
  if (code === 71) throw new SystemError('Файл сетевого ядра изменён или повреждён. Скачайте приложение заново')
  if (code === 72) throw new SystemError(/file exists/i.test(r.stderr) ? 'Маршруты занял другой VPN. Отключите его и повторите' : 'Не удалось создать туннель')
  throw new SystemError('macOS не дала прав администратора')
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
  /** Убирает туннель. false, если он не послушался. */
  stop(): Promise<boolean>
  /** Оставляет туннель на страже без приложения. */
  hold(): Promise<boolean>
  /** Ядро, которым приложению нужно пользоваться, пока туннель стоит. Нет поля: прежним. */
  core?: string
}

export interface TunOptions {
  signal: AbortSignal
  core: string
  /** Суммы, записанные при сборке. null при запуске из исходников. */
  sha256: string | null
  /** Драйвер туннеля, он есть только в Windows. */
  driverSha256: string | null
  dir: string
  link: NonNullable<LocalPorts['link']>
  ipv6: boolean
  apps: ProcessRules
  dns: { apply: string; restore: string }
  hold: Hold
  /** Защита уже стоит, её нужно принять, не открывая путь мимо VPN. */
  takeover: boolean
  names: string[]
}

export const until = async (done: () => boolean | Promise<boolean>, times: number) => {
  for (let i = 0; i < times; i++) {
    if (await done()) return true
    await new Promise((r) => setTimeout(r, 150))
  }
  return done()
}

export async function startTun(o: TunOptions): Promise<TunHandle> {
  const name = freeName()
  const guard = o.apps.guard.length > 0
  const stopFile = guard ? o.hold.stopFile(name) : path.join(o.dir, `stop-${name}`)
  let started = false
  const stop = async () => {
    const asked = existsSync(path.dirname(stopFile))
    if (asked) writeFileSync(stopFile, '')
    // Туннеля может не быть прямо сейчас, потому что его ядро перезапускается. Поэтому ждём и ответа, а не только пропажи.
    if (asked && started) await until(() => !existsSync(stopFile), 40)
    return (await until(() => !tunIsUp(name), 40)) && (!guard || until(async () => !(await barrierUp()), 20))
  }
  const hold = async () => {
    o.hold.hold(name)
    // Туннель удаляет просьбу, когда перешёл на новые настройки.
    return until(() => !existsSync(o.hold.holdFile(name)), 70)
  }
  // Записываем до запуска: если приложение исчезнет на середине, при следующем запуске будет видно, кого просить.
  if (guard) o.hold.write({ tunnels: [...o.hold.read().tunnels.filter(() => o.takeover), name], apps: o.names })
  try {
    await runAsAdmin(tunScript({
      core: o.core,
      sha256: o.sha256 ?? createHash('sha256').update(readFileSync(o.core)).digest('hex'),
      config: asciiJson(buildTunConfig(name, o.link, o.ipv6, o.apps)),
      name, stopFile, appPid: process.pid, dnsApply: o.dns.apply || ':', dnsRestore: o.dns.restore || ':',
      hold: guard ? { config: asciiJson(buildHoldConfig(name, o.ipv6, o.apps)), file: o.hold.holdFile(name) } : null, takeover: o.takeover,
    }), o.signal)
  } catch (e) {
    // Окно с паролем закрыли или запуск оборвался на середине: всё, что успело подняться, должно уйти.
    // Но если защита уже стояла, снимать её нельзя.
    if (!o.takeover) await stop()
    else if (guard) o.hold.hold(name)
    throw e
  }
  started = true
  if (guard) o.hold.write({ tunnels: [name], apps: o.names })
  else if (o.takeover) o.hold.clear()
  return { name, stop, hold }
}
