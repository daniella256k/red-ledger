// Builds the page: Red Ledger's own renderer with a phone layout, using the
// desktop app's installed Vite, React and Tailwind.
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { RED_LEDGER, ROOT, WWW, fromRedLedger } from './config.mjs'

const load = async (name) => import(pathToFileURL(fromRedLedger.resolve(name)).href)

/**
 * Small changes to Red Ledger's files, made while building; the files
 * themselves stay as they are. Text that is no longer there fails the build,
 * so a desktop change can't silently undo one of these.
 */
const PATCHES = [
  // Stored images: requests the app's Android code answers (or dev/server.mjs).
  ['src/lib/attachments.ts', "ATTACHMENT_URL_SCHEME = 'rl-blob'", "ATTACHMENT_URL_SCHEME = '/_rlblob_?u=x'"],
  // Enter makes a new line on a phone.
  ['src/components/Chat/ChatInput.tsx', "'Type a message... (Enter to send)'", "'Type a message...'"],
  ['src/components/Chat/ChatInput.tsx', "'Start a new conversation... (Enter to send)'", "'Start a new conversation...'"],
  ['src/components/Chat/ChatPanel.tsx', 'or select one from the sidebar to get started', 'or pick one from the menu to get started'],
  // The slider and its value ("High") say enough on a narrow screen.
  ['src/components/ui/EffortSlider.tsx', '<span>Effort</span>', '{null}'],
  // No keyboard or mouse.
  ['src/components/Context/ContextEditor.tsx', 'title="Save (Ctrl+S)"', 'title="Save"'],
  ['src/components/Chat/SvgViewer.tsx', "'Drag to move, click to fit the window' : 'Click to zoom in'} | Scroll to zoom | Esc to close", "'Drag to move, tap to fit the screen' : 'Tap or pinch to zoom in'}"],
  ['src/components/Chat/SvgViewer.tsx', 'title="Close (Esc)"', 'title="Close"'],
  ['src/App.tsx', "from './components/Layout'", "from '@mobile-layout'"]
]

function redLedgerPlugin() {
  const patched = new Map()
  for (const [file, from, to] of PATCHES) {
    const path = resolve(RED_LEDGER, file).replaceAll('\\', '/')
    patched.set(path, [...(patched.get(path) ?? []), { from, to, done: false }])
  }
  return {
    name: 'red-ledger-mobile',
    enforce: 'pre',
    async resolveId(source, importer) {
      // This folder's own files use the desktop app's React, icons, stores and so on.
      const bare = !/^[./@]|^\w:|^\0/.test(source) || /^@(?!\/|red-ledger|mobile-layout|capacitor|capawesome)/.test(source)
      if (bare && importer && !importer.includes('node_modules') && importer.replaceAll('\\', '/').startsWith(ROOT.replaceAll('\\', '/') + '/')) {
        return this.resolve(source, resolve(RED_LEDGER, 'src', 'main.tsx'), { skipSelf: true })
      }
    },
    transform(code, id) {
      const patches = patched.get(id.split('?')[0])
      if (!patches) return
      for (const patch of patches) {
        if (code.split(patch.from).length !== 2) this.error(`${id} no longer has the text a mobile patch looks for: ${patch.from}`)
        code = code.replace(patch.from, () => patch.to)
        patch.done = true
      }
      return { code, map: null }
    },
    buildEnd(error) {
      if (error) return
      for (const [path, patches] of patched) {
        if (patches.some((patch) => !patch.done)) this.error(`A mobile patch was never used: ${path}`)
      }
    }
  }
}

export async function buildWeb() {
  const { build } = await load('vite')
  const { default: react } = await load('@vitejs/plugin-react')
  const { default: tailwindcss } = await load('@tailwindcss/vite')
  const files = []
  await build({
    configFile: false,
    root: resolve(ROOT, 'web'),
    cacheDir: resolve(ROOT, 'node_modules/.vite'),
    logLevel: 'warn',
    plugins: [redLedgerPlugin(), react(), tailwindcss(), {
      name: 'list-files',
      generateBundle(_, bundle) {
        for (const chunk of Object.values(bundle)) files.push(...(chunk.moduleIds ?? []))
      }
    }],
    resolve: {
      alias: [
        { find: /^@\//, replacement: `${RED_LEDGER}/src/` },
        { find: /^@red-ledger\//, replacement: `${RED_LEDGER}/` },
        { find: /^@fontsource-variable\//, replacement: `${RED_LEDGER}/node_modules/@fontsource-variable/` },
        { find: '@mobile-layout', replacement: resolve(ROOT, 'web/MobileLayout.tsx') },
        { find: /^electron$/, replacement: resolve(ROOT, 'web/electron.ts') }
      ]
    },
    build: {
      outDir: WWW,
      // The backend is built into dist/www/nodejs.
      emptyOutDir: false,
      target: 'chrome120',
      chunkSizeWarningLimit: 5000,
      assetsInlineLimit: (file) => (file.endsWith('.woff2') ? false : undefined)
    }
  })
  return files
}

if (process.argv[1] === import.meta.filename) await buildWeb()
