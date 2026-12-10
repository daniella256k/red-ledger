import { app, BrowserWindow, session, type Session } from 'electron'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { MAX_MERMAID_CHARS, type MermaidSyntaxError } from '../../src/lib/mermaidDrawing'

/**
 * Renders draw_mermaid's diagrams to SVG. Mermaid lays text out by measuring
 * it in a DOM, which the main process doesn't have, so it runs in a hidden,
 * sandboxed window made for the one diagram and closed after, like
 * SvgRasterizer's.
 *
 * Mermaid is the pinned browser build the main build copies next to main.js
 * (see mermaidAssets in electron.vite.config.ts). It is read from disk on the
 * first diagram, not at startup, and injected into the window's page, which
 * is a data: URL with nothing to load: no network, so offline mode is fine.
 */

/** The file the build writes next to main.js. */
export const MERMAID_SCRIPT_FILE = 'mermaid.min.js'
const RENDER_TIMEOUT_MS = 15_000

export type MermaidRenderResult =
  | { ok: true; svg: string; diagramType: string }
  | { ok: false; syntaxError: MermaidSyntaxError }

let scriptPromise: Promise<string> | null = null
let renderSession: Session | null = null

/**
 * The render windows' own in-memory session, which refuses every request but
 * the page itself: belt and braces on top of Mermaid's strict mode, and kept
 * apart from the app's default session and its request handlers.
 */
function offlineSession(): Session {
  if (!renderSession) {
    renderSession = session.fromPartition('red-ledger-mermaid', { cache: false })
    renderSession.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !details.url.startsWith('data:') })
    })
    renderSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  }
  return renderSession
}

/** Mermaid's source, read once and kept. A failed read is retried next time. */
function loadMermaidScript(): Promise<string> {
  if (!scriptPromise) {
    const path = join(app.getAppPath(), 'out', 'main', MERMAID_SCRIPT_FILE)
    scriptPromise = readFile(path, 'utf-8').catch((err: unknown) => {
      scriptPromise = null
      throw new Error(`Mermaid is missing from this build (${path}): ${err instanceof Error ? err.message : String(err)}`)
    })
  }
  return scriptPromise
}

type PageResult =
  | { svg: string; diagramType: string }
  | { syntaxError: { message: string; line?: number } }

/**
 * Runs inside the hidden window, after Mermaid's script. Pure SVG output:
 * strict security (no scripts, links or click handlers in the diagram) and no
 * HTML labels, so text is <text>, never <foreignObject>.
 */
async function renderInPage(source: string, maxTextSize: number): Promise<PageResult> {
  const mermaid = (globalThis as unknown as { mermaid: {
    initialize(config: Record<string, unknown>): void
    parse(text: string): Promise<{ diagramType: string } | false>
    render(id: string, text: string): Promise<{ svg: string; diagramType: string }>
  } }).mermaid

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
    suppressErrorRendering: true,
    maxTextSize,
    theme: 'default'
  })

  const syntaxError = (err: unknown) => {
    const error = err as { message?: unknown; hash?: { loc?: { first_line?: unknown }; line?: unknown } } | null
    const message = typeof error?.message === 'string' ? error.message : String(err)
    const firstLine = error?.hash?.loc?.first_line
    const zeroBased = error?.hash?.line
    const line = typeof firstLine === 'number' ? firstLine
      : typeof zeroBased === 'number' ? zeroBased + 1
        : undefined
    return { syntaxError: line === undefined ? { message } : { message, line } }
  }

  try {
    await mermaid.parse(source)
  } catch (err) {
    return syntaxError(err)
  }
  try {
    const { svg, diagramType } = await mermaid.render('diagram', source)
    return { svg, diagramType }
  } catch (err) {
    // Some diagram types only find a mistake while laying it out.
    return syntaxError(err)
  }
}

export async function renderMermaid(source: string): Promise<MermaidRenderResult> {
  const script = await loadMermaidScript()
  const win = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: {
      session: offlineSession(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false
    }
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // Nothing in the page may load or navigate anywhere.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    await win.loadURL('data:text/html;charset=utf-8,<!doctype html><meta charset="utf-8"><title>render</title><body></body>')

    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Rendering the diagram took too long')), RENDER_TIMEOUT_MS)
    })
    const render = (async () => {
      // `;0` so the page doesn't hand the whole library back as the script's value.
      await win.webContents.executeJavaScript(`${script}\n;0`, true)
      const call = `(${renderInPage.toString()})(${JSON.stringify(source)}, ${MAX_MERMAID_CHARS})`
      return win.webContents.executeJavaScript(call, true) as Promise<PageResult>
    })()
    const result = await Promise.race([render, timeout])

    if ('syntaxError' in result) return { ok: false, syntaxError: result.syntaxError }
    if (typeof result?.svg !== 'string') throw new Error('Rendering the diagram gave no SVG')
    return { ok: true, svg: result.svg, diagramType: String(result.diagramType ?? '') }
  } finally {
    clearTimeout(timer)
    // Destroying the window also stops a layout that never finishes.
    if (!win.isDestroyed()) win.destroy()
  }
}
