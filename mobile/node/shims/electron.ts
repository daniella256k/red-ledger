/**
 * Stands in for the parts of Electron that Red Ledger's main process uses, so
 * its IPC adapters and services run unchanged on Android. Dialogs, pickers
 * and hidden windows are done by the page and the Android side (see link.ts).
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { ask, dataDir, post } from '../link'

export const profileDir = join(dataDir, 'profile')
export const workspacesDir = join(dataDir, 'workspaces')
const exportsDir = () => join(tmpdir(), 'exports')

// ─── IPC ────────────────────────────────────────────────────────────────────

export type IpcMainInvokeEvent = { sender: unknown }
type IpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown

const handlers = new Map<string, IpcHandler>()

export const ipcMain = {
  handle(channel: string, handler: IpcHandler) {
    if (handlers.has(channel)) throw new Error(`A handler for '${channel}' is already registered`)
    handlers.set(channel, handler)
  }
}

export function ipcChannels(): string[] {
  return [...handlers.keys()]
}

/** Files a handler wrote for the user to keep; Android asks where they go once they're written. */
const pendingExports = new Set<string>()

export async function invokeIpc(channel: string, args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`No handler registered for '${channel}'`)
  const result = await handler({ sender: mainWindow.webContents }, ...args)

  const path = (result as { ok?: unknown; path?: unknown } | null | undefined)?.path
  if (typeof path !== 'string' || !pendingExports.delete(path)) return result
  if ((result as { ok?: unknown }).ok !== true) return result
  try {
    const saved = await ask<boolean>('saveFile', { path, name: basename(path) }, { needsUser: true })
    return saved ? { ...(result as object), path: basename(path) } : { ok: false, canceled: true }
  } catch (err) {
    return { ok: false, canceled: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    await rm(dirname(path), { recursive: true, force: true })
  }
}

// ─── Windows ────────────────────────────────────────────────────────────────

type EventSender = (channel: string, value: unknown) => void
let sendEvent: EventSender = (ch, v) => post({ t: 'evt', ch, v })

/** Lets the host watch and slow down what goes to the page. */
export function setEventSender(sender: EventSender): void {
  sendEvent = sender
}

interface WindowOptions {
  width?: number
  height?: number
  webPreferences?: { javascript?: boolean }
}

class PageWebContents {
  send(channel: string, value: unknown) {
    sendEvent(channel, value)
  }
}

/** A hidden window's page: a WebView on the Android side with no network. */
class HiddenWebContents {
  private readonly ready: Promise<unknown>

  constructor(private readonly id: string, options: WindowOptions) {
    this.ready = ask('render.create', {
      id,
      width: options.width ?? 800,
      height: options.height ?? 600,
      javascript: options.webPreferences?.javascript !== false
    })
    // Reported by the first call that needs the window.
    this.ready.catch(() => {})
  }

  // Android's side allows no navigation, new windows, network or sound.
  setWindowOpenHandler() {}
  on() {}
  setAudioMuted() {}

  async load(url: string): Promise<void> {
    await this.ready
    if (url.startsWith('data:text/html')) {
      const html = decodeURIComponent(url.slice(url.indexOf(',') + 1))
      await this.withFile(html, (path) => ask('render.load', { id: this.id, path }))
      return
    }
    const blob = /^rl-blob:\/\/([0-9a-f]{64})\/?$/.exec(url)
    if (!blob) throw new Error('A hidden window only opens its own content')
    await ask('render.load', { id: this.id, blobId: blob[1] })
  }

  async executeJavaScript(code: string): Promise<unknown> {
    await this.ready
    // Red Ledger runs either a library, as a script, or one call whose result
    // it wants, written as "(function)(...)". Only the second gives a value.
    return this.withFile(code, (path) => ask('render.exec', { id: this.id, path, expression: code.startsWith('(') }))
  }

  async printToPDF(): Promise<Buffer> {
    await this.ready
    const path = join(tmpdir(), `${randomUUID()}.pdf`)
    try {
      await ask('render.pdf', { id: this.id, path })
      return await readFile(path)
    } finally {
      await rm(path, { force: true })
    }
  }

  /** Pages and scripts (Mermaid is 3 MB) go through a file rather than the message bridge. */
  private async withFile<T>(content: string, use: (path: string) => Promise<T>): Promise<T> {
    const path = join(tmpdir(), `render-${randomUUID()}.txt`)
    await writeFile(path, content, 'utf-8')
    try {
      return await use(path)
    } finally {
      await rm(path, { force: true })
    }
  }
}

export class BrowserWindow {
  readonly webContents: PageWebContents & HiddenWebContents
  private readonly id: string | null
  private destroyed = false

  constructor(options: WindowOptions | 'main') {
    if (options === 'main') {
      this.id = null
      this.webContents = new PageWebContents() as PageWebContents & HiddenWebContents
      return
    }
    this.id = randomUUID()
    this.webContents = new HiddenWebContents(this.id, options) as unknown as PageWebContents & HiddenWebContents
  }

  static getAllWindows(): BrowserWindow[] {
    return [mainWindow]
  }

  static fromWebContents(): BrowserWindow {
    return mainWindow
  }

  loadURL(url: string): Promise<void> {
    return this.webContents.load(url)
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  destroy(): void {
    if (this.destroyed || !this.id) return
    this.destroyed = true
    ask('render.destroy', { id: this.id }).catch(() => {})
  }
}

export const mainWindow = new BrowserWindow('main')

// ─── Dialogs ────────────────────────────────────────────────────────────────

interface MessageBoxOptions {
  title?: string
  message: string
  detail?: string
  type?: string
  buttons?: string[]
  defaultId?: number
  cancelId?: number
  signal?: AbortSignal
}

interface OpenDialogOptions {
  title?: string
  properties?: string[]
}

/** Electron's dialogs take the window first or not at all. */
function lastArgument<T>(args: unknown[]): T {
  return args[args.length - 1] as T
}

async function openWorkspace(): Promise<{ canceled: boolean; filePaths: string[] }> {
  await mkdir(workspacesDir, { recursive: true })
  const entries = await readdir(workspacesDir, { withFileTypes: true })
  const folders = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
  const answer = await ask<string | null>('pickFolder', { folders }, { needsUser: true })
  const name = answer === null ? '' : cleanFolderName(answer)
  if (!name) return { canceled: true, filePaths: [] }
  const path = join(workspacesDir, name)
  await mkdir(path, { recursive: true })
  return { canceled: false, filePaths: [path] }
}

/** A single folder name: no separators, control or reserved characters, and never "." or "..". */
export function cleanFolderName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/g, '').trim().replace(/^\.+/, '').trim()
  return cleaned.slice(0, 80)
}

/** Files the user picks, copied by Android into the app's cache; returns the copies. */
export async function pickFiles(multiple: boolean): Promise<string[]> {
  return (await ask<string[] | null>('pickFiles', { multiple }, { needsUser: true })) ?? []
}

export const dialog = {
  async showMessageBox(...args: unknown[]): Promise<{ response: number }> {
    const { signal, ...options } = lastArgument<MessageBoxOptions>(args)
    const cancelId = options.cancelId ?? 0
    try {
      const response = await ask<number>('messageBox', { ...options, cancelId }, { signal, needsUser: true })
      return { response: Number.isInteger(response) ? response : cancelId }
    } catch (err) {
      if (signal?.aborted) return { response: cancelId }
      throw err
    }
  },

  async showOpenDialog(...args: unknown[]): Promise<{ canceled: boolean; filePaths: string[] }> {
    const properties = lastArgument<OpenDialogOptions>(args).properties ?? []
    if (properties.includes('openDirectory')) return openWorkspace()
    const filePaths = await pickFiles(properties.includes('multiSelections'))
    return { canceled: filePaths.length === 0, filePaths }
  },

  async showSaveDialog(...args: unknown[]): Promise<{ canceled: boolean; filePath: string }> {
    const suggested = basename(lastArgument<{ defaultPath?: string }>(args).defaultPath ?? 'file')
    const folder = join(exportsDir(), randomUUID())
    await mkdir(folder, { recursive: true })
    const filePath = join(folder, suggested)
    pendingExports.add(filePath)
    return { canceled: false, filePath }
  },

  showErrorBox(title: string, content: string) {
    console.error(`${title}: ${content}`)
  }
}

// ─── Shell, clipboard, images ───────────────────────────────────────────────

/** The custom tools folder, where shell.openPath means "add tool files". Set by the host. */
let toolsDir: string | null = null
export function setToolsDir(path: string): void {
  toolsDir = path
}

export const shell = {
  async openExternal(url: string): Promise<void> {
    await ask('openUrl', { url })
  },

  /** Android can't show an app's private folder, so the tools folder offers to add files to it. */
  async openPath(path: string): Promise<string> {
    if (path !== toolsDir) return 'This folder cannot be opened on Android.'
    for (const file of await pickFiles(true)) {
      if (!file.toLowerCase().endsWith('.json')) return `${basename(file)} is not a .json tool file.`
      await copyFile(file, join(toolsDir, basename(file)))
    }
    return ''
  },

  showItemInFolder(path: string): void {
    ask('shareFile', { path, name: path.split(sep).pop() ?? 'file' }).catch((err: unknown) => {
      console.error('Could not share the file:', err)
    })
  }
}

export class ClipboardItem {
  constructor(readonly items: Record<string, Blob>) {}
}

export const clipboard = {
  async write(items: ClipboardItem[]): Promise<void> {
    const [mimeType, blob] = Object.entries(items[0]?.items ?? {})[0] ?? []
    if (!mimeType || !blob) throw new Error('Nothing to copy')
    const folder = join(tmpdir(), 'clipboard')
    await rm(folder, { recursive: true, force: true })
    await mkdir(folder, { recursive: true })
    const bytes = Buffer.from(await blob.arrayBuffer())
    const path = join(folder, `image.${imageType(bytes)}`)
    await writeFile(path, bytes)
    await ask('copyImage', { path })
  }
}

/** From the bytes, since what comes in is always labelled PNG (see nativeImage). */
function imageType(bytes: Buffer): string {
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpg'
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif'
  if (bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  return 'png'
}

/** The bytes as they are: Android's clipboard takes any image type, so nothing is converted. */
export const nativeImage = {
  createFromBuffer: (data: Buffer) => ({ isEmpty: () => data.length === 0, toPNG: () => data })
}

// ─── Encryption ─────────────────────────────────────────────────────────────

/**
 * A key kept by the Android keystore (see KeyVault.java), handed over in the
 * environment when Node starts and taken out of it at once.
 */
const masterKey = (() => {
  const text = process.env.RL_MASTER_KEY
  delete process.env.RL_MASTER_KEY
  const key = text ? Buffer.from(text, 'base64') : null
  return key?.length === 32 ? key : null
})()

export const safeStorage = {
  isAsyncEncryptionAvailable: async () => masterKey !== null,
  async encryptStringAsync(text: string): Promise<Buffer> {
    if (!masterKey) throw new Error('Encryption is not available')
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', masterKey, iv)
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), body])
  },
  async decryptStringAsync(data: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
    if (!masterKey) throw new Error('Encryption is not available')
    const decipher = createDecipheriv('aes-256-gcm', masterKey, data.subarray(0, 12))
    decipher.setAuthTag(data.subarray(12, 28))
    const result = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8')
    return { result, shouldReEncrypt: false }
  }
}

// ─── The rest ───────────────────────────────────────────────────────────────

export const app = {
  /** Mermaid is looked for in out/main under here (see scripts/build.mjs). */
  getAppPath: () => import.meta.dirname
}

const emptySession = {
  clearCache: async () => {},
  clearCodeCaches: async () => {},
  clearStorageData: async () => {},
  webRequest: { onBeforeRequest() {} },
  setPermissionRequestHandler() {}
}

export const session = { defaultSession: emptySession, fromPartition: () => emptySession }
