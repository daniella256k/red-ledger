import { app, BrowserWindow, clipboard, dialog, Menu, protocol, screen, shell, utilityProcess } from 'electron'
import { Worker } from 'node:worker_threads'
import type { MenuItemConstructorOptions } from 'electron'
import { dirname, join } from 'path'
import { readFileSync } from 'fs'
import { readFile } from 'fs/promises'
import { release as osRelease } from 'os'
import { AUDIO_MIME_BY_EXTENSION, COMMON_TEXT_EXTENSIONS, IMAGE_MIME_BY_EXTENSION } from './services/AttachmentService'
import {
  channelFromWorker,
  runInBackground,
  stopBackgroundWorkers,
  useBackgroundRunners,
  type TaskChannel
} from './workers/background'
import { EXTRACTED_DOCUMENT_EXTENSIONS } from './services/DocumentTextService'
import { APP_NAME } from '../src/lib/appInfo'
import { resolveSettingsPath, resolveDbPath } from './services/SettingsService'
import { registerDbHandlers, getConversationService } from './ipc/db'
import { registerContextHandlers, getContextService } from './ipc/context'
import { registerSettingsHandlers, getCurrentSettings, getEnteredSettings, settingsSaved } from './ipc/settings'
import { registerFsHandlers, getWorkspaceService } from './ipc/fs'
import { registerLlmHandlers } from './ipc/llm'
import { cancelAllTurns, cancelConversationTurn, registerTurnHandlers, shutdownTurns } from './ipc/turns'
import { initSearchService } from './ipc/search'
import { initImageGenerationService } from './services/ImageGenerationService'
import { initVideoGenerationService } from './services/VideoGenerationService'
import { registerMcpHandlers, getMcpService, mcpSignInsSaved } from './ipc/mcp'
import { registerCustomToolHandlers, getCustomToolService } from './ipc/customTools'
import { registerTransferHandlers } from './ipc/transfer'
import { registerDrawingHandlers } from './ipc/drawing'
import { registerStorageHandlers } from './ipc/storage'
import { registerFileHistoryHandlers } from './ipc/fileHistory'
import { handleIpc } from './ipc/typedIpc'
import { assertObject } from './ipc/validate'
import { ATTACHMENT_URL_SCHEME } from '../src/lib/attachments'
import { blobResponse } from './services/blobResponse'
import { fitWindowState, loadWindowState, saveWindowState } from './services/windowState'
import { addLogSecretSource, cleanText, describeError, flushLog, flushLogSync, initLog, log, logEntry, logFilePath, type LogLevel } from './lib/log'

// Development runs (electron-vite dev/preview) keep their own profile, so they
// never open the real chat database or fill its caches with dev-server files.
// An explicit --user-data-dir still wins.
if (!app.isPackaged && !app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', join(app.getPath('appData'), 'red-ledger-dev'))
}

// The portable .exe runs from a temporary unpacked copy, so its portable
// folder is the resources folder beside the .exe itself.
function getPortableDir(): string {
  return process.env.PORTABLE_EXECUTABLE_DIR
    ? join(process.env.PORTABLE_EXECUTABLE_DIR, 'resources')
    : process.resourcesPath
}

// ─── Log file ────────────────────────────────────────────────────────────────

// app.log sits next to settings.json and the chat database: the profile
// folder (red-ledger, or red-ledger-dev for development runs) or, in
// portable mode, the portable folder. Help > Open Log Folder shows it.
initLog(join(dirname(resolveSettingsPath(getPortableDir(), app.getPath('userData'))), 'app.log'), {
  console: !app.isPackaged
})
// Secrets to keep out of the log: saved keys, as entered (`${env:...}`
// references) and as used (their values). MCP and custom tool secrets are
// added once those services start (registerIpcHandlers).
addLogSecretSource('settings', () => {
  try {
    return [...collectSecrets(getCurrentSettings()), ...collectSecrets(getEnteredSettings())]
  } catch {
    return []
  }
})
log.info('app', `Started ${APP_NAME} ${app.getVersion()}`, {
  electron: process.versions.electron,
  platform: `${process.platform}-${process.arch}`,
  packaged: app.isPackaged
})

/** Every string in the settings stored under a key-, token- or secret-like name, or in MCP env and headers. */
function collectSecrets(value: unknown, key = '', found: string[] = [], depth = 0): string[] {
  if (depth > 6 || value === null || value === undefined) return found
  if (typeof value === 'string') {
    if (/key|token|secret|password|auth/i.test(key) && value.trim()) found.push(value)
    return found
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSecrets(item, key, found, depth + 1)
  } else if (typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      // Header and env values (MCP servers) are secrets whatever they are called.
      const inherited = /^(headers|env)$/i.test(key) ? 'secret' : childKey
      collectSecrets(child, inherited, found, depth + 1)
    }
  }
  return found
}

// Crash handlers write at once: the process may not live to finish an asynchronous write.
process.on('uncaughtException', (err) => {
  log.error('app', 'Uncaught exception in the main process', describeError(err))
  flushLogSync()
})
process.on('unhandledRejection', (reason) => {
  log.error('app', 'Unhandled promise rejection in the main process', describeError(reason))
  flushLogSync()
})
app.on('child-process-gone', (_event, details) => {
  log.error('app', `${details.type} process gone`, { reason: details.reason, exitCode: details.exitCode, name: details.name, serviceName: details.serviceName })
})

// Saved images are served from the database at rl-blob://<sha256>. Must be
// declared before the app is ready.
protocol.registerSchemesAsPrivileged([
  // stream: generated clips play (and seek) in <video>.
  { scheme: ATTACHMENT_URL_SCHEME, privileges: { standard: true, secure: true, stream: true } }
])

type RendererMenuAction = 'exportChat' | 'importChat'

function sendMenuAction(action: RendererMenuAction): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.webContents.send('menu:action', action)
}

let mainWindow: BrowserWindow | null = null
let ipcHandlersRegistered = false

const APP_WINDOW_TITLE = `${APP_NAME} ${app.getVersion()}`
const ABOUT_AUTHOR = 'D. Cusanelli'
const ABOUT_DESCRIPTION = 'Context Aware Command Center'

async function showHelpPopup(
  title: string,
  message: string,
  detail: string
): Promise<void> {
  if (!mainWindow) return

  await dialog.showMessageBox(mainWindow, {
    type: 'info',
    buttons: ['Close'],
    defaultId: 0,
    noLink: true,
    title,
    message,
    detail
  })
}

function setApplicationMenu(): void {
  const aboutDetail = [
    `Name: ${APP_NAME}`,
    `Version: ${app.getVersion()}`,
    `Author: ${ABOUT_AUTHOR}`,
    `Description: ${ABOUT_DESCRIPTION}`
  ].join('\n')

  const gettingStartedDetail = [
    '1. Choose your LLM provider in Settings.',
    '2. Enter your API key if available. (OpenRouter recommended)',
    '3. Enter your Search API key if using web search. (Tavily recommended)',
    '4. Open Workspace and choose your active folder.',
    '5. Set the System Prompt in the Context section.'
  ].join('\n')

  const isMac = process.platform === 'darwin'
  const fileMenu: MenuItemConstructorOptions = {
    label: 'File',
    submenu: [
      {
        label: 'Export Chat...',
        accelerator: isMac ? 'Cmd+E' : 'Ctrl+E',
        click: () => sendMenuAction('exportChat')
      },
      {
        label: 'Import Chat...',
        accelerator: isMac ? 'Cmd+I' : 'Ctrl+I',
        click: () => sendMenuAction('importChat')
      },
      { type: 'separator' },
      isMac ? { role: 'close' } : { role: 'quit' }
    ]
  }

  const menuTemplate: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [{ role: 'appMenu' as const }]
      : []),
    fileMenu,
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      label: 'Help',
      submenu: [
        {
          label: 'About',
          click: () => {
            void showHelpPopup(
              `About ${APP_NAME}`,
              APP_NAME,
              aboutDetail
            )
          }
        },
        {
          label: 'Getting Started',
          click: () => {
            void showHelpPopup(
              'Getting Started',
              `How to use ${APP_NAME}`,
              gettingStartedDetail
            )
          }
        },
        { type: 'separator' },
        {
          label: 'Open Log Folder',
          click: () => {
            const path = logFilePath()
            if (path) void shell.openPath(dirname(path))
          }
        },
        {
          label: 'Copy Recent Log',
          click: () => { void copyRecentLog() }
        }
      ]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate))
}

/** Lines Help > Copy Recent Log puts on the clipboard. */
const RECENT_LOG_LINES = 500
/** Longest page message (pop-up or console error) logged. */
const PAGE_MESSAGE_MAX_CHARS = 1_000

/**
 * Puts the log's last lines on the clipboard, headed by what a bug report
 * needs: app, OS and Electron versions and the active provider and model.
 * Lines are cleaned again, so a key saved since they were written is hidden too.
 */
async function copyRecentLog(): Promise<void> {
  const path = logFilePath()
  if (!path) return
  await flushLog()
  const readLines = async (file: string) => {
    try {
      return (await readFile(file, 'utf-8')).split('\n').filter((line) => line.length > 0)
    } catch {
      return []
    }
  }
  let lines = await readLines(path)
  if (lines.length < RECENT_LOG_LINES) lines = [...(await readLines(`${path}.1`)), ...lines]
  lines = lines.slice(-RECENT_LOG_LINES).map((line) => cleanText(line))

  let provider = 'unknown'
  let model = 'unknown'
  try {
    const settings = getCurrentSettings()
    provider = settings.activeProvider
    model = settings.providers[settings.activeProvider]?.selectedModel || settings.defaultModel || 'unknown'
  } catch {
    // Settings not loaded.
  }
  const header = [
    `${APP_NAME} ${app.getVersion()}${app.isPackaged ? '' : ' (development)'}`,
    `OS: ${process.platform} ${osRelease()} (${process.getSystemVersion()}) ${process.arch}`,
    `Electron ${process.versions.electron} | Chromium ${process.versions.chrome} | Node ${process.versions.node}`,
    `Provider: ${cleanText(provider)} | Model: ${cleanText(model)}`,
    `Last ${lines.length} log lines:`,
    ''
  ]
  clipboard.writeText([...header, ...lines].join('\n') + '\n')
}

const EXTERNAL_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

function openExternalUrl(url: string): void {
  try {
    if (!EXTERNAL_URL_PROTOCOLS.has(new URL(url).protocol)) return
  } catch {
    return
  }
  void shell.openExternal(url)
}

function isSameAppUrl(currentUrl: string, targetUrl: string): boolean {
  try {
    const current = new URL(currentUrl)
    const target = new URL(targetUrl)
    if (current.protocol === 'file:') return target.protocol === 'file:' && current.pathname === target.pathname
    return current.origin === target.origin
  } catch {
    return false
  }
}

// ─── Single Instance Lock ────────────────────────────────────────────────────

// A second copy only focuses the first one (second-instance below) and quits;
// the ready handler checks gotLock so it never opens the database or a window.
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  }
})

// ─── Window Creation ─────────────────────────────────────────────────────────

const WINDOW_MIN_SIZE = { width: 900, height: 600 }

function getWindowStatePath(): string {
  return join(app.getPath('userData'), 'window-state.json')
}

function createWindow(): void {
  const prefersDarkMode = (() => {
    try {
      return getCurrentSettings().darkMode
    } catch {
      return false
    }
  })()

  // Reopen where the window was last closed, if that spot is still on a screen.
  const savedState = fitWindowState(
    loadWindowState(getWindowStatePath()),
    screen.getAllDisplays().map((display) => display.workArea),
    WINDOW_MIN_SIZE
  )

  mainWindow = new BrowserWindow({
    width: savedState?.width ?? 1400,
    height: savedState?.height ?? 900,
    ...(savedState ? { x: savedState.x, y: savedState.y } : {}),
    minWidth: WINDOW_MIN_SIZE.width,
    minHeight: WINDOW_MIN_SIZE.height,
    title: APP_WINDOW_TITLE,
    backgroundColor: prefersDarkMode ? '#1F1A19' : '#FDFCF8',
    icon: join(__dirname, '../../build/icon.png'),
    webPreferences: {
      preload: join(__dirname, '../preload/preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: true,
      // Keep renderer timers and IPC handling active while minimized/backgrounded
      // so long-running streams/tool calls can complete.
      backgroundThrottling: false
    }
  })

  if (savedState?.isMaximized) mainWindow.maximize()

  mainWindow.on('close', () => {
    if (!mainWindow) return
    // Normal bounds are the size it restores to, even when closed maximized.
    saveWindowState(getWindowStatePath(), {
      ...mainWindow.getNormalBounds(),
      isMaximized: mainWindow.isMaximized()
    })
  })

  // Keep native window title controlled by main process.
  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault()
    mainWindow?.setTitle(APP_WINDOW_TITLE)
  })

  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow?.setTitle(APP_WINDOW_TITLE)
  })

  // The page's own failures: uncaught errors and console.error calls.
  mainWindow.webContents.on('console-message', (details) => {
    if (details.level !== 'error') return
    // Capped; URLs in it are cut to their host, like everything logged.
    log.error('page', details.message.slice(0, PAGE_MESSAGE_MAX_CHARS), {
      source: details.sourceId ? `${details.sourceId}:${details.lineNumber}` : undefined
    })
  })
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    log.error('page', 'Page process gone', { reason: details.reason, exitCode: details.exitCode })
  })
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame) log.error('page', 'Page failed to load', { errorCode, errorDescription, url: validatedURL })
  })
  mainWindow.on('unresponsive', () => log.warn('page', 'Window stopped responding'))
  mainWindow.on('responsive', () => log.info('page', 'Window responding again'))

  // ─── External links open in the default browser, never in-app ────────────
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url)
    return { action: 'deny' }
  })

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const currentUrl = mainWindow?.webContents.getURL() ?? ''
    if (isSameAppUrl(currentUrl, url)) return
    event.preventDefault()
    openExternalUrl(url)
  })

  // Load the app. The theme rides along in the URL so the page can apply it
  // before first paint (public/theme-boot.js); settings arrive later over IPC.
  const theme = prefersDarkMode ? 'dark' : 'light'
  if (process.env.NODE_ENV === 'development' || process.env.ELECTRON_RENDERER_URL) {
    const url = new URL(process.env.ELECTRON_RENDERER_URL || 'http://localhost:5173')
    url.searchParams.set('theme', theme)
    mainWindow.loadURL(url.toString())
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'), { query: { theme } })
  }

  // ─── Right-click context menu (spell suggestions + edit actions) ─────────
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const {
      editFlags,
      isEditable,
      selectionText,
      misspelledWord,
      dictionarySuggestions = []
    } = params
    const hasSelection = selectionText.trim().length > 0
    const hasMisspelling = isEditable && misspelledWord.trim().length > 0

    const menuTemplate: MenuItemConstructorOptions[] = []

    if (hasMisspelling) {
      if (dictionarySuggestions.length > 0) {
        menuTemplate.push(...dictionarySuggestions.map((suggestion) => ({
          label: suggestion,
          click: () => {
            mainWindow?.webContents.replaceMisspelling(suggestion)
          }
        })))
      } else {
        menuTemplate.push({
          label: 'No Spelling Suggestions',
          enabled: false
        })
      }

      menuTemplate.push({
        label: `Add "${misspelledWord}" to Dictionary`,
        click: () => {
          mainWindow?.webContents.session.addWordToSpellCheckerDictionary(misspelledWord)
        }
      })
      menuTemplate.push({ type: 'separator' })
    }

    menuTemplate.push(
      {
        label: 'Cut',
        role: 'cut',
        enabled: isEditable && hasSelection && editFlags.canCut,
        visible: isEditable
      },
      {
        label: 'Copy',
        role: 'copy',
        enabled: hasSelection && editFlags.canCopy,
        visible: hasSelection || isEditable
      },
      {
        label: 'Paste',
        role: 'paste',
        enabled: isEditable && editFlags.canPaste,
        visible: isEditable
      },
      { type: 'separator', visible: isEditable },
      {
        label: 'Select All',
        role: 'selectAll',
        enabled: editFlags.canSelectAll,
        visible: isEditable
      }
    )

    const menu = Menu.buildFromTemplate(menuTemplate)

    // Only show the menu if there's something useful to show
    if (hasSelection || isEditable || hasMisspelling) {
      menu.popup()
    }
  })

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

// ─── Path Resolution ────────────────────────────────────────────────────────

function getContextDir(): string {
  return join(app.getPath('userData'), 'contexts')
}

function getBundledContextDir(): string {
  if (process.env.NODE_ENV === 'development' || !app.isPackaged) {
    return join(app.getAppPath(), 'contexts')
  }
  return join(process.resourcesPath, 'contexts')
}

// ─── IPC Handler Registration ────────────────────────────────────────────────

async function registerIpcHandlers(): Promise<void> {
  if (ipcHandlersRegistered) return
  ipcHandlersRegistered = true

  // Resolve paths
  // The portable .exe runs from a temporary unpacked copy, so its portable
  // folder is the resources folder beside the .exe itself.
  const portableDir = getPortableDir()
  const settingsPath = resolveSettingsPath(portableDir, app.getPath('userData'))
  const dbPath = resolveDbPath(portableDir, app.getPath('userData'))

  // 1. Database. New chats take the active context profile (context is
  // registered in step 4, before any chat can be created). A deleted chat's
  // running reply stops first, so it doesn't keep calling tools.
  registerDbHandlers(dbPath, {
    getDefaultProfileId: () => getContextService().getActiveProfileId()
  }, {
    beforeDeleteConversation: cancelConversationTurn
  })

  // 2. Settings (wires workspace path side effect)
  await registerSettingsHandlers(settingsPath, (settings) => {
    // When settings change, sync workspace path to the workspace service.
    // This replaces the old hidden coupling between settings.ts and fs.ts.
    // Guard: WorkspaceService may not exist yet during initial settings load
    // (registerFsHandlers runs after this). The initial sync is handled
    // explicitly below.
    try {
      getWorkspaceService().setWorkspacePath(settings.lastWorkspacePath ?? null)
    } catch {
      // WorkspaceService not initialized yet — initial sync handled below
    }
    // Same for MCP connections: unchanged servers are left alone.
    try {
      getMcpService().applyServers(settings.mcpServers, settings.lastWorkspacePath ?? null)
    } catch {
      // McpService not initialized yet — initial connect handled below
    }
    // A renamed connection may now share a tool file's name prefix.
    try {
      getCustomToolService().syncReservedPrefixes()
    } catch {
      // CustomToolService not initialized yet — initial load handled below
    }
  })

  // 3. File system (needs settings for strict mode checks)
  registerFsHandlers(getCurrentSettings)
  // Sync persisted workspace path now that WorkspaceService exists.
  getWorkspaceService().setWorkspacePath(getCurrentSettings().lastWorkspacePath ?? null)

  // 4. Context files
  registerContextHandlers(getContextDir(), getBundledContextDir())

  // 5. Search (needs settings for API keys)
  initSearchService(getCurrentSettings)
  // Image generation (uses the OpenRouter or OpenAI key from Providers)
  initImageGenerationService(getCurrentSettings)
  initVideoGenerationService(getCurrentSettings)

  // 6. MCP connections (registers each server's tools in the tool registry)
  // Sign-in tokens live next to settings.json (so portable mode keeps them together).
  await registerMcpHandlers(getCurrentSettings, join(dirname(settingsPath), 'mcp-auth.json'))
  getMcpService().applyServers(getCurrentSettings().mcpServers, getCurrentSettings().lastWorkspacePath ?? null)

  // 6a. Custom tools: JSON files in the tools folder next to settings.json
  // (so portable mode keeps them together), sent through the search service.
  registerCustomToolHandlers(join(dirname(settingsPath), 'tools'), getCurrentSettings)

  // 7. LLM streaming (needs settings + context for system prompt)
  registerLlmHandlers({
    getSettings: getCurrentSettings,
    getSystemPrompt: (conversationId) => getContextService().assembleSystemPrompt(
      getConversationService().getConversation(conversationId)?.profileId
    ),
    getAttachmentBlob: (blobId) => getConversationService().getAttachmentBlob(blobId)
  })

  // 7a. Chat turns: replies and compactions run here in the main process,
  // so they carry on across chat switches and page reloads, several at once.
  registerTurnHandlers({
    getSettings: getCurrentSettings,
    getWindow: () => mainWindow
  })

  // 8. Chat import/export
  registerTransferHandlers(getConversationService())
  registerDrawingHandlers()

  // 8a. Undoing a reply's file changes
  registerFileHistoryHandlers(getConversationService().fileHistory)

  // 8b. Storage panel
  registerStorageHandlers({
    conversations: getConversationService(),
    dbPath,
    profilePath: app.getPath('userData')
  })

  // 9. Dialog handlers (remain inline — they're simple and window-dependent)
  handleIpc('dialog:confirm', async (_event, options) => {
    assertObject(options, 'options')
    if (!mainWindow) return false
    const result = await dialog.showMessageBox(mainWindow, {
      type: 'question',
      buttons: ['Cancel', 'OK'],
      defaultId: 0,
      title: options.title,
      message: options.message,
      detail: options.detail
    })
    return result.response === 1
  })

  // 10. Pop-ups the page shows go in the log too.
  handleIpc('log:write', (_event, entry) => {
    assertObject(entry, 'entry')
    // Capped; URLs in it are cut to their host, like everything logged.
    const message = typeof entry.message === 'string' ? entry.message.slice(0, PAGE_MESSAGE_MAX_CHARS) : ''
    if (!message) return
    const level: LogLevel = entry.level === 'error' ? 'error' : 'warn'
    logEntry(level, 'popup', message)
  })

  // MCP and custom tool secrets (env and header values, OAuth tokens).
  addLogSecretSource('mcp', () => getMcpService().logSecrets())
  addLogSecretSource('customTools', () => getCustomToolService().logSecrets())

  handleIpc('dialog:openTextFile', async () => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Load Context from File',
      filters: [
        { name: 'Text Files', extensions: ['md', 'txt', 'markdown'] },
        { name: 'All Files', extensions: ['*'] }
      ],
      properties: ['openFile']
    })

    if (result.canceled || result.filePaths.length === 0) return null

    try {
      return readFileSync(result.filePaths[0], 'utf-8')
    } catch {
      return null
    }
  })

  handleIpc('dialog:openAttachmentFiles', async () => {
    if (!mainWindow) return []
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Attach Files',
      filters: [
        {
          name: 'Text, Code, Documents, Spreadsheets, Images, Audio',
          extensions: [
            ...COMMON_TEXT_EXTENSIONS,
            ...EXTRACTED_DOCUMENT_EXTENSIONS,
            ...Object.keys({ ...IMAGE_MIME_BY_EXTENSION, ...AUDIO_MIME_BY_EXTENSION }).map((extension) => extension.slice(1))
          ]
        },
        { name: 'All Files', extensions: ['*'] }
      ],
      properties: ['openFile', 'multiSelections']
    })

    if (result.canceled || result.filePaths.length === 0) return []

    const { attachments, failed } = await runInBackground('parseAttachments', { filePaths: result.filePaths })

    if (failed.length > 0) {
      await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['OK'],
        defaultId: 0,
        title: 'Attachment Parsing Failed',
        message: 'Some files could not be attached.',
        detail: failed.join('\n')
      })
    }

    return attachments
  })

  handleIpc('attachment:parseFiles', async (_event, filePaths) => {
    if (!Array.isArray(filePaths)) {
      return { attachments: [], failed: [] }
    }
    const validFilePaths = filePaths.filter((value): value is string => typeof value === 'string' && value.length > 0)
    if (validFilePaths.length === 0) {
      return { attachments: [], failed: [] }
    }
    return runInBackground('parseAttachments', { filePaths: validFilePaths })
  })
}

// ─── Background tasks ────────────────────────────────────────────────────────

/**
 * The background tasks' entry, built beside this file (a second entry in
 * electron.vite.config.ts), run as a worker thread for searches and as a
 * utility process for documents.
 */
const taskWorkerPath = join(__dirname, 'taskWorker.js')

/**
 * The documents lane's runner: a utility process (see workers/background.ts
 * for why not a thread). Messages wait until the process has started.
 */
function documentProcessChannel(): TaskChannel {
  const child = utilityProcess.fork(taskWorkerPath, [], { serviceName: `${APP_NAME} documents`, stdio: 'pipe' })
  // Its logs (e.g. why a file couldn't be read) go to the app's own log.
  child.stdout?.on('data', (data: Buffer) => process.stdout.write(`[documents] ${data}`))
  // Its own log entries come over its message channel (see background.ts).
  child.stderr?.on('data', (data: Buffer) => process.stderr.write(`[documents] ${data}`))
  let started = false
  const queued: unknown[] = []
  child.once('spawn', () => {
    started = true
    for (const message of queued.splice(0)) child.postMessage(message)
  })
  return {
    post: (message) => {
      if (started) child.postMessage(message)
      else queued.push(message)
    },
    onMessage: (listener) => { child.on('message', listener) },
    onExit: (listener) => {
      child.once('exit', (code) => listener(new Error(`The document process stopped unexpectedly (exit code ${code}).`)))
    },
    stop: () => { child.kill() }
  }
}

// ─── App Lifecycle ───────────────────────────────────────────────────────────

/**
 * Serves saved images and clips to the page. Ids are content hashes, and
 * responses are never cached, so Chromium keeps no second copy on disk and a
 * removed image is gone at once. Clips are asked for in byte ranges as they
 * play, so the last one read is kept in memory briefly instead of reading it
 * from the database again for every range.
 */
function registerAttachmentProtocol(): void {
  let recent: { id: string; blob: { data: Buffer; mimeType: string }; timer: ReturnType<typeof setTimeout> } | null = null
  protocol.handle(ATTACHMENT_URL_SCHEME, (request) => {
    const id = new URL(request.url).hostname
    const range = request.headers.get('range')
    let blob = recent?.id === id ? recent.blob : null
    if (!blob) {
      blob = getConversationService().getAttachmentBlob(id)
      if (!blob) return new Response('Not found', { status: 404 })
    }
    if (range) {
      if (recent) clearTimeout(recent.timer)
      recent = { id, blob, timer: setTimeout(() => { recent = null }, 30_000) }
    }
    return blobResponse(blob, range)
  })
}

app.whenReady().then(async () => {
  if (!gotLock) return
  useBackgroundRunners({
    search: () => channelFromWorker(new Worker(taskWorkerPath, { name: 'red-ledger-search' })),
    // A page too big to read stops its own thread, not the app.
    pages: () => channelFromWorker(new Worker(taskWorkerPath, {
      name: 'red-ledger-pages',
      resourceLimits: { maxOldGenerationSizeMb: 1024 }
    })),
    // A calculation that grows too big stops its own thread, not the app.
    math: () => channelFromWorker(new Worker(taskWorkerPath, {
      name: 'red-ledger-math',
      resourceLimits: { maxOldGenerationSizeMb: 256 }
    })),
    documents: documentProcessChannel
  })
  try {
    await registerIpcHandlers()
  } catch (err) {
    // Quit while still starting (at a keychain prompt, say): the database is closed already.
    if (shutdownStarted) return
    // Most likely the chat database: made by a newer version, or an upgrade
    // step failed. Say so plainly instead of opening a window that can't work.
    log.error('app', 'Could not start', describeError(err))
    flushLogSync()
    dialog.showErrorBox(`${APP_NAME} could not start`, err instanceof Error ? err.message : String(err))
    app.exit(1)
    return
  }
  if (shutdownStarted) return
  registerAttachmentProtocol()

  createWindow()
  setApplicationMenu()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  } else {
    // macOS keeps the app open without a window. Running turns stop, since
    // there is no window to ask about file changes and Strict Mode requests.
    cancelAllTurns()
  }
})

let shutdownStarted = false
let logFlushedForQuit = false

/** Settings, API keys and sign-ins still being written; not waited for longer than this. */
const LAST_SAVES_LIMIT_MS = 3_000

function lastSaves(): Promise<unknown> {
  return Promise.race([
    Promise.all([settingsSaved(), mcpSignInsSaved()]),
    new Promise((resolve) => setTimeout(resolve, LAST_SAVES_LIMIT_MS))
  ])
}

// The last saves and the log's last lines land before the app exits: quitting
// waits for them once; anything logged after that is written at once.
app.on('will-quit', (event) => {
  if (logFlushedForQuit) {
    flushLogSync()
    return
  }
  event.preventDefault()
  logFlushedForQuit = true
  void lastSaves().then(() => flushLog()).finally(() => app.quit())
})

app.on('before-quit', (event) => {
  // Close MCP connections (and their child processes) first, then quit for real.
  if (!shutdownStarted) {
    shutdownStarted = true
    // Running turns stop and save what they wrote while the database is open.
    shutdownTurns()
    stopBackgroundWorkers()
    let mcpService: ReturnType<typeof getMcpService> | null = null
    try {
      mcpService = getMcpService()
    } catch {
      // Never initialized
    }
    if (mcpService) {
      event.preventDefault()
      void mcpService.closeAll().finally(() => app.quit())
      return
    }
  }

  try {
    getConversationService()?.close()
  } catch {
    // Database may already be closed
  }
})
