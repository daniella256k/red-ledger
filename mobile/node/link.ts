import { createRequire } from 'node:module'
import { join } from 'node:path'
import { decodeWire, encodeWire, type Wire } from './bridge'

/** The one event name both sides use on the plugin's channel. */
const EVENT = 'rl'

interface NativeBridge {
  app: { datadir(): string; on(event: 'pause' | 'resume', listener: (lock?: { release(): void }) => void): void }
  channel: { on(event: string, listener: (text: string) => void): void; post(event: string, text: string): void }
}

const load = createRequire(import.meta.url)

function loadBridge(): NativeBridge {
  try {
    return load('bridge') as NativeBridge
  } catch {
    // NODE_PATH not honoured: the plugin unpacks its module beside the project.
    return load(join(import.meta.dirname, '..', 'builtin_modules', 'bridge')) as NativeBridge
  }
}

const native = loadBridge()

/** The app's private folder. */
export const dataDir = native.app.datadir()

export function post(message: Wire): void {
  native.channel.post(EVENT, encodeWire(message))
}

type Handler = (message: Wire) => void
const handlers: Handler[] = []

export function onMessage(handler: Handler): void {
  handlers.push(handler)
}

native.channel.on(EVENT, (text) => {
  let message: Wire
  try {
    message = decodeWire(text)
  } catch (err) {
    console.error('Unreadable message from the page:', err instanceof Error ? err.message : err)
    return
  }
  for (const handler of handlers) handler(message)
})

// The plugin waits for this before it lets Android pause the app.
native.app.on('pause', (lock) => lock?.release())

// ─── Questions for the page ─────────────────────────────────────────────────

interface Question {
  message: Extract<Wire, { t: 'ask' }>
  /** The user has to answer it (a dialog), as opposed to work the page does by itself. */
  needsUser: boolean
  resolve: (value: unknown) => void
  reject: (err: Error) => void
}

const questions = new Map<number, Question>()
let nextId = 1
let onQuestionsChanged: () => void = () => {}

export function watchQuestions(listener: () => void): void {
  onQuestionsChanged = listener
}

export function openQuestionCount(): number {
  return [...questions.values()].filter((question) => question.needsUser).length
}

function settle(id: number): Question | undefined {
  const question = questions.get(id)
  questions.delete(id)
  if (question?.needsUser) onQuestionsChanged()
  return question
}

/**
 * Asks the page to do something and waits for its answer. An aborted question
 * is taken off the screen and rejects. Open questions are asked again when
 * the page reloads, so none is lost while Android has the page closed.
 */
export function ask<T>(
  op: string,
  args: Record<string, unknown>,
  options: { signal?: AbortSignal; needsUser?: boolean } = {}
): Promise<T> {
  const { signal, needsUser = false } = options
  if (signal?.aborted) return Promise.reject(new Error('Cancelled'))
  const id = nextId++
  const message = { t: 'ask' as const, id, op, args }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      if (!settle(id)) return
      post({ t: 'drop', id })
      reject(new Error('Cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const done = <A>(finish: (value: A) => void) => (value: A) => {
      signal?.removeEventListener('abort', onAbort)
      finish(value)
    }
    questions.set(id, { message, needsUser, resolve: done(resolve as (value: unknown) => void), reject: done(reject) })
    if (needsUser) onQuestionsChanged()
    post(message)
  })
}

onMessage((message) => {
  if (message.t === 'ans') {
    const question = settle(message.id)
    if (message.ok) question?.resolve(message.v)
    else question?.reject(new Error(message.e ?? 'The page could not do this'))
  } else if (message.t === 'hello') {
    for (const question of questions.values()) post(question.message)
  }
})
