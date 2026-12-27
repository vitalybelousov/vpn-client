// Печатает и сохраняет SHA-256 готовых установщиков.
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'

const files = readdirSync('release').filter((f) => /^Tonnel-.*\.(exe|dmg|zip)$/.test(f)).sort()
if (!files.length) throw new Error('В папке release нет установщиков')
const text = files.map((f) => `${createHash('sha256').update(readFileSync(`release/${f}`)).digest('hex')}  ${f}`).join('\n') + '\n'
writeFileSync('release/SHA256SUMS.txt', text)
console.log(text)
