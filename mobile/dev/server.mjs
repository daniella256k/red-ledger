// npm run dev: the built app in a browser on this PC, with the real backend
// and the pretend AI server. Data goes in .dev-data, never in Red Ledger's own profile.
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { basename, extname, join, resolve, sep } from 'node:path'
import { ROOT, WWW } from '../scripts/config.mjs'
import { startBackend } from './backend.mjs'
import { startFakeAi } from './fake-ai.mjs'

const PORT = Number(process.env.PORT ?? 5199)
const DATA = resolve(ROOT, '.dev-data')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }

mkdirSync(DATA, { recursive: true })
const keyFile = join(DATA, 'dev-key')
if (!existsSync(keyFile)) writeFileSync(keyFile, Buffer.from(crypto.getRandomValues(new Uint8Array(32))))

const pages = new Set()
const backend = startBackend({
  dataDir: DATA,
  masterKey: readFileSync(keyFile),
  onText: (text) => { for (const page of pages) page.write(`data: ${JSON.stringify(text)}\n\n`) }
})
const ai = await startFakeAi(8099)

/** Only files the backend itself made or was given. */
const inData = (path) => resolve(path).startsWith(DATA + sep) ? resolve(path) : null

const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost')
  // Requests from other sites open in the same browser are refused.
  if (request.headers.origin && new URL(request.headers.origin).host !== request.headers.host) return response.writeHead(403).end()
  if (url.pathname === '/__dev/events') {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    response.write(':\n\n')
    pages.add(response)
    request.on('close', () => pages.delete(response))
  } else if (url.pathname === '/__dev/send') {
    let body = ''
    for await (const chunk of request) body += chunk
    backend.sendText(body)
    response.end()
  } else if (url.pathname === '/__dev/upload') {
    const folder = join(DATA, 'cache', 'imports', randomUUID())
    mkdirSync(folder, { recursive: true })
    const path = join(folder, basename(url.searchParams.get('name') ?? 'file'))
    await pipeline(request, createWriteStream(path))
    response.end(path)
  } else if (url.pathname === '/__dev/file') {
    const path = inData(url.searchParams.get('path') ?? '')
    if (!path || !existsSync(path)) return response.writeHead(404).end()
    response.setHeader('Content-Type', 'text/plain; charset=utf-8')
    createReadStream(path).pipe(response)
  } else if (url.pathname === '/_rlblob_') {
    const { port, token } = JSON.parse(readFileSync(join(DATA, 'host.json'), 'utf-8'))
    const id = (url.searchParams.get('u') ?? '').replace('x://', '')
    const answer = await fetch(`http://127.0.0.1:${port}/blob/${id}`, {
      headers: { 'x-rl-token': token, ...(request.headers.range ? { range: request.headers.range } : {}) }
    })
    response.writeHead(answer.status, Object.fromEntries(answer.headers))
    response.end(Buffer.from(await answer.arrayBuffer()))
  } else {
    const path = resolve(WWW, '.' + (url.pathname === '/' ? '/index.html' : url.pathname))
    if (!path.startsWith(WWW + sep) || !existsSync(path) || path.includes(`${sep}nodejs${sep}`)) return response.writeHead(404).end()
    response.setHeader('Content-Type', TYPES[extname(path)] ?? 'application/octet-stream')
    response.setHeader('Cache-Control', 'no-store')
    if (path.endsWith('index.html')) {
      // Hidden pages are iframes here, and their scripts need this; on the phone they are separate WebViews.
      response.end(readFileSync(path, 'utf-8').replace("script-src 'self'", "script-src 'self' blob: 'unsafe-eval'"))
    } else {
      createReadStream(path).pipe(response)
    }
  }
})
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Red Ledger mobile on http://localhost:${PORT}`)
  console.log(`Pretend AI server on http://127.0.0.1:${ai.port}/v1 (pick the Custom provider)`)
})
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { void backend.stop().then(() => process.exit()) })
