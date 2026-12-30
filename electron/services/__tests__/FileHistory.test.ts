import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { ConversationService } from '../ConversationService'
import { MAX_HISTORY_FILE_BYTES } from '../FileHistoryService'
import { WorkspaceService } from '../WorkspaceService'
import { sanitizeSettings } from '../SettingsService'

let workspaceRoot: string
let conversations: ConversationService

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), 'rl-history-'))
  conversations = new ConversationService(':memory:')
})

afterEach(() => {
  conversations.close()
  rmSync(workspaceRoot, { recursive: true, force: true })
})

/** A chat with one reply, and a workspace whose changes are recorded under that reply. */
function replyWorkspace() {
  const chat = conversations.createConversation({ title: 'Chat' })
  conversations.createMessage({ conversationId: chat.id, role: 'user', content: 'change files' })
  const reply = conversations.createMessage({ conversationId: chat.id, role: 'assistant', content: '' })
  const base = new WorkspaceService(() => sanitizeSettings(undefined))
  base.setWorkspacePath(workspaceRoot)
  const workspace = base.snapshot(conversations.fileHistory.recorderFor(reply.id, workspaceRoot))
  return { chat, reply, workspace }
}

const read = (name: string) => readFileSync(join(workspaceRoot, name), 'utf-8')

describe('file history', () => {
  it('undoes edits, new files and moves from one reply', async () => {
    writeFileSync(join(workspaceRoot, 'notes.md'), 'v1')
    writeFileSync(join(workspaceRoot, 'draft.md'), 'draft')
    const { chat, reply, workspace } = replyWorkspace()

    await workspace.writeFile(null, 'notes.md', 'v2', false)
    await workspace.editFile(null, 'notes.md', 'v3')
    await workspace.writeFile(null, 'reports/new.md', 'created', false)
    await workspace.moveFile(null, 'draft.md', 'archive/draft.md')

    expect(conversations.fileHistory.repliesWithChanges(chat.id)).toEqual([reply.id])
    expect(conversations.fileHistory.describeChanges(reply.id)).toEqual([
      { path: 'archive/draft.md', action: 'delete', changedSince: false },
      { path: 'draft.md', action: 'restore', changedSince: false },
      { path: 'notes.md', action: 'restore', changedSince: false },
      { path: 'reports/new.md', action: 'delete', changedSince: false }
    ])

    const result = conversations.fileHistory.undo(reply.id)

    expect(result.skipped).toEqual([])
    expect(read('notes.md')).toBe('v1')
    expect(read('draft.md')).toBe('draft')
    expect(existsSync(join(workspaceRoot, 'reports', 'new.md'))).toBe(false)
    expect(existsSync(join(workspaceRoot, 'archive', 'draft.md'))).toBe(false)
    expect(conversations.fileHistory.repliesWithChanges(chat.id)).toEqual([])
    expect(conversations.fileHistory.storedBytes()).toBe(0)
  })

  it('leaves no files beside the workspace files', async () => {
    writeFileSync(join(workspaceRoot, 'notes.md'), 'v1')
    const { workspace } = replyWorkspace()

    await workspace.writeFile(null, 'notes.md', 'v2', false)

    expect(readdirSync(workspaceRoot)).toEqual(['notes.md'])
  })

  it('flags files changed after the reply', async () => {
    writeFileSync(join(workspaceRoot, 'notes.md'), 'v1')
    const { reply, workspace } = replyWorkspace()
    await workspace.writeFile(null, 'notes.md', 'v2', false)

    writeFileSync(join(workspaceRoot, 'notes.md'), 'edited by hand')

    expect(conversations.fileHistory.describeChanges(reply.id)[0]).toMatchObject({ path: 'notes.md', changedSince: true })
  })

  it('stores identical content once and forgets it with the chat', async () => {
    writeFileSync(join(workspaceRoot, 'a.md'), 'same text')
    writeFileSync(join(workspaceRoot, 'b.md'), 'same text')
    const { chat, workspace } = replyWorkspace()

    await workspace.writeFile(null, 'a.md', 'x', false)
    await workspace.writeFile(null, 'b.md', 'y', false)
    expect(conversations.fileHistory.storedBytes()).toBeGreaterThan(0)

    conversations.deleteConversation(chat.id)

    expect(conversations.fileHistory.storedBytes()).toBe(0)
  })

  it('skips a path where a folder now stands and still undoes the rest', async () => {
    writeFileSync(join(workspaceRoot, 'notes.md'), 'v1')
    const { chat, reply, workspace } = replyWorkspace()
    await workspace.writeFile(null, 'notes.md', 'v2', false)
    await workspace.writeFile(null, 'made.md', 'created', false)

    // The created file was replaced by a folder of the user's own.
    rmSync(join(workspaceRoot, 'made.md'))
    mkdirSync(join(workspaceRoot, 'made.md'))
    writeFileSync(join(workspaceRoot, 'made.md', 'keep.txt'), 'mine')

    expect(conversations.fileHistory.describeChanges(reply.id)[0]).toMatchObject({ path: 'made.md', action: 'unavailable' })
    const result = conversations.fileHistory.undo(reply.id)

    expect(result).toEqual({ undone: ['notes.md'], skipped: ['made.md'], failed: [] })
    expect(read('notes.md')).toBe('v1')
    expect(read('made.md/keep.txt')).toBe('mine')
    expect(conversations.fileHistory.repliesWithChanges(chat.id)).toEqual([])
  })

  it.skipIf(process.getuid?.() === 0)('keeps a file whose undo failed, so undoing again retries it', async () => {
    writeFileSync(join(workspaceRoot, 'a.md'), 'a1')
    writeFileSync(join(workspaceRoot, 'b.md'), 'b1')
    const { chat, reply, workspace } = replyWorkspace()
    await workspace.writeFile(null, 'a.md', 'a2', false)
    await workspace.writeFile(null, 'b.md', 'b2', false)

    // Read-only: writing the old content back fails.
    chmodSync(join(workspaceRoot, 'a.md'), 0o444)
    try {
      const first = conversations.fileHistory.undo(reply.id)
      expect(first).toEqual({ undone: ['b.md'], skipped: [], failed: ['a.md'] })
      expect(read('b.md')).toBe('b1')
      expect(conversations.fileHistory.repliesWithChanges(chat.id)).toEqual([reply.id])
      expect(conversations.fileHistory.describeChanges(reply.id).map((change) => change.path)).toEqual(['a.md'])
    } finally {
      chmodSync(join(workspaceRoot, 'a.md'), 0o644)
    }

    const second = conversations.fileHistory.undo(reply.id)
    expect(second).toEqual({ undone: ['a.md'], skipped: [], failed: [] })
    expect(read('a.md')).toBe('a1')
    expect(conversations.fileHistory.repliesWithChanges(chat.id)).toEqual([])
    expect(conversations.fileHistory.storedBytes()).toBe(0)
  })

  it('records nothing outside a reply', async () => {
    writeFileSync(join(workspaceRoot, 'notes.md'), 'v1')
    const chat = conversations.createConversation({ title: 'Chat' })
    const workspace = new WorkspaceService(() => sanitizeSettings(undefined))
    workspace.setWorkspacePath(workspaceRoot)

    await workspace.writeFile(null, 'notes.md', 'v2', false)

    expect(conversations.fileHistory.repliesWithChanges(chat.id)).toEqual([])
    expect(read('notes.md')).toBe('v2')
  })

  describe('moves', () => {
    const LARGE = MAX_HISTORY_FILE_BYTES + 1
    const writeLarge = (name: string, fill: number) => writeFileSync(join(workspaceRoot, name), Buffer.alloc(LARGE, fill))
    /** A large file's first byte (which one it is), or null when it isn't there whole. */
    const largeAt = (name: string) => {
      const path = join(workspaceRoot, name)
      return existsSync(path) && statSync(path).size === LARGE ? readFileSync(path)[0] : null
    }

    it('moves a file too large to store back instead of deleting it', async () => {
      writeLarge('big.mp4', 7)
      const { reply, workspace } = replyWorkspace()
      await workspace.moveFile(null, 'big.mp4', 'videos/one.mp4')
      await workspace.moveFile(null, 'videos/one.mp4', 'videos/two.mp4')

      expect(conversations.fileHistory.describeChanges(reply.id)).toEqual([
        { path: 'big.mp4', action: 'restore', changedSince: false },
        { path: 'videos/one.mp4', action: 'delete', changedSince: false },
        { path: 'videos/two.mp4', action: 'delete', changedSince: false }
      ])
      const result = conversations.fileHistory.undo(reply.id)

      expect(result.skipped).toEqual([])
      expect(result.failed).toEqual([])
      expect(largeAt('big.mp4')).toBe(7)
      expect(existsSync(join(workspaceRoot, 'videos', 'two.mp4'))).toBe(false)
    })

    it('undoes large files moved into each other\'s places, in whatever order works', async () => {
      writeLarge('a.bin', 1)
      writeLarge('b.bin', 2)
      const { reply, workspace } = replyWorkspace()
      await workspace.moveFile(null, 'b.bin', 'c.bin')
      await workspace.moveFile(null, 'a.bin', 'b.bin')

      expect(conversations.fileHistory.undo(reply.id).failed).toEqual([])
      expect([largeAt('a.bin'), largeAt('b.bin'), largeAt('c.bin')]).toEqual([1, 2, null])
    })

    it('leaves two large files that swapped places as they are, losing neither', async () => {
      writeLarge('a.bin', 1)
      writeLarge('b.bin', 2)
      const { reply, workspace } = replyWorkspace()
      await workspace.moveFile(null, 'a.bin', 'tmp.bin')
      await workspace.moveFile(null, 'b.bin', 'a.bin')
      await workspace.moveFile(null, 'tmp.bin', 'b.bin')

      expect(conversations.fileHistory.undo(reply.id).skipped).toEqual(['a.bin', 'b.bin'])
      expect([largeAt('a.bin'), largeAt('b.bin')]).toEqual([2, 1])
    })

    it('undoes a large and a small file that swapped places', async () => {
      writeLarge('a.bin', 1)
      writeFileSync(join(workspaceRoot, 'b.bin'), 'small')
      const { reply, workspace } = replyWorkspace()
      await workspace.moveFile(null, 'a.bin', 'tmp.bin')
      await workspace.moveFile(null, 'b.bin', 'a.bin')
      await workspace.moveFile(null, 'tmp.bin', 'b.bin')

      expect(conversations.fileHistory.undo(reply.id).skipped).toEqual([])
      expect(largeAt('a.bin')).toBe(1)
      expect(read('b.bin')).toBe('small')
      expect(readdirSync(workspaceRoot).sort()).toEqual(['a.bin', 'b.bin'])
    })

    it('puts the moved file back when the reply wrote a new one in its old place', async () => {
      writeLarge('a.bin', 1)
      const { reply, workspace } = replyWorkspace()
      await workspace.moveFile(null, 'a.bin', 'old.bin')
      await workspace.writeFile(null, 'a.bin', 'new', false)
      await workspace.moveFile(null, 'a.bin', 'newer.bin')

      expect(conversations.fileHistory.undo(reply.id).skipped).toEqual([])
      expect(largeAt('a.bin')).toBe(1)
      expect(readdirSync(workspaceRoot)).toEqual(['a.bin'])
    })

    it('keeps the moved file when its old place is taken by a folder', async () => {
      writeFileSync(join(workspaceRoot, 'a.txt'), 'only copy')
      const { reply, workspace } = replyWorkspace()
      await workspace.moveFile(null, 'a.txt', 'b.txt')
      mkdirSync(join(workspaceRoot, 'a.txt'))

      expect(conversations.fileHistory.undo(reply.id)).toEqual({ undone: [], skipped: ['a.txt', 'b.txt'], failed: [] })
      expect(read('b.txt')).toBe('only copy')
    })

    it('keeps a large file moved by a version that did not record moves', async () => {
      writeLarge('big.mp4', 7)
      const { reply, workspace } = replyWorkspace()
      await workspace.moveFile(null, 'big.mp4', 'moved.mp4')
      const db = (conversations as unknown as { db: { exec(sql: string): void } }).db
      db.exec('UPDATE file_changes SET moved_from = NULL')

      expect(conversations.fileHistory.undo(reply.id).skipped).toEqual(['big.mp4', 'moved.mp4'])
      expect(largeAt('moved.mp4')).toBe(7)
    })
  })

  // README.md and readme.md are one file on Windows and Mac.
  describe.runIf(process.platform === 'win32' || process.platform === 'darwin')('names that differ only in capitals', () => {
    it('renames a file to other capitals, and undoes it', async () => {
      writeFileSync(join(workspaceRoot, 'README.md'), 'original')
      const { reply, workspace } = replyWorkspace()

      await workspace.moveFile(null, 'README.md', 'readme.md')
      expect(readdirSync(workspaceRoot)).toEqual(['readme.md'])

      expect(conversations.fileHistory.undo(reply.id)).toEqual({ undone: ['README.md'], skipped: [], failed: [] })
      expect(readdirSync(workspaceRoot)).toEqual(['README.md'])
      expect(read('README.md')).toBe('original')
    })

    it.each([['small', 10], ['too large to store', MAX_HISTORY_FILE_BYTES + 1]])('undoes a rename in two steps (%s file)', async (_name, size) => {
      writeFileSync(join(workspaceRoot, 'README.md'), Buffer.alloc(size, 65))
      const { reply, workspace } = replyWorkspace()
      await workspace.moveFile(null, 'README.md', 'tmp.md')
      await workspace.moveFile(null, 'tmp.md', 'readme.md')

      const result = conversations.fileHistory.undo(reply.id)

      expect(result.skipped).toEqual([])
      expect(readdirSync(workspaceRoot)).toEqual(['README.md'])
      expect(statSync(join(workspaceRoot, 'README.md')).size).toBe(size)
    })

    it('undoes edits made under two spellings to the original', async () => {
      writeFileSync(join(workspaceRoot, 'README.md'), 'one two')
      const { reply, workspace } = replyWorkspace()
      await workspace.editFile(null, 'README.md', 'ONE two')
      await workspace.editFile(null, 'readme.md', 'ONE TWO')

      expect(conversations.fileHistory.describeChanges(reply.id)).toEqual([
        { path: 'README.md', action: 'restore', changedSince: false }
      ])
      conversations.fileHistory.undo(reply.id)
      expect(read('README.md')).toBe('one two')
    })

    it('undoes history saved with one entry per spelling', async () => {
      writeFileSync(join(workspaceRoot, 'README.md'), 'original')
      const { chat, reply, workspace } = replyWorkspace()
      await workspace.editFile(null, 'README.md', 'changed')
      renameSync(join(workspaceRoot, 'README.md'), join(workspaceRoot, 'readme.md'))
      const db = (conversations as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): void } } }).db
      db.prepare(
        `INSERT INTO file_changes (message_id, workspace_root, relative_path, before_state, before_version, after_hash, changed_at)
         VALUES (?, ?, 'readme.md', 'absent', NULL, NULL, 1)`
      ).run(reply.id, workspaceRoot)

      expect(conversations.fileHistory.undo(reply.id).undone).toEqual(['README.md'])
      expect(read('README.md')).toBe('original')
      expect(conversations.fileHistory.repliesWithChanges(chat.id)).toEqual([])
    })
  })

  it('still refuses to move a file onto another one', async () => {
    writeFileSync(join(workspaceRoot, 'a.md'), 'a')
    writeFileSync(join(workspaceRoot, 'b.md'), 'b')
    const { workspace } = replyWorkspace()

    await expect(workspace.moveFile(null, 'a.md', 'b.md')).rejects.toThrow('Destination already exists')
    await expect(workspace.moveFile(null, 'a.md', 'a.md')).rejects.toThrow('Destination already exists')
  })
})
