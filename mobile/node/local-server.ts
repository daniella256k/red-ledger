import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { writeFileSync } from 'node:fs'
import { blobResponse } from '@red-ledger/electron/services/blobResponse'

/**
 * A server on this phone's loopback address, for the app's own Android side:
 * stored images for the page's <img> and <video>, and what the background
 * service shows. Every request needs the token, which is new at each start
 * and kept in the app's private folder, since other apps can reach the port.
 */

export interface HostStatus {
  /** Goes up with every change, so the service can wait for the next one. */
  seq: number
  /** Replies, compactions and sign-ins under way. */
  busy: number
  /** Questions waiting for the user. */
  questions: number
  /** Replies finished since the app started. */
  finished: number
}

const STATUS_WAIT_MS = 25_000

export function startLocalServer(options: {
  infoPath: string
  getBlob: (id: string) => { data: Buffer; mimeType: string } | null
}): { setStatus: (next: Omit<HostStatus, 'seq'>) => void; close: () => void } {
  const token = randomBytes(32).toString('hex')
  let status: HostStatus = { seq: 1, busy: 0, questions: 0, finished: 0 }
  const waiting = new Set<() => void>()

  const allowed = (request: IncomingMessage) => {
    const given = Buffer.from(String(request.headers['x-rl-token'] ?? ''))
    const expected = Buffer.from(token)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  const sendStatus = (response: ServerResponse) => {
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    response.end(JSON.stringify(status))
  }

  const server = createServer((request, response) => {
    void (async () => {
      if (!allowed(request)) {
        response.writeHead(403).end()
        return
      }
      const url = new URL(request.url ?? '/', 'http://localhost')
      const blob = /^\/blob\/([0-9a-f]{64})$/.exec(url.pathname)
      if (blob) {
        const found = options.getBlob(blob[1])
        if (!found) {
          response.writeHead(404).end()
          return
        }
        const answer = blobResponse(found, request.headers.range ?? null)
        response.writeHead(answer.status, Object.fromEntries(answer.headers))
        response.end(Buffer.from(await answer.arrayBuffer()))
        return
      }
      if (url.pathname === '/status') {
        if (Number(url.searchParams.get('since')) !== status.seq) {
          sendStatus(response)
          return
        }
        const finish = () => {
          clearTimeout(timer)
          waiting.delete(finish)
          sendStatus(response)
        }
        const timer = setTimeout(finish, STATUS_WAIT_MS)
        waiting.add(finish)
        request.on('close', () => {
          clearTimeout(timer)
          waiting.delete(finish)
        })
        return
      }
      response.writeHead(404).end()
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500)
      response.end()
    })
  })

  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo
    writeFileSync(options.infoPath, JSON.stringify({ port, token }), { mode: 0o600 })
  })

  return {
    setStatus(next) {
      if (next.busy === status.busy && next.questions === status.questions && next.finished === status.finished) return
      status = { seq: status.seq + 1, ...next }
      for (const finish of [...waiting]) finish()
    },
    close: () => server.close()
  }
}
