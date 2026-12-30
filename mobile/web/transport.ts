import { Capacitor } from '@capacitor/core'
import { Nodejs } from '@capawesome/capacitor-nodejs'
import { decodeWire, encodeWire, type Wire } from '../node/bridge'

/** Carries messages between this page and the backend. */

type Handler = (message: Wire) => void
const handlers: Handler[] = []
let sendText: (text: string) => Promise<unknown> = () => Promise.reject(new Error('Not connected'))
let markConnected: () => void
const connected = new Promise<void>((done) => { markConnected = done })

export function onWire(handler: Handler): void {
  handlers.push(handler)
}

export async function send(message: Wire): Promise<void> {
  await connected
  await sendText(encodeWire(message))
}

function receive(text: unknown): void {
  if (typeof text !== 'string') return
  const message = decodeWire(text)
  for (const handler of handlers) handler(message)
}

async function connectPhone(): Promise<void> {
  // Sent one after another: Capacitor runs plugin calls in order, so they arrive in order.
  sendText = (text) => Nodejs.send({ eventName: 'rl', args: [text] })
  await Nodejs.addListener('message', ({ eventName, args }) => {
    if (eventName === 'rl') receive(args[0])
  })
  const ready = new Promise<void>((done) => void Nodejs.addListener('ready', () => done()))
  if (!(await Nodejs.isReady()).ready) await ready
}

/** On a PC (npm run dev) the backend runs in the dev server; see dev/server.mjs. */
async function connectPc(): Promise<void> {
  let queue: Promise<unknown> = Promise.resolve()
  sendText = (text) => (queue = queue.then(() => fetch('/__dev/send', { method: 'POST', body: text })))
  const source = new EventSource('/__dev/events')
  source.onmessage = (event) => receive(JSON.parse(event.data))
  await new Promise((done) => { source.onopen = done })
}

export async function connect(): Promise<void> {
  await (Capacitor.isNativePlatform() ? connectPhone() : connectPc())
  markConnected()
  await send({ t: 'hello' })
}
