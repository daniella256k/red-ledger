import { defineConfig } from 'vitest/config'
import { resolve } from 'path'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // write_pdf inlines Temml's stylesheet with ?raw; vitest skips CSS otherwise.
    css: { include: [/temml\/dist\/Temml-Local\.css/] },
    include: ['electron/**/__tests__/**/*.test.ts', 'src/**/__tests__/**/*.test.ts']
  },
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src')
    }
  }
})
