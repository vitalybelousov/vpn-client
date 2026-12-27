#!/bin/bash
# Стенд для Linux: настоящие ядро, туннель, DNS и маршруты, но подменённые утилиты macOS.
# Ставит подмены в системные папки, поэтому запускайте только в одноразовой виртуальной машине, от root.
#
#   scripts/lab.sh setup             пакеты, пользователь tester, зависимости, ядро (один раз)
#   scripts/lab.sh suite [выбор]     проверки подключения в обоих режимах, «выбор» — часть названия
#   scripts/lab.sh ui [программа]    путь пользователя в настоящем окне, снимки в /tmp/shots
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
[ "$(uname)" = Linux ] && [ "$(id -u)" = 0 ] || { echo 'Нужны Linux и root' >&2; exit 1; }
LOG=/tmp/tonnel-world.log
WORLD=

# Чистое окружение: в пространстве client нет ничего, кроме стенда.
in_client() {
  local node; node=$(readlink -f "$(command -v node)")
  ip netns exec client runuser -u tester -- env -i HOME=/home/tester LANG=C.UTF-8 TONNEL_DEBUG="${TONNEL_DEBUG:-}" PATH="$(dirname "$node"):/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" "$@"
}
start_world() {
  # Обычный пользователь должен дойти до проекта и node.
  local d; for d in "$ROOT" "$(readlink -f node_modules)" "$(dirname "$(readlink -f "$(command -v node)")")"; do
    while [ "$d" != / ]; do chmod o+x "$d"; d=$(dirname "$d"); done
  done
  chmod -R o+rX src tests scripts package.json dist vendor "$(readlink -f node_modules)" 2>/dev/null || true
  [ ! -d release/linux-unpacked ] || chmod -R o+rX release
  mkdir -p /tmp/shots; chmod 777 /tmp/shots
  # Старый журнал тоже говорит «МИР ГОТОВ», поэтому сначала его убираем.
  rm -f "$LOG"
  node tests/tun/world.ts > "$LOG" 2>&1 & WORLD=$!
  trap 'kill $WORLD 2>/dev/null; wait $WORLD 2>/dev/null || true' EXIT
  for _ in $(seq 1 50); do grep -qs 'МИР ГОТОВ' "$LOG" && return; kill -0 $WORLD 2>/dev/null || break; sleep 0.3; done
  echo 'Стенд не запустился:' >&2; cat "$LOG" >&2; exit 1
}

# Сторож переживает приложение и может вернуть настройки уже после его выхода. Следующая проверка ждёт, пока он закончит.
wait_guards() {
  for _ in $(seq 1 75); do pgrep -u tester -f '/session/restore\.sh' > /dev/null || return 0; sleep 0.2; done
  echo 'Сторож не закончил работу за 15 секунд' >&2; return 1
}

case "${1:-}" in
  setup)
    apt-get update -qq || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq iproute2 nftables sudo xvfb xorriso curl libgtk-3-0t64 libnss3 libasound2t64 libgbm1 > /dev/null
    id tester > /dev/null 2>&1 || useradd -m tester
    [ -e node_modules ] || npm ci
    # Сам Electron этой версии npm не скачивает.
    npx install-electron
    node scripts/fetch-core.mjs linux-x64
    npm run build
    echo 'Стенд готов'
    ;;
  suite)
    start_world
    # Каждая проверка в своём процессе, как и приложение у человека. В одном долгом процессе Linux
    # запоминает DNS выключенного туннеля и спрашивает имена у него, на Mac этим занимается система.
    names=$(in_client node tests/tun/client.ts --list "${2:-.}")
    [ -n "$names" ] || { echo "Нет проверок с названием «$2»" >&2; exit 1; }
    count=0
    while IFS= read -r name; do
      in_client node tests/tun/client.ts --one "$name" < /dev/null
      wait_guards
      count=$((count + 1))
    done <<< "$names"
    printf '\nПройдено: %s\n' "$count"
    ;;
  ui)
    start_world
    if [ -n "${2:-}" ]; then app=("$(realpath "$2")"); else app=("$(readlink -f node_modules)/electron/dist/electron" .); fi
    in_client xvfb-run -a -s '-screen 0 1600x1000x24' node tests/tun/ui.ts "${app[@]}"
    ;;
  *) sed -n '2,8p' "$0"; exit 1 ;;
esac
