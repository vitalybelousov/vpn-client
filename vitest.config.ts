import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Стенд занимает порты и меряет время: файлы идут по очереди.
    fileParallelism: false,
  },
})
