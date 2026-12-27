// Решает, выпуск это или репетиция, и не даёт выпустить то, что не готово. Вызывается из .github/workflows/release.yml.
//   node scripts/release-plan.mjs            для запроса на слияние: выпуск проверяется строго, остальное — репетиция
//   node scripts/release-plan.mjs --release  для main: либо всё готово к выпуску, либо ошибка
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { newer } from '../src/main/update/format.ts'

const read = (f) => JSON.parse(readFileSync(f, 'utf8'))
const { version } = read('package.json')
const lock = read('package-lock.json')
const latest = read('latest.json').version
const plan = existsSync('updates/release.json') ? read('updates/release.json') : null
const strict = process.argv[2] === '--release'
const valid = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/
const release = !!plan && (!valid.test(plan.version) || newer(plan.version, latest))

if (strict || release) {
  const stop = (why) => {
    throw new Error(`Выпускать нельзя: ${why}`)
  }
  if (!plan) stop('нет файла updates/release.json')
  if (!valid.test(plan.version)) stop('в updates/release.json неверный номер версии')
  if (!newer(plan.version, latest)) stop(`версия ${plan.version} не новее выпущенной ${latest}`)
  if (version !== plan.version || lock.version !== version || lock.packages[''].version !== version) stop(`в package.json и package-lock.json должна быть версия ${plan.version}`)
  if (!Array.isArray(plan.notes) || !plan.notes.length || !plan.notes.every((n) => typeof n === 'string' && n.trim())) stop('в updates/release.json не написано, что нового')
}

console.log(release ? `Выпуск ${version} после ${latest}` : `Репетиция: выпущена ${latest}, новой версии нет`)
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `release=${release}\nversion=${version}\n`)
