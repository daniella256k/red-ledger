import { readFileSync } from 'fs'
import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

/**
 * Mermaid for draw_mermaid, written next to main.js: the self-contained
 * browser build, which the main process reads from disk on the first call and
 * runs in a hidden window (electron/services/MermaidRenderer.ts), with its
 * license and notices beside it. It is a devDependency, so none of its own
 * dependencies are packaged, and it is never part of a bundle.
 */
function mermaidAssets(): Plugin {
  const dir = resolve('node_modules/mermaid')
  const files: Array<[from: string, to: string]> = [
    ['dist/mermaid.min.js', 'mermaid.min.js'],
    ['LICENSE', 'mermaid.LICENSE.txt'],
    ['THIRD_PARTY_NOTICES', 'mermaid.THIRD_PARTY_NOTICES.txt']
  ]
  return {
    name: 'red-ledger:mermaid-assets',
    generateBundle() {
      for (const [from, to] of files) {
        this.emitFile({ type: 'asset', fileName: to, source: readFileSync(resolve(dir, from)) })
      }
    }
  }
}

// electron-vite externalizes `dependencies` for main and preload by default
// (`build.externalizeDeps`).
export default defineConfig({
  main: {
    build: {
      outDir: 'out/main',
      // Temml is bundled, not left to node_modules: write_pdf imports its
      // stylesheet with ?raw, which only the bundler can resolve.
      externalizeDeps: { exclude: ['temml'] },
      lib: {
        entry: {
          main: resolve('electron/main.ts'),
          // Background tasks' entry (out/main/taskWorker.js), run as a worker
          // thread and as a utility process; see electron/workers/background.ts.
          taskWorker: resolve('electron/workers/taskWorker.ts')
        }
      },
      rolldownOptions: {
        external: ['better-sqlite3']
      }
    },
    plugins: [mermaidAssets()]
  },
  preload: {
    build: {
      outDir: 'out/preload',
      lib: {
        entry: resolve('electron/preload.ts')
      },
      rolldownOptions: {
        output: {
          format: 'cjs',
          entryFileNames: 'preload.js'
        }
      }
    }
  },
  renderer: {
    root: '.',
    // The Android app has its own build; its files must not reload this one.
    server: { watch: { ignored: ['**/mobile/**'] } },
    build: {
      outDir: 'out/renderer',
      // Fonts stay files: the CSP's font-src 'self' blocks data: URIs.
      assetsInlineLimit: (filePath) => (filePath.endsWith('.woff2') ? false : undefined),
      rolldownOptions: {
        input: resolve('index.html')
      }
    },
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': resolve('src')
      }
    }
  }
})
