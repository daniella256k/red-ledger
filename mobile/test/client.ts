import { decodeWire, encodeWire, type Wire } from '../node/bridge'

type Ask = Extract<Wire, { t: 'ask' }>

/** The page's side of the bridge, for tests: calls handlers, records events, answers questions. */
export function createClient(sendText: (text: string) => void) {
  const calls = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>()
  const events: { ch: string; v: unknown }[] = []
  const asks: Ask[] = []
  const dropped: number[] = []
  const answers: Record<string, (args: Record<string, unknown>) => unknown> = {}
  let state: Extract<Wire, { t: 'state' }> | null = null
  let nextId = 1
  const send = (message: Wire) => sendText(encodeWire(message))

  return {
    events, asks, answers, dropped,
    get state() { return state },
    send,
    onText(text: string) {
      const message = decodeWire(text)
      if (message.t === 'state') state = message
      else if (message.t === 'evt') events.push(message)
      else if (message.t === 'drop') dropped.push(message.id)
      else if (message.t === 'res') {
        const call = calls.get(message.id)
        calls.delete(message.id)
        if (message.ok) call?.resolve(message.v)
        else call?.reject(new Error(message.e))
      } else if (message.t === 'ask') {
        asks.push(message)
        const answer = answers[message.op]
        if (!answer) return
        Promise.resolve().then(() => answer(message.args)).then(
          (v) => send({ t: 'ans', id: message.id, ok: true, v }),
          (err: Error) => send({ t: 'ans', id: message.id, ok: false, e: err.message })
        )
      }
    },
    invoke<T = unknown>(ch: string, ...args: unknown[]): Promise<T> {
      const id = nextId++
      return new Promise<T>((resolve, reject) => {
        calls.set(id, { resolve: resolve as (value: unknown) => void, reject })
        send({ t: 'req', id, ch, args })
      })
    }
  }
}

export async function until<T>(check: () => T | undefined | null | false, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((done) => setTimeout(done, 20))
  }
}
