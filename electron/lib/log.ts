import { appendFileSync, statSync } from 'fs'
import { appendFile, mkdir, rename } from 'fs/promises'
import { homedir } from 'os'
import { dirname } from 'path'

/**
 * The app's log: app.log next to settings.json and the chat database, plus
 * app.log.1 (the one before), 5 MB each. One plain text line per failure,
 * warning or notable event, so a failure can be traced after its pop-up is
 * gone. Help > Open Log Folder and Help > Copy Recent Log reach it.
 *
 *   2026-12-10T12:00:00.000Z WARN  [title] No title: ... | provider=openrouter model=x
 *
 * followed by indented lines for anything multi-line (stack traces).
 *
 * Privacy: entries carry metadata (provider, model, status, sizes, codes),
 * not content. Every string is cleaned before it is written:
 * - control characters and ANSI escapes are removed, so nothing can fake a line;
 * - every known secret (see addLogSecretSource) is replaced with [redacted],
 *   then anything shaped like a key or token, as a backstop;
 * - every URL is cut to its host ("api.tavily.com"): paths and query strings
 *   can carry keys (SerpAPI's ?api_key=), OAuth codes and what was searched;
 * - the home folder becomes ~ (stack traces and paths would name the user).
 * Detail values must be primitives; anything else is logged as "[object]".
 *
 * One writer: the main process (initLog). Worker threads and the documents
 * process call setLogForwarder and send their entries over their message
 * channel. Writes are buffered and asynchronous; flushLog on quit, and
 * flushLogSync only where the process may be about to die.
 *
 * No Electron imports, so the main process, workers and tests can all load it.
 */

export type LogLevel = 'error' | 'warn' | 'info'
export type LogValue = string | number | boolean | null | undefined
export type LogDetails = Record<string, unknown>

/** An entry on its way from a worker or the documents process to the main process. */
export interface ForwardedLogEntry {
  level: LogLevel
  scope: string
  message: string
  details?: Record<string, LogValue>
}

/** app.log is renamed to app.log.1 (replacing it) once it passes this. */
export const LOG_MAX_BYTES = 5 * 1024 * 1024
/** One message or detail value; longer ones are cut. */
const MAX_FIELD_CHARS = 4_000
const MAX_PENDING = 500
const FLUSH_DELAY_MS = 250
const FLUSH_AT_BYTES = 64 * 1024
/** Shorter secrets are too likely to match ordinary text. */
const MIN_SECRET_LENGTH = 8
/** How long a collected secret list is reused before the sources are read again. */
const SECRET_CACHE_MS = 2_000

let filePath: string | null = null
let fileSize = 0
let buffer: string[] = []
let bufferedBytes = 0
let flushTimer: ReturnType<typeof setTimeout> | null = null
let writing: Promise<void> = Promise.resolve()
let pending: string[] = []
let mirrorToConsole = false
let writeFailed = false
let forwarder: ((entry: ForwardedLogEntry) => void) | null = null

const secretSources = new Map<string, () => Iterable<string | undefined | null>>()
let secretCache: { at: number; values: string[] } | null = null
let homePattern: RegExp | null = homeFolderPattern(safeHomedir() ?? '')

// ─── Setup ──────────────────────────────────────────────────────────────────

/** Writes entries to `path` from now on (main process only), including any logged before. */
export function initLog(path: string, options: { console?: boolean } = {}): void {
  filePath = path
  mirrorToConsole = options.console ?? false
  writeFailed = false
  try {
    fileSize = statSync(path).size
  } catch {
    fileSize = 0
  }
  writing = mkdir(dirname(path), { recursive: true }).then(() => undefined, () => undefined)
  const queued = pending
  pending = []
  for (const line of queued) enqueue(line)
}

/** The log file's path, or null before initLog. */
export function logFilePath(): string | null {
  return filePath
}

/**
 * Sends entries to `send` instead of a file: for worker threads and the
 * documents process, whose entries the main process writes.
 */
export function setLogForwarder(send: ((entry: ForwardedLogEntry) => void) | null): void {
  forwarder = send
}

/**
 * Adds (or replaces, by name) a source of secret values to keep out of the
 * log: saved API keys, MCP environment and header values, OAuth tokens.
 */
export function addLogSecretSource(name: string, source: () => Iterable<string | undefined | null>): void {
  secretSources.set(name, source)
  secretCache = null
}

/**
 * Writes an entry a worker thread or the documents process sent (see
 * setLogForwarder), checked first: it came over a channel, not from this code.
 */
export function receiveForwardedLog(entry: unknown, from: string): void {
  if (!entry || typeof entry !== 'object') return
  const { level, scope, message, details } = entry as Partial<ForwardedLogEntry>
  if (typeof message !== 'string') return
  const safeLevel: LogLevel = level === 'error' || level === 'info' ? level : 'warn'
  const safeDetails: LogDetails = { from }
  if (details && typeof details === 'object') {
    for (const [key, value] of Object.entries(details)) {
      if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) safeDetails[key] = value
    }
  }
  logEntry(safeLevel, typeof scope === 'string' ? scope : from, message, safeDetails)
}

/**
 * The folder shown as ~ in the log (the user's home folder by default), so
 * stack traces and paths in a copied log don't carry the Windows user name.
 * For tests; null turns it off.
 */
export function setLogHomeFolder(folder: string | null): void {
  homePattern = folder ? homeFolderPattern(folder) : null
}

function safeHomedir(): string | null {
  try {
    return homedir() || null
  } catch {
    return null
  }
}

/**
 * The home folder as it appears in paths and file URLs: either slash, any
 * letter case (Windows paths ignore it), and only as a whole folder name, so
 * C:\Users\al does not match inside C:\Users\alice.
 */
function homeFolderPattern(folder: string): RegExp | null {
  const trimmed = folder.replace(/[\\/]+$/, '')
  // A home at the root (or one segment deep) would turn too much into ~.
  if (trimmed.split(/[\\/]/).filter(Boolean).length < 2) return null
  const parts = trimmed.split(/[\\/]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`${parts.join('[\\\\/]+')}(?![\\w.-])`, 'gi')
}

/** Stops writing and forgets everything; for tests. */
export function resetLogForTests(): void {
  if (flushTimer) clearTimeout(flushTimer)
  filePath = null
  fileSize = 0
  buffer = []
  bufferedBytes = 0
  flushTimer = null
  writing = Promise.resolve()
  pending = []
  mirrorToConsole = false
  writeFailed = false
  forwarder = null
  secretSources.clear()
  secretCache = null
  homePattern = homeFolderPattern(safeHomedir() ?? '')
}

// ─── Logging ────────────────────────────────────────────────────────────────

export const log = {
  error: (scope: string, message: string, details?: LogDetails) => logEntry('error', scope, message, details),
  warn: (scope: string, message: string, details?: LogDetails) => logEntry('warn', scope, message, details),
  info: (scope: string, message: string, details?: LogDetails) => logEntry('info', scope, message, details)
}

export function logEntry(level: LogLevel, scope: string, message: string, details?: LogDetails): void {
  if (forwarder) {
    try {
      forwarder({ level, scope: cleanText(scope), message: cleanText(String(message)), details: primitiveDetails(details) })
    } catch {
      // The channel is closing; nothing to do.
    }
    return
  }

  let line: string
  try {
    line = formatEntry(new Date(), level, scope, message, details)
  } catch {
    line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${cleanText(scope)}] (entry could not be formatted)\n`
  }

  if (mirrorToConsole) {
    const text = line.trimEnd()
    if (level === 'error') console.error(text)
    else if (level === 'warn') console.warn(text)
    else console.log(text)
  }

  if (!filePath) {
    pending.push(line)
    if (pending.length > MAX_PENDING) pending.splice(0, pending.length - MAX_PENDING)
    return
  }
  enqueue(line)
}

/**
 * What a log entry may say about an error: message, name, code, HTTP status
 * and stack, for it and each error in its cause chain. Never the error object
 * itself: an axios error holds the request's headers (the API key) and URL.
 */
export function describeError(err: unknown): Record<string, LogValue> {
  if (!(err instanceof Error)) {
    return { error: typeof err === 'string' ? err : err === undefined ? 'undefined' : '[non-error value]' }
  }
  const details: Record<string, LogValue> = { error: err.message }
  if (err.name && err.name !== 'Error') details.errorName = err.name
  const code = errorCode(err)
  if (code !== undefined) details.code = code
  const status = errorStatus(err)
  if (status !== undefined) details.status = status

  const causes: string[] = []
  const seen = new Set<unknown>([err])
  let cause: unknown = err.cause
  while (cause !== undefined && cause !== null && !seen.has(cause) && causes.length < 5) {
    seen.add(cause)
    if (cause instanceof Error) {
      const parts = [cause.name && cause.name !== 'Error' ? `${cause.name}: ${cause.message}` : cause.message]
      const causeCode = errorCode(cause)
      const causeStatus = errorStatus(cause)
      if (causeCode !== undefined) parts.push(`code ${causeCode}`)
      if (causeStatus !== undefined) parts.push(`status ${causeStatus}`)
      causes.push(parts.join(', '))
      cause = cause.cause
    } else {
      causes.push(typeof cause === 'string' ? cause : '[non-error value]')
      break
    }
  }
  if (causes.length > 0) details.cause = causes.join(' <- ')
  if (err.stack) details.stack = err.stack
  return details
}

function errorCode(err: Error): string | number | undefined {
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' || typeof code === 'number' ? code : undefined
}

function errorStatus(err: Error): number | undefined {
  const record = err as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } }
  const status = record.response?.status ?? record.status ?? record.statusCode
  return typeof status === 'number' ? status : undefined
}

// ─── Formatting and cleaning ────────────────────────────────────────────────

export function formatEntry(at: Date, level: LogLevel, scope: string, message: string, details?: LogDetails): string {
  const head = `${at.toISOString()} ${level.toUpperCase().padEnd(5)} [${cleanText(scope).replace(/\s+/g, ' ')}] `
  const messageLines = cleanText(String(message)).split('\n')
  const inline: string[] = []
  const block: string[] = messageLines.slice(1)

  for (const [rawKey, raw] of Object.entries(details ?? {})) {
    if (raw === undefined) continue
    const key = cleanText(rawKey).replace(/[\s=]+/g, '_')
    const value = cleanText(valueText(raw))
    if (value.includes('\n')) {
      block.push(`${key}:`, ...value.split('\n').map((part) => `  ${part}`))
    } else {
      inline.push(`${key}=${/[\s"=|]/.test(value) || value === '' ? JSON.stringify(value) : value}`)
    }
  }

  let text = head + messageLines[0] + (inline.length > 0 ? ` | ${inline.join(' ')}` : '') + '\n'
  for (const part of block) text += `    ${part}\n`
  return text
}

/** Detail values are primitives (or lists of them); objects could hold anything. */
function valueText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  if (value instanceof Error) return value.message
  if (Array.isArray(value) && value.every((item) => item === null || ['string', 'number', 'boolean'].includes(typeof item))) {
    return value.join(',')
  }
  return '[object]'
}

function primitiveDetails(details?: LogDetails): Record<string, LogValue> | undefined {
  if (!details) return undefined
  const out: Record<string, LogValue> = {}
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) continue
    out[key] = typeof value === 'number' || typeof value === 'boolean' || value === null ? value : cleanText(valueText(value))
  }
  return out
}

/** ANSI escape sequences (CSI, OSC and single-character escapes). */
// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g
/**
 * Control characters other than newline (tab becomes a space), C1 controls,
 * line and paragraph separators, and bidirectional overrides, which can make
 * a line read differently than it is.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/**
 * A string as it may be written: control characters and ANSI escapes removed,
 * secrets redacted, URLs cut to their host, length capped.
 */
export function cleanText(text: string): string {
  let out = text
    .replace(ANSI_PATTERN, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(CONTROL_PATTERN, '')
  out = redact(out)
  if (homePattern) out = out.replace(homePattern, '~')
  out = urlsToHosts(out)
  return out.length > MAX_FIELD_CHARS ? `${out.slice(0, MAX_FIELD_CHARS)} [+${out.length - MAX_FIELD_CHARS} chars]` : out
}

/**
 * Key and token shapes, as a backstop to the exact match: provider keys
 * (sk-..., including OpenRouter's sk-or-v1-...), Tavily, Google, GitHub and
 * Slack tokens, JWTs, auth schemes, and name=value / "name": "value" pairs
 * whose name says secret. None of them match a SHA-256 blob id or a chat id.
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\btvly-[A-Za-z0-9_-]{16,}/g, '[redacted]'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted]'],
  [/\b(Bearer|Basic|Token)\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [/\b((?:x-)?api[-_]?key|apikey|authorization|access[-_]?token|refresh[-_]?token|id[-_]?token|client[-_]?secret|password|secret|token)(["']?\s*[:=]\s*["']?)(?!\[redacted\])(?:(?:Bearer|Basic|Token)\s+)?(?!\[redacted\])[^\s"'&,;}]{6,}/gi, '$1$2[redacted]']
]

/** Known secrets first (longest first, so a key inside a longer value goes whole), then the patterns. */
export function redact(text: string): string {
  let out = text
  for (const secret of knownSecrets()) {
    if (out.includes(secret)) out = out.split(secret).join('[redacted]')
  }
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement)
  return out
}

function knownSecrets(): string[] {
  const now = Date.now()
  if (secretCache && now - secretCache.at < SECRET_CACHE_MS) return secretCache.values
  const values = new Set<string>()
  for (const source of secretSources.values()) {
    try {
      for (const value of source()) {
        if (typeof value !== 'string') continue
        const trimmed = value.trim()
        if (trimmed.length < MIN_SECRET_LENGTH) continue
        values.add(trimmed)
        // "Bearer abc..." also hides "abc..." on its own.
        for (const part of trimmed.split(/\s+/)) if (part.length >= MIN_SECRET_LENGTH) values.add(part)
      }
    } catch {
      // A source that can't be read now (a service closing) is skipped.
    }
  }
  secretCache = { at: now, values: [...values].sort((a, b) => b.length - a.length) }
  return secretCache.values
}

/**
 * scheme://user:pass@host:port/path?query#hash becomes host:port. file://
 * URLs (stack trace locations in development) are local paths and stay.
 */
const URL_PATTERN = /\b([a-z][a-z0-9+.-]{1,20}):\/\/([^\s"'<>`]*)/gi

export function urlsToHosts(text: string): string {
  return text.replace(URL_PATTERN, (match, scheme: string, rest: string) => {
    if (scheme.toLowerCase() === 'file') return match
    const authority = rest.split(/[/?#\\]/, 1)[0] ?? ''
    const host = authority.slice(authority.lastIndexOf('@') + 1).replace(/[).,;:\]]+$/, '')
    if (!host) return `${scheme.toLowerCase()}:`
    return host
  })
}

// ─── Writing ────────────────────────────────────────────────────────────────

function enqueue(line: string): void {
  buffer.push(line)
  bufferedBytes += Buffer.byteLength(line)
  if (bufferedBytes >= FLUSH_AT_BYTES) {
    void flushLog()
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null
      void flushLog()
    }, FLUSH_DELAY_MS)
    // Never what keeps a process alive.
    flushTimer.unref?.()
  }
}

/** Writes everything buffered; settles once it is on disk. */
export function flushLog(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  writing = writing.then(writeBuffered, writeBuffered)
  return writing
}

async function writeBuffered(): Promise<void> {
  const path = filePath
  if (!path || buffer.length === 0) return
  const text = buffer.join('')
  buffer = []
  bufferedBytes = 0
  try {
    if (fileSize >= LOG_MAX_BYTES) await rotate(path)
    await appendFile(path, text, 'utf-8')
    fileSize += Buffer.byteLength(text)
    if (fileSize >= LOG_MAX_BYTES) await rotate(path)
    writeFailed = false
  } catch (err) {
    reportWriteFailure(path, err)
  }
}

/** app.log becomes app.log.1 (replacing the older one); the next write starts a fresh app.log. */
async function rotate(path: string): Promise<void> {
  await rename(path, `${path}.1`)
  fileSize = 0
}

/**
 * Writes what is buffered at once, synchronously: only where the process may
 * not live to finish an asynchronous write (crash handlers, a failed start).
 */
export function flushLogSync(): void {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  const path = filePath
  if (!path || buffer.length === 0) return
  const text = buffer.join('')
  buffer = []
  bufferedBytes = 0
  try {
    appendFileSync(path, text, 'utf-8')
    fileSize += Buffer.byteLength(text)
  } catch (err) {
    reportWriteFailure(path, err)
  }
}

function reportWriteFailure(path: string, err: unknown): void {
  // Once per failure streak, on the console only.
  if (writeFailed) return
  writeFailed = true
  console.error(`[log] Could not write ${path}: ${err instanceof Error ? err.message : String(err)}`)
}
