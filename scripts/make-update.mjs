// Собирает маленький файл обновления из готового release/mac-arm64/Tonnel.app.
//   node scripts/make-update.mjs --baseline              запомнить файлы версии, которую ставят целиком
//   node scripts/make-update.mjs "Что нового" "И ещё"    обновление для любой версии не старше запомненной
//   node scripts/make-update.mjs                         то же, «что нового» берётся из updates/release.json
//   node scripts/make-update.mjs --trial                 репетиция: одноразовый ключ, приложение такой файл не примет
//   node scripts/make-update.mjs --check-key             только проверить, что ключ подходит
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openUpdate, packUpdate, sha256 } from '../src/main/update/format.ts'
import { UPDATE_KEY } from '../src/main/update/key.ts'

const app = path.resolve('release/mac-arm64/Tonnel.app')
const base = 'updates/baseline.json'
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))

const spki = (key) => createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')
function updateKey() {
  const pem = readFileSync(process.env.TONNEL_UPDATE_KEY ?? path.join(process.env.HOME, '.tonnel', 'update-key.pem'), 'utf8').trim()
  if (!pem) throw new Error('Закрытый ключ пуст')
  let key
  try {
    key = createPrivateKey(pem)
  } catch {
    // Текст ошибки разбора не показываем: журналы сборки открыты для всех.
    throw new Error('Закрытый ключ не читается. Он должен быть вставлен целиком, вместе со строками BEGIN и END')
  }
  if (spki(key) !== UPDATE_KEY) throw new Error('Закрытый ключ не подходит к открытому в приложении')
  return key
}

if (process.argv[2] === '--check-key') {
  updateKey()
  console.log('Ключ на месте и подходит к приложению')
  process.exit()
}

const files = []
const content = new Map()
const walk = (dir) => {
  for (const n of readdirSync(dir).sort()) {
    const full = path.join(dir, n)
    const rel = path.relative(app, full)
    const st = lstatSync(full)
    if (st.isSymbolicLink()) files.push({ path: rel, link: readlinkSync(full) })
    else if (st.isDirectory()) {
      if (readdirSync(full).length) walk(full)
      else files.push({ path: rel, dir: true })
    }
    else {
      const data = readFileSync(full)
      const h = sha256(data)
      content.set(h, data)
      files.push({ path: rel, mode: st.mode & 0o755, sha256: h, size: data.length })
    }
  }
}
walk(app)

if (process.argv[2] === '--baseline') {
  mkdirSync('updates', { recursive: true })
  writeFileSync(base, JSON.stringify({ version, sha256: [...content.keys()].sort() }, null, 1))
  console.log(`Запомнена версия ${version}, файлов ${files.length}`)
} else {
  const known = new Set(JSON.parse(readFileSync(base, 'utf8')).sha256)
  const parts = [...content].filter(([h]) => !known.has(h)).map(([, d]) => d)
  const trial = process.argv[2] === '--trial'
  const key = trial ? generateKeyPairSync('ed25519').privateKey : updateKey()
  const args = process.argv.slice(2)
  const notes = trial ? ['Репетиция'] : args.length ? args : JSON.parse(readFileSync('updates/release.json', 'utf8')).notes
  const out = packUpdate({ version, notes, files }, parts, key)
  openUpdate(out, spki(key))
  const to = trial ? 'release/trial.tonnelupdate' : `release/Tonnel-${version}.tonnelupdate`
  writeFileSync(to, out)
  // Оба файла кладутся в открытый репозиторий: приложение читает latest.json и скачивает файл этой версии.
  if (trial) writeFileSync('release/trial.pub', spki(key))
  else writeFileSync('release/latest.json', JSON.stringify({ version }) + '\n')
  console.log(`${to}: ${(out.length / 1024).toFixed(0)} КБ, новых файлов ${parts.length} из ${files.length}`)
}
