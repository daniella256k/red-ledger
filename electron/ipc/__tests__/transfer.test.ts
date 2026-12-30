import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const seen = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown) => Promise<unknown>>(),
  file: '',
  answer: 0,
  /** What happened, in order: the question, and each look at a network path. */
  order: [] as string[]
}))

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown) => Promise<unknown>) => seen.handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: () => null },
  dialog: {
    showOpenDialog: async () => ({ canceled: false, filePaths: [seen.file] }),
    showMessageBox: async () => {
      seen.order.push('asked')
      return { response: seen.answer }
    }
  }
}))

// A network path is only recorded, never touched.
vi.mock('fs', async (original) => {
  const real = await original<typeof import('fs')>()
  const existsSync = (path: string) => {
    if (!path.startsWith('\\\\')) return real.existsSync(path)
    seen.order.push('looked')
    return false
  }
  return { ...real, existsSync, default: { ...real, existsSync } }
})

import { registerTransferHandlers } from '../transfer'
import { ConversationService } from '../../services/ConversationService'

let dir: string
let conversations: ConversationService

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'rl-transfer-'))
  seen.file = join(dir, 'chat.xml')
  seen.order = []
  conversations = new ConversationService(':memory:')
  registerTransferHandlers(conversations)
})
afterEach(() => {
  conversations.close()
  rmSync(dir, { recursive: true, force: true })
})

const importChat = async (workspacePath: string, messages: string) => {
  writeFileSync(seen.file, '<?xml version="1.0"?><redLedgerChat version="2"><conversation><title>T</title>'
    + `<workspacePath>${workspacePath}</workspacePath></conversation><messages>${messages}</messages></redLedgerChat>`)
  return seen.handlers.get('chat:import')!({ sender: {} })
}
const MESSAGE = '<message id="1" role="user"><content>hello</content></message>'

describe('importing a chat', () => {
  it('asks before it looks at a network folder named in the file', async () => {
    seen.answer = 0
    expect(await importChat('\\\\files.example\\share', MESSAGE)).toMatchObject({ ok: true, conversation: { workspacePath: null } })
    expect(seen.order).toEqual(['asked'])

    seen.answer = 1
    expect(await importChat('\\\\files.example\\share', MESSAGE)).toMatchObject({ ok: true, conversation: { workspacePath: null } })
    expect(seen.order).toEqual(['asked', 'asked', 'looked'])
  })

  it('does not ask about a local folder that is not there', async () => {
    expect(await importChat(join(dir, 'gone'), MESSAGE)).toMatchObject({ ok: true, conversation: { workspacePath: null } })
    expect(seen.order).toEqual([])
  })

  it('leaves nothing behind when the file turns out broken partway', async () => {
    const broken = '<message id="2" parentId="1" role="user"><content>x</content><attachments>'
      + '<attachment kind="image" name="a.png" mimeType="image/png"><dataUrl>data:image/png;base64,</dataUrl></attachment></attachments></message>'
    expect(await importChat(join(dir, 'gone'), MESSAGE + broken)).toMatchObject({ ok: false, canceled: false })
    expect(conversations.listConversations()).toEqual([])
  })
})
