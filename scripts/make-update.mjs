// Собирает маленький файл обновления из готового release/mac-arm64/Tonnel.app.
//   node scripts/make-update.mjs --baseline              запомнить файлы версии, которую ставят целиком
//   node scripts/make-update.mjs "Что нового" "И ещё"    обновление для любой версии не старше запомненной
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { openUpdate, packUpdate, sha256 } from '../src/main/update/format.ts'
import { UPDATE_KEY } from '../src/main/update/key.ts'

const app = path.resolve('release/mac-arm64/Tonnel.app')
const base = 'updates/baseline.json'
const { version } = JSON.parse(readFileSync('package.json', 'utf8'))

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
  const key = createPrivateKey(readFileSync(process.env.TONNEL_UPDATE_KEY ?? path.join(process.env.HOME, '.tonnel', 'update-key.pem')))
  if (createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64') !== UPDATE_KEY) throw new Error('Закрытый ключ не подходит к открытому в приложении')
  const out = packUpdate({ version, notes: process.argv.slice(2), files }, parts, key)
  openUpdate(out, UPDATE_KEY)
  const to = `release/Tonnel-${version}.tonnelupdate`
  writeFileSync(to, out)
  // Оба файла кладутся в открытый репозиторий: приложение читает latest.json и скачивает файл этой версии.
  writeFileSync('release/latest.json', JSON.stringify({ version }) + '\n')
  console.log(`${to}: ${(out.length / 1024).toFixed(0)} КБ, новых файлов ${parts.length} из ${files.length}`)
}
