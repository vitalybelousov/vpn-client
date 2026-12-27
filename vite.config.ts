import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [react()],
  build: { outDir: '../../dist/renderer', emptyOutDir: true, target: 'chrome140', modulePreload: false, rollupOptions: { input: ['src/renderer/index.html', 'src/renderer/popup.html'] }, sourcemap: false },
})
