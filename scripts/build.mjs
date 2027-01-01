// Сборка главного процесса, preload и интерфейса в dist/.
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { build as viteBuild } from 'vite'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
rmSync('dist', { recursive: true, force: true })
// Сумма ядра попадает в приложение: права администратора получит только этот файл.
const cores = { 'darwin-arm64': 'vendor/core/darwin-arm64/tonnel-core', 'win32-x64': 'vendor/core/win32-x64/tonnel-core.exe', wintun: 'vendor/core/win32-x64/wintun.dll' }
const coreSum = Object.fromEntries(Object.entries(cores).filter(([, f]) => existsSync(f)).map(([k, f]) => [k, createHash('sha256').update(readFileSync(f)).digest('hex')]))
const common = {
  bundle: true, platform: 'node', target: 'node24', format: 'cjs', external: ['electron', 'original-fs', 'bufferutil', 'utf-8-validate'], minify: false, loader: { '.png': 'dataurl' }, legalComments: 'inline', logLevel: 'warning',
  define: { __APP_VERSION__: JSON.stringify(pkg.version), __CORE_SHA256__: JSON.stringify(coreSum), 'import.meta.dirname': '__dirname' },
}
await build({ ...common, entryPoints: ['src/main/index.ts'], outfile: 'dist/main/index.cjs' })
await build({ ...common, entryPoints: ['src/preload/index.ts'], outfile: 'dist/preload/index.cjs' })
await viteBuild({ logLevel: 'warn' })
