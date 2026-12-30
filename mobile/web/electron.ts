/**
 * Stands in for Electron's page side, so Red Ledger's own preload script
 * builds the same window.redLedger API here (see main.tsx).
 */
import { onWire, send } from './transport'

type Listener = (event: unknown, ...args: unknown[]) => void

const listeners = new Map<string, Set<Listener>>()
const calls = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>()
let nextId = 1

onWire((message) => {
  if (message.t === 'evt') {
    emitLocal(message.ch, message.v)
  } else if (message.t === 'res') {
    const call = calls.get(message.id)
    calls.delete(message.id)
    if (message.ok) call?.resolve(message.v)
    else call?.reject(new Error(message.e))
  }
})

/** Delivers an event to the page as if the backend had sent it (the menu, which is the page's own here). */
export function emitLocal(channel: string, value: unknown): void {
  for (const listener of [...(listeners.get(channel) ?? [])]) listener({}, value)
}

export const ipcRenderer = {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    const id = nextId++
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject })
      send({ t: 'req', id, ch: channel, args }).catch((err: Error) => {
        calls.delete(id)
        reject(err)
      })
    })
  },
  on(channel: string, listener: Listener) {
    const existing = listeners.get(channel)
    if (existing) existing.add(listener)
    else listeners.set(channel, new Set([listener]))
    void send({ t: 'sub', ch: channel }).catch(() => {})
  },
  removeListener(channel: string, listener: Listener) {
    listeners.get(channel)?.delete(listener)
  }
}

export const contextBridge = {
  exposeInMainWorld(name: string, api: unknown) {
    Object.assign(window, { [name]: api })
  }
}

/** Files on Android have no path; they come in through the file picker. */
export const webUtils = { getPathForFile: () => '' }
