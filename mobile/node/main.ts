/**
 * Red Ledger's backend on Android: does what electron/main.ts does on a
 * desktop, with the same IPC adapters and services, minus windows and menus.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { Worker } from 'node:worker_threads'
import { registerDbHandlers, getConversationService } from '@red-ledger/electron/ipc/db'
import { registerContextHandlers, getContextService } from '@red-ledger/electron/ipc/context'
import { registerSettingsHandlers, getCurrentSettings, getEnteredSettings } from '@red-ledger/electron/ipc/settings'
import { registerFsHandlers, getWorkspaceService } from '@red-ledger/electron/ipc/fs'
import { registerLlmHandlers } from '@red-ledger/electron/ipc/llm'
import { cancelConversationTurn, registerTurnHandlers } from '@red-ledger/electron/ipc/turns'
import { initSearchService } from '@red-ledger/electron/ipc/search'
import { registerMcpHandlers, getMcpService } from '@red-ledger/electron/ipc/mcp'
import { registerCustomToolHandlers, getCustomToolService } from '@red-ledger/electron/ipc/customTools'
import { registerTransferHandlers } from '@red-ledger/electron/ipc/transfer'
import { registerDrawingHandlers } from '@red-ledger/electron/ipc/drawing'
import { registerStorageHandlers } from '@red-ledger/electron/ipc/storage'
import { registerFileHistoryHandlers } from '@red-ledger/electron/ipc/fileHistory'
import { assertObject } from '@red-ledger/electron/ipc/validate'
import { initImageGenerationService } from '@red-ledger/electron/services/ImageGenerationService'
import mobilePackage from '../package.json'
import { initVideoGenerationService } from '@red-ledger/electron/services/VideoGenerationService'
import { channelFromWorker, runInBackground, useBackgroundRunners, type TaskChannel } from '@red-ledger/electron/workers/background'
import { addLogSecretSource, cleanText, describeError, flushLog, flushLogSync, initLog, log, logEntry, logFilePath } from '@red-ledger/electron/lib/log'
import { APP_NAME, APP_VERSION } from '@red-ledger/src/lib/appInfo'
import type { TurnEvent } from '@red-ledger/src/types'
import type { Wire } from './bridge'
import { dataDir, onMessage, openQuestionCount, post, watchQuestions } from './link'
import { createTurnCoalescer } from './coalesce'
import { createTurnJournal } from './interrupted'
import { startLocalServer } from './local-server'
import {
  dialog, invokeIpc, ipcMain, mainWindow, pickFiles, profileDir, setEventSender, setToolsDir, workspacesDir
} from './shims/electron'

const PAGE_MESSAGE_MAX_CHARS = 1_000
const RECENT_LOG_LINES = 500

// Dependencies that ask for a home folder get the app's own.
process.env.HOME ??= dataDir
mkdirSync(profileDir, { recursive: true })
mkdirSync(workspacesDir, { recursive: true })
// Left over from a run Android ended: picked files, half-saved exports.
for (const name of ['exports', 'imports', 'clipboard', 'camera']) rmSync(join(tmpdir(), name), { recursive: true, force: true })

initLog(join(profileDir, 'app.log'), { console: false })

/** Every string stored under a key-, token- or secret-like name (as electron/main.ts collects them). */
function collectSecrets(value: unknown, key = '', found: string[] = [], depth = 0): string[] {
  if (depth > 6 || value === null || value === undefined) return found
  if (typeof value === 'string') {
    if (/key|token|secret|password|auth/i.test(key) && value.trim()) found.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collectSecrets(item, key, found, depth + 1)
  } else if (typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) {
      collectSecrets(child, /^(headers|env)$/i.test(key) ? 'secret' : childKey, found, depth + 1)
    }
  }
  return found
}

addLogSecretSource('settings', () => {
  try {
    return [...collectSecrets(getCurrentSettings()), ...collectSecrets(getEnteredSettings())]
  } catch {
    return []
  }
})
log.info('app', `Started ${APP_NAME} Mobile ${mobilePackage.version} (desktop ${APP_VERSION})`, {
  node: process.versions.node,
  platform: `${process.platform}-${process.arch}`
})

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err)
  log.error('app', 'Uncaught exception in the backend', describeError(err))
  flushLogSync()
})
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason)
  log.error('app', 'Unhandled promise rejection in the backend', describeError(reason))
  flushLogSync()
})

// ─── What is running, for the background service ────────────────────────────

const journal = createTurnJournal(join(profileDir, 'running-turns.json'))
let finished = 0
let signIns = 0
const server = startLocalServer({
  infoPath: join(dataDir, 'host.json'),
  getBlob: (id) => getConversationService().getAttachmentBlob(id)
})
const updateStatus = () => server.setStatus({
  busy: journal.count + signIns,
  questions: openQuestionCount(),
  finished
})
watchQuestions(updateStatus)

const sendTurnEvent = createTurnCoalescer((event) => post({ t: 'evt', ch: 'turn:event', v: event }))
setEventSender((channel, value) => {
  if (channel !== 'turn:event') {
    post({ t: 'evt', ch: channel, v: value })
    return
  }
  const event = value as TurnEvent
  if (event.type === 'started') journal.started(event.turn.turnId, event.turn.conversationId)
  if (event.type === 'finished') {
    journal.finished(event.turnId)
    finished++
  }
  updateStatus()
  sendTurnEvent(event)
})

// ─── Background work ────────────────────────────────────────────────────────

const workerPath = join(import.meta.dirname, 'taskWorker.mjs')

/**
 * The documents lane. On a desktop it is a process of its own, because
 * stopping a thread pdf.js ran in crashes the app. Android allows no child
 * processes, so it is a thread that is never stopped: one that hangs on a bad
 * file is left behind and the next document gets a new one.
 */
function documentsChannel(): TaskChannel {
  const channel = channelFromWorker(new Worker(workerPath, { name: 'red-ledger-documents' }))
  return {
    ...channel,
    stop: () => log.warn('app', 'Left a stuck document reader behind')
  }
}

useBackgroundRunners({
  search: () => channelFromWorker(new Worker(workerPath, { name: 'red-ledger-search' })),
  pages: () => channelFromWorker(new Worker(workerPath, {
    name: 'red-ledger-pages',
    resourceLimits: { maxOldGenerationSizeMb: 384 }
  })),
  math: () => channelFromWorker(new Worker(workerPath, {
    name: 'red-ledger-math',
    resourceLimits: { maxOldGenerationSizeMb: 128 }
  })),
  documents: documentsChannel
})

// ─── Handlers (the order electron/main.ts registers them in) ────────────────

async function registerHandlers(): Promise<void> {
  const dbPath = join(profileDir, 'conversations.db')
  registerDbHandlers(dbPath, {
    getDefaultProfileId: () => getContextService().getActiveProfileId()
  }, {
    beforeDeleteConversation: cancelConversationTurn
  })

  let started = false
  await registerSettingsHandlers(join(profileDir, 'settings.json'), (settings) => {
    if (!started) return
    getWorkspaceService().setWorkspacePath(settings.lastWorkspacePath ?? null)
    getMcpService().applyServers(settings.mcpServers, settings.lastWorkspacePath ?? null)
    getCustomToolService().syncReservedPrefixes()
  })

  registerFsHandlers(getCurrentSettings)
  getWorkspaceService().setWorkspacePath(getCurrentSettings().lastWorkspacePath ?? null)
  registerContextHandlers(join(profileDir, 'contexts'), join(import.meta.dirname, 'contexts'))
  initSearchService(getCurrentSettings)
  initImageGenerationService(getCurrentSettings)
  initVideoGenerationService(getCurrentSettings)

  await registerMcpHandlers(getCurrentSettings, join(profileDir, 'mcp-auth.json'))
  getMcpService().applyServers(getCurrentSettings().mcpServers, getCurrentSettings().lastWorkspacePath ?? null)

  const toolsDir = join(profileDir, 'tools')
  setToolsDir(toolsDir)
  registerCustomToolHandlers(toolsDir, getCurrentSettings)
  started = true

  registerLlmHandlers({
    getSettings: getCurrentSettings,
    getSystemPrompt: (conversationId) => getContextService().assembleSystemPrompt(
      getConversationService().getConversation(conversationId)?.profileId
    ),
    getAttachmentBlob: (blobId) => getConversationService().getAttachmentBlob(blobId)
  })
  registerTurnHandlers({ getSettings: getCurrentSettings, getWindow: () => mainWindow as never })
  registerTransferHandlers(getConversationService())
  registerDrawingHandlers()
  registerFileHistoryHandlers(getConversationService().fileHistory)
  registerStorageHandlers({ conversations: getConversationService(), dbPath, profilePath: profileDir })

  addLogSecretSource('mcp', () => getMcpService().logSecrets())
  addLogSecretSource('customTools', () => getCustomToolService().logSecrets())

  registerPageHandlers()
}

/** The handlers electron/main.ts keeps inline. */
function registerPageHandlers(): void {
  ipcMain.handle('dialog:confirm', async (_event, options) => {
    const { title, message, detail } = assertObject(options, 'options') as { title?: string; message: string; detail?: string }
    const answer = await dialog.showMessageBox({ title, message, detail, buttons: ['Cancel', 'OK'] })
    return answer.response === 1
  })

  ipcMain.handle('log:write', (_event, value) => {
    const entry = assertObject(value, 'entry')
    const message = typeof entry.message === 'string' ? entry.message.slice(0, PAGE_MESSAGE_MAX_CHARS) : ''
    if (message) logEntry(entry.level === 'error' ? 'error' : 'warn', 'popup', message)
  })

  ipcMain.handle('dialog:openTextFile', async () => {
    const [path] = await pickFiles(false)
    return path ? readFileSync(path, 'utf-8') : null
  })

  // The page asks where to look first and hands over what was picked (web/attach.ts).
  ipcMain.handle('dialog:openAttachmentFiles', () => [])

  /** Reads files Android copied in for the chat, and nothing else of the app's; the copies are then deleted. */
  ipcMain.handle('attachment:parseFiles', async (_event, paths) => {
    const imports = join(tmpdir(), 'imports')
    if (!Array.isArray(paths) || paths.length === 0 || !existsSync(imports)) return { attachments: [], failed: [] }
    const root = realpathSync(imports)
    const filePaths = paths.filter((path) => typeof path === 'string' && existsSync(path) && dirname(dirname(realpathSync(path))) === root)
    try {
      return await runInBackground('parseAttachments', { filePaths })
    } finally {
      for (const path of filePaths) rmSync(dirname(path), { recursive: true, force: true })
    }
  })

  // ─── Only on mobile ───

  /** Copies files the user picks into the open workspace, never over an existing one. */
  ipcMain.handle('mobile:addFiles', async () => {
    const workspace = getWorkspaceService().getWorkspacePath()
    if (!workspace || !existsSync(workspace) || !statSync(workspace).isDirectory()) {
      throw new Error('Open a workspace folder first.')
    }
    const added: string[] = []
    for (const source of await pickFiles(true)) {
      const extension = extname(source)
      const stem = basename(source, extension)
      let name = basename(source)
      for (let copy = 2; existsSync(join(workspace, name)); copy++) name = `${stem} (${copy})${extension}`
      copyFileSync(source, join(workspace, name))
      rmSync(dirname(source), { recursive: true, force: true })
      added.push(name)
    }
    return added
  })

  ipcMain.handle('mobile:recentLog', async () => {
    const path = logFilePath()
    if (!path) return ''
    await flushLog()
    const lines = (await readFile(path, 'utf-8').catch(() => '')).split('\n').filter(Boolean)
    return [
      `${APP_NAME} Mobile ${mobilePackage.version} (desktop ${APP_VERSION}, Node ${process.versions.node})`,
      ...lines.slice(-RECENT_LOG_LINES).map((line) => cleanText(line))
    ].join('\n')
  })
}

// ─── The page ───────────────────────────────────────────────────────────────

let startError: string | null = null
const starting = registerHandlers().catch((err: unknown) => {
  startError = err instanceof Error ? err.message : String(err)
  console.error('Could not start:', err)
  log.error('app', 'Could not start', describeError(err))
  flushLogSync()
})

let cutOffReported = false

// What the page sends while the backend is still starting waits its turn, in order.
onMessage((message) => void starting.then(() => handlePageMessage(message)))

function handlePageMessage(message: Wire): void {
  if (message.t === 'hello') {
    post({ t: 'state', ready: startError === null, ...(startError ? { error: startError } : {}) })
  } else if (message.t === 'sub' && message.ch === 'turn:event' && !cutOffReported) {
    cutOffReported = true
    for (const conversationId of journal.cutOff) {
      post({
        t: 'evt',
        ch: 'turn:event',
        v: {
          type: 'notice',
          conversationId,
          level: 'warning',
          message: 'The app was closed before a reply finished. What it had written is saved.'
        } satisfies TurnEvent
      })
    }
  } else if (message.t === 'req') {
    // A sign-in waits on the browser, so it counts as work that must not be put to sleep.
    const signingIn = message.ch === 'mcp:signIn'
    if (signingIn) {
      signIns++
      updateStatus()
    }
    invokeIpc(message.ch, message.args)
      .then(
        (v) => post({ t: 'res', id: message.id, ok: true, v }),
        (err: unknown) => post({ t: 'res', id: message.id, ok: false, e: err instanceof Error ? err.message : String(err) })
      )
      .finally(() => {
        if (!signingIn) return
        signIns--
        updateStatus()
      })
  }
}

// A page that loaded before the backend was up has said hello already.
await starting
post({ t: 'state', ready: startError === null, ...(startError ? { error: startError } : {}) })
