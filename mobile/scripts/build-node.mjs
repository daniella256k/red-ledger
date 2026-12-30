// Bundles the backend: Red Ledger's own main-process code with node/shims in
// place of Electron and the few modules that can't run on Android.
import { build } from 'esbuild'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { NODE_OUT, RED_LEDGER, ROOT, fromRedLedger } from './config.mjs'

const shim = (name) => resolve(ROOT, 'node', 'shims', name)
const packageDir = (name) => resolve(RED_LEDGER, 'node_modules', name)

const redLedger = {
  name: 'red-ledger',
  setup({ onResolve, onLoad, resolve: resolvePath }) {
    onResolve({ filter: /^@red-ledger\// }, ({ path, kind }) =>
      resolvePath(`./${path.slice('@red-ledger/'.length)}`, { resolveDir: RED_LEDGER, kind }))
    onResolve({ filter: /^electron$/ }, () => ({ path: shim('electron.ts') }))
    onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: shim('better-sqlite3.cjs') }))
    onResolve({ filter: /^better-sqlite3-real$/ }, () => ({ path: fromRedLedger.resolve('better-sqlite3') }))
    onResolve({ filter: /^pdf-parse$/ }, () => ({ path: shim('pdf-parse.ts') }))
    onResolve({ filter: /^@modelcontextprotocol\/sdk\/client\/stdio\.js$/ }, () => ({ path: shim('mcp-stdio.ts') }))
    onResolve({ filter: /\?raw$/ }, ({ path }) => ({ path: fromRedLedger.resolve(path.slice(0, -4)), namespace: 'raw' }))
    onLoad({ filter: /.*/, namespace: 'raw' }, ({ path }) => ({ contents: readFileSync(path, 'utf8'), loader: 'text' }))
  }
}

export async function buildNode() {
  rmSync(NODE_OUT, { recursive: true, force: true })
  mkdirSync(NODE_OUT, { recursive: true })
  const result = await build({
    entryPoints: {
      main: resolve(ROOT, 'node', 'main.ts'),
      taskWorker: resolve(RED_LEDGER, 'electron', 'workers', 'taskWorker.ts')
    },
    outdir: NODE_OUT,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    minifySyntax: true,
    minifyWhitespace: true,
    // Names stay as written and no helpers are added: some functions are sent to a hidden page as source text.
    legalComments: 'linked',
    metafile: true,
    logLevel: 'warning',
    plugins: [redLedger],
    // Bundled CommonJS packages call require() for Node's own modules.
    banner: { js: "import { createRequire as __createRequire } from 'node:module'; globalThis.require ??= __createRequire(import.meta.url);" }
  })

  writeFileSync(resolve(NODE_OUT, 'package.json'), JSON.stringify({ name: 'red-ledger-backend', type: 'module', main: 'main.mjs' }))
  // Windows line endings from the checkout would show as unsaved changes in the editor.
  mkdirSync(resolve(NODE_OUT, 'contexts'))
  for (const file of ['system.md', 'user.md', 'org.md']) {
    writeFileSync(resolve(NODE_OUT, 'contexts', file), readFileSync(resolve(RED_LEDGER, 'contexts', file), 'utf8').replaceAll('\r\n', '\n'))
  }
  const copy = (from, to) => {
    mkdirSync(dirname(resolve(NODE_OUT, to)), { recursive: true })
    cpSync(from, resolve(NODE_OUT, to))
  }
  for (const file of ['index.cjs', 'pdf.worker.mjs']) {
    copy(resolve(packageDir('pdf-parse'), 'dist/pdf-parse/cjs', file), `vendor/pdf-parse/${file}`)
  }
  copy(resolve(packageDir('pdf-parse'), 'LICENSE'), 'vendor/pdf-parse/LICENSE')
  // Only the plain-JavaScript geometry classes pdf.js needs; no native canvas.
  for (const file of ['geometry.js', 'LICENSE']) {
    copy(resolve(packageDir('@napi-rs/canvas'), file), `node_modules/@napi-rs/canvas/${file}`)
  }
  writeFileSync(resolve(NODE_OUT, 'node_modules/@napi-rs/canvas/package.json'), JSON.stringify({ name: '@napi-rs/canvas', version: '0.0.0-geometry-only' }))
  // Where MermaidRenderer looks for it: <app path>/out/main.
  copy(resolve(packageDir('mermaid'), 'dist/mermaid.min.js'), 'out/main/mermaid.min.js')
  copy(resolve(packageDir('mermaid'), 'LICENSE'), 'out/main/mermaid.LICENSE.txt')
  copy(resolve(packageDir('mermaid'), 'THIRD_PARTY_NOTICES'), 'out/main/mermaid.THIRD_PARTY_NOTICES.txt')
  return result.metafile
}

if (process.argv[1] === import.meta.filename) {
  const metafile = await buildNode()
  for (const [file, { bytes }] of Object.entries(metafile.outputs)) console.log(`${(bytes / 1e6).toFixed(2)} MB  ${file}`)
}
