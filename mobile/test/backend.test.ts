// Runs the built backend (dist/www/nodejs) on this PC's Node, as the phone does.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { IPC_CHANNELS } from './channels'
import type { AttachmentParseResult, Conversation, Message, Settings, TurnEvent } from '@red-ledger/src/types'
import { startBackend } from '../dev/backend.mjs'
import { startFakeAi } from '../dev/fake-ai.mjs'
import { minimalPdf } from '../dev/minimal-pdf.mjs'
import { createClient, until } from './client'

const folder = mkdtempSync(join(tmpdir(), 'rl-mobile-'))
const masterKey = randomBytes(32)
let backend: ReturnType<typeof startBackend>
let client: ReturnType<typeof createClient>
let ai: Awaited<ReturnType<typeof startFakeAi>>

async function start() {
  let next: ReturnType<typeof createClient> | null = null
  backend = startBackend({ dataDir: folder, masterKey, onText: (text: string) => next?.onText(text) })
  client = next = createClient(backend.sendText)
  await until(() => client.state, 'the backend to start')
  expect(client.state).toMatchObject({ ready: true })
}

const turnEvents = () => client.events.filter((event) => event.ch === 'turn:event').map((event) => event.v as TurnEvent)

async function reply(conversationId: string, content: string, attachments?: unknown[]): Promise<Message> {
  const before = turnEvents().filter((event) => event.type === 'finished').length
  await client.invoke('turn:start', { kind: 'send', conversationId, content, ...(attachments ? { attachments } : {}) })
  await until(() => turnEvents().filter((event) => event.type === 'finished').length > before, `the reply to "${content.slice(0, 40)}"`)
  const messages = await client.invoke<Message[]>('db:listMessages', conversationId)
  return messages.at(-1)!
}

async function newChat(): Promise<Conversation> {
  return client.invoke<Conversation>('db:createConversation', { model: 'pretend-model', provider: 'custom' })
}

beforeAll(async () => {
  ai = await startFakeAi()
  await start()
  const settings = await client.invoke<Settings>('settings:load')
  settings.activeProvider = 'custom'
  settings.providers.custom = { ...settings.providers.custom, apiKey: 'test-key-12345', baseUrl: `http://127.0.0.1:${ai.port}/v1`, selectedModel: 'pretend-model' }
  settings.defaultModel = 'pretend-model'
  await client.invoke('settings:save', settings)
})

afterAll(async () => {
  await backend.stop()
  ai.close()
  rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
})

describe('backend without Electron', () => {
  it('answers every channel in the desktop contract', async () => {
    for (const channel of IPC_CHANNELS) {
      // A wrong call is fine here; an unregistered channel is not.
      const error = await Promise.race([
        client.invoke(channel === 'fs:selectWorkspace' || channel.startsWith('dialog:') ? 'db:listConversations' : channel).then(() => '', (err: Error) => err.message),
        new Promise<string>((done) => setTimeout(() => done('still waiting'), 3000))
      ])
      expect(error, channel).not.toContain('No handler registered')
    }
  })

  it('keeps API keys encrypted', async () => {
    expect(await client.invoke('settings:keyStorage')).toBe('encrypted')
    for (const file of ['settings.json', 'api-keys.json']) {
      expect(readFileSync(join(folder, 'profile', file), 'utf-8')).not.toContain('test-key-12345')
    }
  })

  it('answers a page that asks before the backend has finished starting', async () => {
    const early = mkdtempSync(join(tmpdir(), 'rl-mobile-early-'))
    let page: ReturnType<typeof createClient> | null = null
    const starting = startBackend({ dataDir: early, masterKey, onText: (text: string) => page?.onText(text) })
    try {
      page = createClient(starting.sendText)
      page.send({ t: 'hello' })
      expect(await page.invoke('settings:keyStorage')).toBe('encrypted')
      expect(page.state).toMatchObject({ ready: true })
    } finally {
      await starting.stop()
      rmSync(early, { recursive: true, force: true, maxRetries: 5 })
    }
  })

  it('streams a reply and saves it with every character intact', async () => {
    const chat = await newChat()
    const message = await reply(chat.id, 'Hi 😀')
    expect(message.content).toContain('😀 é 漢字')
    const updates = turnEvents().filter((event) => event.type === 'update')
    expect(updates.length).toBeGreaterThan(1)
    const saved = await client.invoke<Message[]>('db:listMessages', chat.id)
    expect(saved[0].content).toBe('Hi 😀')
  })

  it('opens an app-owned workspace and lets tools write and search in it', async () => {
    client.answers.pickFolder = () => '../Notes: 2026'
    const path = await client.invoke<string>('fs:selectWorkspace')
    expect(path).toBe(join(folder, 'workspaces', 'Notes 2026'))
    const settings = await client.invoke<Settings>('settings:load')
    await client.invoke('settings:save', { ...settings, lastWorkspacePath: path })
    const chat = await client.invoke<Conversation>('db:createConversation', { model: 'pretend-model', provider: 'custom', workspacePath: path })
    await reply(chat.id, 'call write_file {"path":"plan.md","content":"buy red paint"}')
    expect(readFileSync(join(path, 'plan.md'), 'utf-8')).toBe('buy red paint')
    expect((await reply(chat.id, 'call grep_files {"pattern":"red p.int","is_regex":true}')).content).toContain('plan.md')
    expect((await reply(chat.id, 'call calculate {"expression":"12 * 12"}')).content).toContain('144')
    const undoable = await client.invoke<string[]>('fileHistory:replies', chat.id)
    expect(undoable).toHaveLength(1)
  })

  it('asks before a tool acts in Strict Mode, and takes no for an answer', async () => {
    const settings = await client.invoke<Settings>('settings:load')
    await client.invoke('settings:save', { ...settings, strictMode: true })
    const chat = await client.invoke<Conversation>('db:createConversation', { model: 'pretend-model', provider: 'custom', workspacePath: settings.lastWorkspacePath })
    client.answers.messageBox = (args) => args.cancelId
    await reply(chat.id, 'call write_file {"path":"no.md","content":"x"}')
    expect(existsSync(join(settings.lastWorkspacePath!, 'no.md'))).toBe(false)
    delete client.answers.messageBox

    // Stopping the reply takes the open question off the screen.
    const asked = client.asks.length
    await client.invoke('turn:start', { kind: 'send', conversationId: chat.id, content: 'call write_file {"path":"no2.md","content":"x"}' })
    const question = await until(() => client.asks.slice(asked).find((ask) => ask.op === 'messageBox'), 'the question')
    await client.invoke('turn:cancel', chat.id)
    await until(() => client.dropped.includes(question.id), 'the question to be dropped')
    expect(existsSync(join(settings.lastWorkspacePath!, 'no2.md'))).toBe(false)
    await client.invoke('settings:save', { ...settings, strictMode: false })
  })

  it('reads files copied in for the chat, then deletes the copies', async () => {
    for (let round = 0; round < 2; round++) {
      const picked = join(folder, 'cache', 'imports', `pdf-${round}`)
      mkdirSync(picked, { recursive: true })
      writeFileSync(join(picked, 'ledger.pdf'), minimalPdf('Quarterly ledger'))
      const result = await client.invoke<AttachmentParseResult>('attachment:parseFiles', [join(picked, 'ledger.pdf')])
      expect(result.failed).toEqual([])
      expect(result.attachments).toHaveLength(1)
      expect(JSON.stringify(result.attachments)).toContain('Quarterly ledger')
      expect(existsSync(picked)).toBe(false)
    }
  })

  it('attaches none of the app\'s own files', async () => {
    mkdirSync(join(folder, 'cache', 'imports', 'x'), { recursive: true })
    const own = join(folder, 'cache', 'private.txt')
    writeFileSync(own, 'private')
    for (const path of [own, join(folder, 'cache', 'imports', 'x', '..', '..', 'private.txt'), join(folder, 'cache', 'imports', 'x'), 7]) {
      expect(await client.invoke('attachment:parseFiles', [path])).toEqual({ attachments: [], failed: [] })
    }
    expect(readFileSync(own, 'utf-8')).toBe('private')
  })

  it('exports a chat through Android, and says so when the user backs out', async () => {
    const chat = await newChat()
    await reply(chat.id, 'Hello')
    let content = ''
    client.answers.saveFile = ({ path }) => { content = readFileSync(String(path), 'utf-8'); return true }
    const result = await client.invoke<{ ok: boolean; path: string }>('chat:export', chat.id, 'markdown')
    expect(result.ok).toBe(true)
    expect(result.path).toMatch(/\.md$/)
    expect(content).toContain('Hello from the pretend server')
    client.answers.saveFile = () => false
    expect(await client.invoke('chat:export', chat.id, 'xml')).toEqual({ ok: false, canceled: true })
  })

  it('hands Mermaid diagrams to a hidden page', async () => {
    const chat = await newChat()
    let destroyed = 0
    let sawMermaid = false
    Object.assign(client.answers, {
      'render.create': () => null,
      'render.load': () => null,
      'render.destroy': () => { destroyed++ },
      'render.exec': ({ path }: Record<string, unknown>) => {
        const code = readFileSync(String(path), 'utf-8')
        if (code.includes('globalThis["mermaid"]')) { sawMermaid = true; return 0 }
        expect(code).not.toContain('__name')
        return { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5"/></svg>', diagramType: 'flowchart-v2' }
      }
    })
    await reply(chat.id, 'call draw_mermaid {"mermaid":"graph TD; A-->B"}')
    expect(sawMermaid).toBe(true)
    await until(() => destroyed > 0, 'the hidden page to close')
  })

  it('serves images and status only with the token', async () => {
    const { port, token } = JSON.parse(readFileSync(join(folder, 'host.json'), 'utf-8')) as { port: number; token: string }
    const url = `http://127.0.0.1:${port}`
    expect((await fetch(`${url}/status`)).status).toBe(403)
    expect((await fetch(`${url}/blob/${'0'.repeat(64)}`, { headers: { 'x-rl-token': token } })).status).toBe(404)
    const status = await (await fetch(`${url}/status`, { headers: { 'x-rl-token': token } })).json() as { seq: number; busy: number; finished: number }
    expect(status.busy).toBe(0)
    const chat = await newChat()
    const change = fetch(`${url}/status?since=${status.seq}`, { headers: { 'x-rl-token': token } }).then((response) => response.json())
    const running = reply(chat.id, 'Hello')
    expect(await change).toMatchObject({ busy: 1 })
    await running
  })

  it('starts with context files the editor sees as unchanged', async () => {
    const system = await client.invoke<string>('context:load', 'system')
    expect(system.length).toBeGreaterThan(20)
    expect(system).not.toContain('\r')
  })

  it('stores an attached image, serves it in ranges, and saves a drawing', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
    const chat = await newChat()
    await reply(chat.id, 'Hello', [{ kind: 'image', name: 'dot.png', mimeType: 'image/png', dataUrl: `data:image/png;base64,${png.toString('base64')}` }])
    const id = /"blobId":"([0-9a-f]{64})"/.exec(JSON.stringify(await client.invoke('db:listMessages', chat.id)))?.[1]
    const { port, token } = JSON.parse(readFileSync(join(folder, 'host.json'), 'utf-8')) as { port: number; token: string }
    const get = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}/blob/${id}`, { headers: { 'x-rl-token': token, ...headers } })
    const whole = await get({})
    expect(whole.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(png)
    const part = await get({ range: 'bytes=0-7' })
    expect(part.status).toBe(206)
    expect(Buffer.from(await part.arrayBuffer())).toEqual(png.subarray(0, 8))

    let saved: Buffer | null = null
    client.answers.saveFile = ({ path }) => { saved = readFileSync(String(path)); return true }
    expect(await client.invoke('drawing:save', 'Dot', 'png', new Uint8Array(png))).toMatchObject({ ok: true })
    expect(saved).toEqual(png)
  })

  it('says a local MCP server cannot run here', async () => {
    const settings = await client.invoke<Settings>('settings:load')
    await client.invoke('settings:save', { ...settings, mcpServers: [{ id: 'local', name: 'Local', transport: 'stdio', command: 'node', enabled: true }] })
    await until(() => client.events.some((event) => event.ch === 'mcp:status' && JSON.stringify(event.v).includes('cannot run on Android')), 'the MCP error')
    await client.invoke('settings:save', { ...settings, mcpServers: [] })
  })

  it('keeps chats when Android ends the app mid-reply, and says which reply was cut off', async () => {
    const chat = await newChat()
    await client.invoke('turn:start', { kind: 'send', conversationId: chat.id, content: 'slow 30' })
    await until(() => turnEvents().some((event) => event.type === 'update' && event.conversationId === chat.id && event.content.includes('word20 ')), 'some of the reply')
    await backend.stop()
    await start()
    client.send({ t: 'hello' })
    client.send({ t: 'sub', ch: 'turn:event' })
    await until(() => turnEvents().some((event) => event.type === 'notice' && event.conversationId === chat.id), 'the notice')
    const messages = await client.invoke<Message[]>('db:listMessages', chat.id)
    expect(messages[0].content).toBe('slow 30')
    expect(messages.at(-1)!.content).toContain('word1 ')
    expect(await client.invoke('settings:keyStorage')).toBe('encrypted')
    const settings = await client.invoke<Settings>('settings:load')
    expect(settings.providers.custom.apiKey).toBe('test-key-12345')
  })
})
