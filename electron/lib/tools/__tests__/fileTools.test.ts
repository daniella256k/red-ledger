import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { WorkspaceService, type DialogAdapter } from '../../../services/WorkspaceService'
import { sanitizeSettings } from '../../../services/SettingsService'
import { dispatchTool } from '../registry'
import '../editFile'
import '../grepFiles'

let root: string
let workspace: WorkspaceService

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'rl-tools-'))
  workspace = new WorkspaceService(() => sanitizeSettings(undefined))
  workspace.setWorkspacePath(root)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const run = (name: string, args: Record<string, unknown>) =>
  dispatchTool({ id: 'x', name, arguments: args }, { win: null, workspace, signal: new AbortController().signal } as never)
const write = (text: string) => writeFileSync(join(root, 'a.txt'), text)
const read = () => readFileSync(join(root, 'a.txt'), 'utf-8')
const edit = (oldString: string, newString: string) => run('edit_file', { path: 'a.txt', old_string: oldString, new_string: newString })

describe('edit_file on Windows line breaks', () => {
  it('edits several lines as read_file shows a range of them', async () => {
    write('zero\r\none\r\ntwo\r\nthree\r\n')
    const page = await workspace.readFileSlice(null, 'a.txt', { offset: 2, limit: 2 })
    const lines = page.content.split('\n').map((line) => line.replace(/^\d+ \| /, '')).join('\n')

    expect(await edit(lines, 'ONE\nTWO\nTWO AND A HALF')).toMatchObject({ success: true })
    expect(read()).toBe('zero\r\nONE\r\nTWO\r\nTWO AND A HALF\r\nthree\r\n')
  })

  it('takes old_string with the CRs too, and at line break boundaries', async () => {
    write('one\r\ntwo\r\nthree\r\n')
    expect(await edit('one\r\ntwo', '1\r\n2')).toMatchObject({ success: true })
    expect(read()).toBe('1\r\n2\r\nthree\r\n')
    expect(await edit('\nthree\n', '\n')).toMatchObject({ success: true })
    expect(read()).toBe('1\r\n2\r\n')
  })

  it('leaves the rest of a file with mixed line breaks as it is', async () => {
    write('a\nb\r\nc\r\nd\r\ne\n')
    expect(await edit('c\nd', 'C\nD')).toMatchObject({ success: true })
    expect(read()).toBe('a\nb\r\nC\r\nD\r\ne\n')
  })

  it('writes new_string as given in a file with plain line breaks', async () => {
    write('one\ntwo\n')
    expect(await edit('one', 'x\ny')).toMatchObject({ success: true })
    expect(read()).toBe('x\ny\ntwo\n')
  })

  it('says so when only the line breaks would change', async () => {
    write('one\r\ntwo\r\n')
    expect(await edit('one\r\ntwo', 'one\ntwo')).toHaveProperty('error')
    expect(read()).toBe('one\r\ntwo\r\n')
  })
})

describe('edit_file matching', () => {
  it('refuses text that also matches overlapping itself', async () => {
    write('a\n\na\n\na\n')
    expect(await edit('a\n\na', 'b')).toMatchObject({ error: expect.stringContaining('multiple locations') })
    expect(read()).toBe('a\n\na\n\na\n')
  })

  it('refuses two places that differ only in line breaks', async () => {
    write('x\ny\nx\r\ny\r\n')
    expect(await edit('x\ny', 'z')).toMatchObject({ error: expect.stringContaining('multiple locations') })
  })

  it('keeps a change made while the user was being asked', async () => {
    write('one two')
    const strict = new WorkspaceService(() => ({ ...sanitizeSettings(undefined), strictMode: true }))
    strict.setWorkspacePath(root)
    const dialog: DialogAdapter = {
      showMessageBox: async () => {
        write('one two three')
        return { response: 1 }
      }
    }
    await expect(strict.editFile(dialog, 'a.txt', 'ONE two', 'one two')).rejects.toMatchObject({ code: 'FILE_CHANGED' })
    expect(read()).toBe('one two three')
  })
})

describe('grep_files', () => {
  it('takes null for the optional numbers, and names files with more matches', async () => {
    write('needle\n'.repeat(40))
    expect(await run('grep_files', { pattern: 'needle', max_results: null, context_chars: null }))
      .toMatchObject({ count: 30, truncated: true, files_with_more_matches: ['a.txt'] })
  })
})
