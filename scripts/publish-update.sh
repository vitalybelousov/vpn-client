#!/bin/bash
# Кладёт готовое обновление в корень main одним коммитом. Вызывается из .github/workflows/release.yml.
#   scripts/publish-update.sh X.Y.Z
set -euo pipefail
VERSION=$1
NAME="Tonnel-$VERSION.tonnelupdate"
OUT=$(mktemp -d)
cp "release/$NAME" release/latest.json "$OUT/"
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'

# Пока шли проверки, в main могли принять другую задачу. Тогда коммит собирается заново поверх неё.
for try in 1 2 3; do
  git fetch -q origin main
  git checkout -q --force --detach FETCH_HEAD
  BEFORE=$(node -p 'JSON.parse(fs.readFileSync("latest.json", "utf8")).version')
  node --input-type=module -e '
    const { newer } = await import(process.cwd() + "/src/main/update/format.ts")
    if (!newer(process.argv[1], process.argv[2])) throw new Error(`Версия ${process.argv[1]} не новее выпущенной ${process.argv[2]}`)
  ' "$VERSION" "$BEFORE"
  # Прежний файл остаётся: GitHub несколько минут отдаёт старый latest.json.
  for f in Tonnel-*.tonnelupdate; do [ "$f" = "Tonnel-$BEFORE.tonnelupdate" ] || git rm -q "$f"; done
  cp "$OUT/$NAME" "$OUT/latest.json" .
  git add "$NAME" latest.json
  git commit -q -m "Тоннель $VERSION"
  if git push -q origin HEAD:refs/heads/main; then
    echo "Тоннель $VERSION выложен, прежняя версия $BEFORE"
    exit
  fi
  sleep $((try * 5))
done
echo 'Не удалось отправить обновление в main' >&2
exit 1
