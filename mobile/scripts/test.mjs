// Runs the tests with the desktop app's own Vitest.
import { pathToFileURL } from 'node:url'
import { RED_LEDGER, ROOT, fromRedLedger } from './config.mjs'

const { startVitest } = await import(pathToFileURL(fromRedLedger.resolve('vitest/node')).href)
const vitest = await startVitest('test', process.argv.slice(2), { run: true, watch: false, root: ROOT, config: false }, {
  configFile: false,
  root: ROOT,
  cacheDir: `${ROOT}/node_modules/.vite`,
  resolve: { alias: { '@': `${RED_LEDGER}/src`, '@red-ledger': RED_LEDGER, vitest: fromRedLedger.resolve('vitest').replace(/index\.cjs$/, 'dist/index.js') } },
  server: { fs: { allow: [ROOT, RED_LEDGER] } },
  test: { include: ['test/**/*.test.ts'], environment: 'node', testTimeout: 60_000, hookTimeout: 60_000 }
})
await vitest?.close()
