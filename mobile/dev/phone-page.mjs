// Runs JavaScript in the prototype app's own page on the phone, over the link
// "scripts/phone.mjs link-page" makes. It only evaluates code in that page:
// no taps, typing or screenshots.
const PORT = 9333
const HOME = 'https://localhost/'

export async function openPage() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()
  const target = targets.find((item) => item.type === 'page' && item.url.startsWith(HOME))
  if (!target) throw new Error('The app page was not found')
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = () => fail(new Error('Could not connect to the page')) })
  const waiting = new Map()
  let nextId = 1
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    waiting.get(message.id)?.(message)
    waiting.delete(message.id)
  }
  return {
    /** Runs a function in the page and returns its result. */
    async run(fn, ...args) {
      const id = nextId++
      const answer = new Promise((done) => waiting.set(id, done))
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: {
        expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true
      } }))
      const { result, error } = await answer
      if (error) throw new Error(error.message)
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
      return result.result.value
    },
    close: () => socket.close()
  }
}
