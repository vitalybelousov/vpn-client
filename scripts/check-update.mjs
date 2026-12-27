// Ставит готовое обновление на прежнюю версию тем же кодом, что и приложение, и сравнивает с полной сборкой.
//   node scripts/check-update.mjs release/Tonnel-X.Y.Z.tonnelupdate [открытый ключ]
// Прежняя версия собирается из её обновления, лежащего в репозитории, и неизменных файлов новой сборки.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openUpdate, sha256, unpackParts } from '../src/main/update/format.ts'
import { replaceApp } from '../src/main/update/install.ts'
import { UPDATE_KEY } from '../src/main/update/key.ts'

const built = path.resolve('release/mac-arm64/Tonnel.app')
const body = fs.readFileSync(process.argv[2])
// Больше 100 МБ GitHub не примет, а приложение скачать не сможет.
if (body.length > 95 << 20) throw new Error(`Обновление весит ${(body.length / 2 ** 20).toFixed(0)} МБ. Похоже, поменялся Electron или ядро: такой выпуск нужно обсудить с владельцем`)
const update = openUpdate(body, process.argv[3] ?? UPDATE_KEY)

const latest = JSON.parse(fs.readFileSync('latest.json', 'utf8')).version
const before = openUpdate(fs.readFileSync(`Tonnel-${latest}.tonnelupdate`), UPDATE_KEY)

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    yield p
    if (e.isDirectory()) yield* walk(p)
  }
}
const content = unpackParts(before)
for (const p of walk(built)) {
  if (!fs.lstatSync(p).isFile()) continue
  const data = fs.readFileSync(p)
  content.set(sha256(data), data)
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tonnel-update-'))
try {
  const app = path.join(tmp, 'Tonnel.app')
  for (const f of before.header.files) {
    const to = path.join(app, f.path)
    fs.mkdirSync('dir' in f ? to : path.dirname(to), { recursive: true })
    if ('link' in f) fs.symlinkSync(f.link, to)
    // Файла нет ни там, ни там: новой версии он не нужен, иначе он был бы в сборке.
    else if (!('dir' in f)) fs.writeFileSync(to, content.get(f.sha256) ?? 'файл прежней версии', { mode: f.mode })
  }
  replaceApp(fs, app, update)
  execFileSync('diff', ['-r', '--no-dereference', built, app], { stdio: 'inherit' })
  const modes = (root) => [...walk(root)].filter((p) => fs.lstatSync(p).isFile()).map((p) => `${path.relative(root, p)} ${(fs.statSync(p).mode & 0o755).toString(8)}`).sort().join('\n')
  if (modes(built) !== modes(app)) throw new Error('После обновления у файлов другие права')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
console.log(`Обновление ${latest} → ${update.header.version} совпало с полной сборкой, ${(body.length / 1024).toFixed(0)} КБ`)
