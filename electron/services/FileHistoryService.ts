import { createHash } from 'crypto'
import { gunzipSync, gzipSync } from 'zlib'
import { basename, dirname, join, relative, sep } from 'path'
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import type Database from 'better-sqlite3'
import { resolveWorkspacePath } from './pathJail'
import type { FileUndoResult } from '../../src/types'
import { describeError, log } from '../lib/log'

/**
 * File history: what workspace files looked like before a reply changed them,
 * so the reply's file changes can be undone from the chat.
 *
 * For each reply and file, the state before the reply's first change is kept
 * (later changes in the same reply don't add more), along with a hash of the
 * file after its last change, to spot edits made since. File contents are
 * stored once per distinct content (keyed by SHA-256) and gzipped. Moves are
 * recorded as moves, so a file too large to store is undone by moving it back,
 * and a moved file is only removed once its original is in place. History is
 * kept as long as the reply is: deleting the reply or its chat deletes it.
 * No Electron imports.
 */

/** Files larger than this are changed without keeping their previous version. */
export const MAX_HISTORY_FILE_BYTES = 25 * 1024 * 1024

/** README.md and readme.md are the same file on these systems, so they share one entry. */
const IGNORES_CASE = process.platform === 'win32' || process.platform === 'darwin'

type BeforeState = 'absent' | 'stored' | 'too_large'

/** Hooks WorkspaceService calls around every change a reply makes to a file. */
export interface FileChangeRecorder {
  /** Before a file is created, changed, moved or removed. */
  beforeChange(fullPath: string): void
  /** After the change; records what the file is now, to tell later edits apart. */
  afterChange(fullPath: string): void
  /** After a file was moved, once afterChange has run for both paths. */
  afterMove(fromPath: string, toPath: string): void
}

export interface FileChangeSummary {
  path: string
  /** What undo does: put the old content back, delete a file the reply created, or nothing. */
  action: 'restore' | 'delete' | 'unavailable'
  /** The file is different from how the reply left it (edited since, or by a later reply). */
  changedSince: boolean
}

interface ChangeRow {
  workspace_root: string
  relative_path: string
  before_state: BeforeState
  before_version: string | null
  after_hash: string | null
  /** The recorded file (its relative_path) whose original was moved here by the reply. */
  moved_from: string | null
}

/** What undo does with one recorded file. */
interface PlannedUndo {
  row: ChangeRow
  /** Older history can hold a file once per spelling of its name; those entries go with it. */
  duplicates: ChangeRow[]
  fullPath: string | null
  action: FileChangeSummary['action']
  /** Where a file too large to store is now, to be moved back from. */
  moveBackFrom: PlannedUndo | null
}

function hashBytes(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

/** SHA-256 of a file, or null when there is none (or it's no longer a regular file). */
function hashFile(fullPath: string): string | null {
  const stat = lstatSync(fullPath, { throwIfNoEntry: false })
  if (!stat?.isFile()) return null
  return hashBytes(readFileSync(fullPath))
}

function toRelativeKey(workspaceRoot: string, fullPath: string): string {
  return relative(workspaceRoot, fullPath).split(sep).join('/')
}

/** The same for two spellings of one file's path. */
function fileKey(relativePath: string): string {
  return IGNORES_CASE ? relativePath.toLowerCase() : relativePath
}

/** Gives a file back the capitals in `fullPath`, when the reply only changed those. */
function restoreNameCase(fullPath: string): void {
  if (!IGNORES_CASE) return
  const name = basename(fullPath)
  const names = readdirSync(dirname(fullPath))
  if (names.includes(name)) return
  const actual = names.find((entry) => entry.toLowerCase() === name.toLowerCase())
  if (actual) renameSync(join(dirname(fullPath), actual), fullPath)
}

/**
 * The files to move back, each after the one now in its place has gone back
 * itself. `stuck` holds those moved in a circle, where none can go first.
 */
function movesInOrder(plan: PlannedUndo[]): { ordered: PlannedUndo[]; stuck: PlannedUndo[] } {
  const ordered: PlannedUndo[] = []
  let waiting = plan.filter((item) => item.moveBackFrom)
  for (;;) {
    const ready = waiting.filter((item) => !waiting.some((other) => other !== item && other.moveBackFrom === item))
    if (ready.length === 0) return { ordered, stuck: waiting }
    ordered.push(...ready)
    waiting = waiting.filter((item) => !ready.includes(item))
  }
}

export class FileHistoryStore {
  private db: Database.Database

  /** Expects the schema in place (ConversationService's migrations call createSchema). */
  constructor(db: Database.Database) {
    this.db = db
  }

  /** The file history tables. Safe to run again: everything is created only if missing. */
  static createSchema(db: Database.Database): void {
    db.exec(`
      -- File contents a reply replaced, once per distinct content, gzipped.
      CREATE TABLE IF NOT EXISTS file_versions (
        id TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        data BLOB NOT NULL,
        created_at INTEGER NOT NULL
      );

      -- Each file a reply changed: its state before the reply, and a hash of
      -- how the reply left it (null: the reply left no file there).
      CREATE TABLE IF NOT EXISTS file_changes (
        message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        workspace_root TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        before_state TEXT NOT NULL CHECK(before_state IN ('absent', 'stored', 'too_large')),
        before_version TEXT REFERENCES file_versions(id),
        after_hash TEXT,
        changed_at INTEGER NOT NULL,
        PRIMARY KEY (message_id, workspace_root, relative_path)
      );

      CREATE INDEX IF NOT EXISTS idx_file_changes_version ON file_changes(before_version);
    `)
  }

  /** Which file each moved file came from (schema step 11). */
  static addMovedFromColumn(db: Database.Database): void {
    const columns = db.prepare('PRAGMA table_info(file_changes)').all() as Array<{ name: string }>
    if (!columns.some((column) => column.name === 'moved_from')) {
      db.exec('ALTER TABLE file_changes ADD COLUMN moved_from TEXT')
    }
  }

  /** Records the changes one reply makes in one workspace folder. */
  recorderFor(messageId: string, workspaceRoot: string): FileChangeRecorder {
    const recorded = this.db.prepare(
      'SELECT relative_path, before_state, moved_from FROM file_changes WHERE message_id = ? AND workspace_root = ?'
    )
    const recordedRows = () => recorded.all(messageId, workspaceRoot) as Array<
      Pick<ChangeRow, 'relative_path' | 'before_state' | 'moved_from'>
    >
    /** The file's entry, under whichever spelling of its path came first. */
    const findRow = (fullPath: string) => {
      const key = fileKey(toRelativeKey(workspaceRoot, fullPath))
      return recordedRows().find((row) => fileKey(row.relative_path) === key)
    }
    const insertVersion = this.db.prepare(
      'INSERT OR IGNORE INTO file_versions (id, size, data, created_at) VALUES (?, ?, ?, ?)'
    )
    const insertChange = this.db.prepare(
      `INSERT INTO file_changes (message_id, workspace_root, relative_path, before_state, before_version, after_hash, changed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    const setAfter = this.db.prepare(
      'UPDATE file_changes SET after_hash = ?, changed_at = ? WHERE message_id = ? AND workspace_root = ? AND relative_path = ?'
    )
    const setMovedFrom = this.db.prepare(
      'UPDATE file_changes SET moved_from = ? WHERE message_id = ? AND workspace_root = ? AND relative_path = ?'
    )

    const recordBefore = this.db.transaction((path: string, fullPath: string) => {
      if (findRow(fullPath)) return
      const now = Date.now()
      const stat = lstatSync(fullPath, { throwIfNoEntry: false })
      if (!stat?.isFile()) {
        insertChange.run(messageId, workspaceRoot, path, 'absent', null, null, now)
      } else if (stat.size > MAX_HISTORY_FILE_BYTES) {
        insertChange.run(messageId, workspaceRoot, path, 'too_large', null, null, now)
      } else {
        const data = readFileSync(fullPath)
        const id = hashBytes(data)
        insertVersion.run(id, data.length, gzipSync(data), now)
        insertChange.run(messageId, workspaceRoot, path, 'stored', id, id, now)
      }
    })

    const recordMove = this.db.transaction((fromPath: string, toPath: string) => {
      const from = findRow(fromPath)
      const to = findRow(toPath)
      if (!from || !to) return
      // The original that was at `from`: one moved there earlier, or the
      // file's own, unless that was moved away before and this is a new file.
      const ownIsElsewhere = recordedRows().some((row) => row.moved_from === from.relative_path)
      const origin = from.moved_from
        ?? (from.before_state !== 'absent' && !ownIsElsewhere ? from.relative_path : null)
      setMovedFrom.run(null, messageId, workspaceRoot, from.relative_path)
      setMovedFrom.run(origin, messageId, workspaceRoot, to.relative_path)
    })

    return {
      beforeChange: (fullPath) => recordBefore(toRelativeKey(workspaceRoot, fullPath), fullPath),
      afterChange: (fullPath) => {
        const row = findRow(fullPath)
        if (row) setAfter.run(hashFile(fullPath), Date.now(), messageId, workspaceRoot, row.relative_path)
      },
      afterMove: (fromPath, toPath) => recordMove(fromPath, toPath)
    }
  }

  /** Replies in a chat with file changes that can be undone. */
  repliesWithChanges(conversationId: string): string[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT fc.message_id AS id FROM file_changes fc
         JOIN messages m ON m.id = fc.message_id
        WHERE m.conversation_id = ?`
    ).all(conversationId) as Array<{ id: string }>
    return rows.map((row) => row.id)
  }

  /** What undoing a reply's file changes would do, file by file. */
  describeChanges(messageId: string): FileChangeSummary[] {
    return this.planUndo(messageId).map(({ row, fullPath, action }) => ({
      path: row.relative_path,
      action,
      changedSince: fullPath !== null && hashFile(fullPath) !== row.after_hash
    }))
  }

  /**
   * Puts every file the reply changed back the way it was before the reply:
   * moved files too large to store moved back, old content written back,
   * files it created deleted. Each file is undone on its own, so one that
   * fails doesn't stop the rest, except that a moved file stays where it is
   * until its original is back. Files undone, or beyond undoing, leave the
   * reply's history, so an undo can't be applied twice; a file that failed
   * (locked by another app, say) stays in it, so undoing again tries it again.
   */
  undo(messageId: string): FileUndoResult {
    const plan = this.planUndo(messageId)
    const getVersion = this.db.prepare('SELECT data FROM file_versions WHERE id = ?')
    const failed = new Set<PlannedUndo>()
    const attempt = (item: PlannedUndo, change: () => void) => {
      try {
        change()
      } catch (err) {
        log.warn('FileHistory', `Could not undo ${item.row.relative_path}`, describeError(err))
        failed.add(item)
      }
    }
    /** The file whose original is at this path still isn't back, so nothing here may be touched. */
    const holdsUnrestored = (item: PlannedUndo, onlyCopy: boolean) => {
      const origin = this.originOf(item, plan)
      return !!origin && failed.has(origin) && (!onlyCopy || origin.moveBackFrom !== null)
    }

    // Files moved back come first, each once the file at its old place has
    // itself been moved back; then old contents, which are safe in the
    // database; then deletions.
    for (const item of movesInOrder(plan).ordered) {
      const source = item.moveBackFrom!
      attempt(item, () => {
        if (holdsUnrestored(item, true)) throw new Error('The file now in its place could not be moved back')
        if (source !== item) {
          mkdirSync(dirname(item.fullPath!), { recursive: true })
          renameSync(source.fullPath!, item.fullPath!)
        }
        restoreNameCase(item.fullPath!)
      })
    }
    for (const item of plan) {
      if (item.action !== 'restore' || item.moveBackFrom) continue
      attempt(item, () => {
        if (holdsUnrestored(item, true)) throw new Error('The file now in its place could not be moved back')
        const version = getVersion.get(item.row.before_version) as { data: Buffer }
        mkdirSync(dirname(item.fullPath!), { recursive: true })
        writeFileSync(item.fullPath!, gunzipSync(version.data))
        restoreNameCase(item.fullPath!)
      })
    }
    for (const item of plan) {
      if (item.action !== 'delete') continue
      attempt(item, () => {
        if (holdsUnrestored(item, false)) throw new Error('The file it was moved from could not be put back')
        rmSync(item.fullPath!, { force: true })
      })
    }

    const paths = (items: PlannedUndo[]) => items.map((item) => item.row.relative_path)
    const settled = plan.filter((item) => !failed.has(item))
    const forget = this.db.prepare(
      'DELETE FROM file_changes WHERE message_id = ? AND workspace_root = ? AND relative_path = ?'
    )
    this.db.transaction(() => {
      for (const item of settled) {
        for (const row of [item.row, ...item.duplicates]) forget.run(messageId, row.workspace_root, row.relative_path)
      }
      this.pruneUnusedVersions()
    })()
    return {
      undone: paths(settled.filter((item) => item.action !== 'unavailable')),
      skipped: paths(settled.filter((item) => item.action === 'unavailable')),
      failed: paths(plan.filter((item) => failed.has(item)))
    }
  }

  /** What undo does with each file, sorted by path. Changes nothing. */
  private planUndo(messageId: string): PlannedUndo[] {
    const byFile = new Map<string, PlannedUndo>()
    for (const row of this.changeRows(messageId)) {
      const key = `${row.workspace_root}\0${fileKey(row.relative_path)}`
      const first = byFile.get(key)
      if (first) {
        // The first entry has the file as it was before the reply, the last how it was left.
        first.duplicates.push(row)
        first.row.after_hash = row.after_hash
      } else {
        byFile.set(key, { row, duplicates: [], fullPath: this.safePath(row), action: 'unavailable', moveBackFrom: null })
      }
    }
    const plan = [...byFile.values()].sort((a, b) =>
      a.row.relative_path < b.row.relative_path ? -1 : a.row.relative_path > b.row.relative_path ? 1 : 0
    )

    const hasVersion = this.db.prepare('SELECT 1 FROM file_versions WHERE id = ?')
    for (const item of plan) {
      // A folder now standing where the file was can't be replaced or deleted
      // as the file: nothing of the reply's is left there.
      if (!item.fullPath || lstatSync(item.fullPath, { throwIfNoEntry: false })?.isDirectory()) continue
      if (item.row.before_state === 'absent') {
        item.action = 'delete'
      } else if (item.row.before_state === 'stored') {
        if (hasVersion.get(item.row.before_version)) item.action = 'restore'
      } else {
        const holder = plan.find((other) => this.originOf(other, plan) === item || (other === item && other.row.moved_from === item.row.relative_path))
        if (holder?.fullPath && lstatSync(holder.fullPath, { throwIfNoEntry: false })?.isFile()) {
          item.action = 'restore'
          item.moveBackFrom = holder
        }
      }
    }

    // Moved in a circle: none can go first, so they stay as they are.
    for (const item of movesInOrder(plan).stuck) {
      item.action = 'unavailable'
      item.moveBackFrom = null
    }
    // Before 1.12 moves weren't recorded: a large file that turned up in the
    // same reply another one vanished in may be that file, so it is kept.
    const vanished = plan.some((item) => item.row.before_state === 'too_large' && item.action === 'unavailable' && item.row.after_hash === null)
    for (const item of plan) {
      if (!vanished || item.action !== 'delete' || item.row.moved_from !== null) continue
      const stat = lstatSync(item.fullPath!, { throwIfNoEntry: false })
      if (stat && stat.size > MAX_HISTORY_FILE_BYTES) item.action = 'unavailable'
    }
    // A moved file whose original can't be put back is the only copy left.
    for (let changed = true; changed;) {
      changed = false
      for (const item of plan) {
        const origin = this.originOf(item, plan)
        if (item.action === 'unavailable' || origin?.action !== 'unavailable') continue
        item.action = 'unavailable'
        item.moveBackFrom = null
        changed = true
      }
    }
    return plan
  }

  /** The other recorded file whose original was moved to this one's path. */
  private originOf(item: PlannedUndo, plan: PlannedUndo[]): PlannedUndo | undefined {
    const { moved_from: from, workspace_root: root, relative_path: path } = item.row
    if (from === null || from === path) return undefined
    return plan.find((other) => other.row.workspace_root === root && other.row.relative_path === from)
  }

  /** Deletes stored file contents no reply's history uses any more. */
  pruneUnusedVersions(): void {
    this.db.prepare(
      `DELETE FROM file_versions
        WHERE NOT EXISTS (SELECT 1 FROM file_changes fc WHERE fc.before_version = file_versions.id)`
    ).run()
  }

  /** Bytes the stored file contents take up. */
  storedBytes(): number {
    const row = this.db.prepare('SELECT COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM file_versions').get() as { bytes: number }
    return row.bytes
  }

  /** Oldest first. */
  private changeRows(messageId: string): ChangeRow[] {
    return this.db.prepare(
      `SELECT workspace_root, relative_path, before_state, before_version, after_hash, moved_from
         FROM file_changes WHERE message_id = ? ORDER BY rowid`
    ).all(messageId) as ChangeRow[]
  }

  /** The file's path, checked against the workspace jail again (links may have appeared since). */
  private safePath(row: ChangeRow): string | null {
    try {
      return resolveWorkspacePath(row.workspace_root, row.relative_path)
    } catch {
      return null
    }
  }
}
