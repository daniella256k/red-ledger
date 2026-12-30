import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
    expect(await edit('a\n\na', 'b')).toMatchObject({ error: expect.stringContaining('2 places in "a.txt" (lines 1, 3)') })
    expect(read()).toBe('a\n\na\n\na\n')
  })

  it('refuses two places that differ only in line breaks', async () => {
    write('x\ny\nx\r\ny\r\n')
    expect(await edit('x\ny', 'z')).toMatchObject({ error: expect.stringContaining('2 places in "a.txt" (lines 1, 3)') })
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

const CODE = 'function total(items) {\n  let sum = 0\n  for (const item of items) {\n    sum += item.price\n  }\n  return sum\n}\n'

describe('edit_file results', () => {
  it('shows the edited lines, numbered as read_file does', async () => {
    write(CODE)
    expect(await edit('sum += item.price', 'sum += item.price\n    count++')).toEqual({
      success: true,
      path: 'a.txt',
      replacements: 1,
      edited_lines: ['2 |   let sum = 0', '3 |   for (const item of items) {', '4 |     sum += item.price', '5 |     count++', '6 |   }', '7 |   return sum']
    })
  })

  it('replaces every match when asked, and shows no more than 40 lines', async () => {
    write('a = 1\r\nb\r\n'.repeat(100))
    const result = await run('edit_file', { path: 'a.txt', old_string: 'a = 1\n', new_string: 'a = 2\nc\n', replace_all: true }) as { edited_lines: string[] }
    expect(result).toMatchObject({ success: true, replacements: 100, edited_lines_not_shown: 260 })
    expect(result.edited_lines).toHaveLength(40)
    expect(read()).toBe('a = 2\r\nc\r\nb\r\n'.repeat(100))
  })

  it('replaces matches that overlap once, from the start', async () => {
    write('aaaaa')
    await run('edit_file', { path: 'a.txt', old_string: 'aa', new_string: 'b', replace_all: true })
    expect(read()).toBe('bba')
  })

  it('shows the part of a very long line that changed', async () => {
    write(`${'x'.repeat(5000)}needle${'y'.repeat(5000)}`)
    const { edited_lines: [line] } = await edit('needle', 'thread') as { edited_lines: string[] }
    expect(line).toContain('thread')
    expect(line.length).toBeLessThan(320)
  })
})

describe('edit_file on text that is almost right', () => {
  it('ignores quotes, dashes and spaces, and keeps those of the text that stays', async () => {
    write('She said \u201cit\u2019s 3\u20135\u00a0km\u201d to him.\n')
    expect(await edit('She said "it\'s 3-5 km" to him.', 'She said "it\'s 3-6 km" to her.')).toMatchObject({ success: true, note: expect.any(String) })
    expect(read()).toBe('She said \u201cit\u2019s 3\u20136\u00a0km\u201d to her.\n')
  })

  it('ignores spaces at line ends, on either side', async () => {
    write('one  \ntwo\nthree\n')
    await edit('one\ntwo   \nthree', 'one\n2   \nthree')
    expect(read()).toBe('one  \n2\nthree\n')
  })

  it('ignores a line break too many', async () => {
    write('one\ntwo')
    await edit('two\n', 'three\n')
    expect(read()).toBe('one\nthree')
    write('one\ntwo\nthree\n')
    await edit('\ntwo\n\n', '')
    expect(read()).toBe('onethree\n')
  })

  it('never takes a line for the start of a longer one', async () => {
    write('two hundred\n')
    expect(await edit('two\n', 'three\n')).toHaveProperty('error')
    expect(read()).toBe('two hundred\n')
  })

  it('takes copied line numbers off both strings, in Windows files too', async () => {
    write('zero\r\n\r\n  one\r\ntwo\r\n')
    expect(await edit('2 | \n3 |   one\n4 | two', '2 | \n3 |   ONE\n4 | two\n5 | three')).toMatchObject({ success: true })
    expect(read()).toBe('zero\r\n\r\n  ONE\r\ntwo\r\nthree\r\n')
  })

  it('refuses line numbers in new_string alone, unless the file has such lines', async () => {
    write(CODE)
    expect(await edit('  let sum = 0', '2 |   let sum = 1')).toMatchObject({ error: expect.stringContaining('line numbers') })
    expect(read()).toBe(CODE)
    write('1 | apples\n2 | pears\n')
    expect(await edit('pears', 'plums')).toMatchObject({ success: true })
    expect(await edit('1 | apples', '1 | figs')).toMatchObject({ success: true })
    expect(read()).toBe('1 | figs\n2 | plums\n')
  })

  it('edits nothing when more than one place is almost right', async () => {
    const text = 'it\u2019s\nand\nit\u2018s\n'
    write(text)
    for (const replace_all of [false, true]) {
      expect(await run('edit_file', { path: 'a.txt', old_string: 'it\'s', new_string: 'is', replace_all }))
        .toMatchObject({ error: expect.stringContaining('2 places in "a.txt" (lines 1, 3)') })
    }
    expect(read()).toBe(text)
  })

  it('sees a second place where only the space at the end is at a line end', async () => {
    write('x \ngamma x\nx \ngamma \n')
    expect(await edit('x\ngamma ', 'y')).toMatchObject({ error: expect.stringContaining('(lines 1, 3)') })
  })

  it('takes the names other tools use', async () => {
    write(CODE)
    expect(await run('edit_file', { file_path: 'a.txt', old_str: 'sum = 0', new_str: 'sum = 1' })).toMatchObject({ success: true })
    expect(await run('edit_file', { filePath: 'a.txt', oldString: 'sum', newString: 'all', replaceAll: true })).toMatchObject({ replacements: 3 })
  })
})

describe('edit_file on text that is not there', () => {
  it('never guesses at indentation, but shows it', async () => {
    write('if a:\n\tgo()\n\tstop()\n')
    expect(await edit('    go()\n    stop()', '    go()')).toEqual({
      error: expect.stringContaining('lines 2-3, where line 2 differs only in spaces or tabs'),
      path: 'a.txt',
      closest_lines: ['2 | \tgo()', '3 | \tstop()'],
      first_difference: { line: 2, file: '\tgo()', old_string: '    go()' }
    })
  })

  it('points at the line that differs in a long block', async () => {
    write(CODE)
    expect(await edit(CODE.replace('let sum', 'var sum'), 'x')).toMatchObject({
      error: expect.stringContaining('line 2 is the first to differ'),
      first_difference: { line: 2, file: '  let sum = 0', old_string: '  var sum = 0' }
    })
  })

  it('says when the edit looks done, or has its line breaks written out', async () => {
    write(CODE)
    expect(await edit('let sum = 5', 'let sum = 0')).toMatchObject({ error: expect.stringContaining('already there, at line 2') })
    expect(await edit('let sum = 0\\n  for', 'x')).toMatchObject({ error: expect.stringContaining('real line breaks') })
    expect(await edit('something else entirely', 'x')).toMatchObject({ error: expect.stringContaining('Nothing in the file is much like it') })
  })

  it('says how to put a wrong call right', async () => {
    write(CODE)
    await expect(run('edit_file', { path: 'a.txt', old_string: 'sum' })).rejects.toThrow('set new_string to ""')
    await expect(run('edit_file', { path: 'a.txt', old_string: '', new_string: 'x' })).rejects.toThrow('append_file')
    await expect(run('edit_file', { path: 'a.txt', edits: [] })).rejects.toThrow('one edit per call')
    expect(read()).toBe(CODE)
  })

  it('keeps the file\'s text out of the error, which is logged, and out of the result in Strict Mode', async () => {
    write('the secret word is swordfish\n')
    const failed = await edit('the secret word is unknown', 'x') as { error: string; closest_lines: string[] }
    expect(failed.closest_lines).toEqual(['1 | the secret word is swordfish'])
    expect(failed.error).not.toContain('swordfish')

    workspace = new WorkspaceService(() => ({ ...sanitizeSettings(undefined), strictMode: true }))
    workspace.setWorkspacePath(root)
    vi.spyOn(workspace, 'editFile').mockResolvedValue()
    const strict = await edit('the secret word is unknown', 'x')
    expect(strict).toMatchObject({ error: expect.stringContaining('line 1') })
    expect(JSON.stringify([strict, await edit('the secret', 'a secret')])).not.toContain('swordfish')
  })
})

describe('what Strict Mode asks about an edit', () => {
  const ask = async (text: string, args: Record<string, unknown>) => {
    write(text)
    workspace = new WorkspaceService(() => ({ ...sanitizeSettings(undefined), strictMode: true }))
    workspace.setWorkspacePath(root)
    let detail = ''
    const editFile = workspace.editFile.bind(workspace)
    vi.spyOn(workspace, 'editFile').mockImplementation((_dialog, ...rest) => editFile({
      showMessageBox: async (options) => {
        detail = options.detail ?? ''
        return { response: 0 }
      }
    }, ...rest))
    await expect(run('edit_file', { path: 'a.txt', ...args })).rejects.toMatchObject({ code: 'USER_DENIED' })
    expect(read()).toBe(text)
    return detail
  }

  it('shows the whole lines before and after', async () => {
    expect(await ask(CODE, { old_string: 'sum = 0', new_string: 'sum = 1\n  let count = 0' }))
      .toBe('Line 2:\n-   let sum = 0\n+   let sum = 1\n+   let count = 0\n\nDo you want to allow this file edit?')
    expect(await ask('one\r\ntwo\r\nthree\r\n', { old_string: 'two\n', new_string: '' })).toContain('Line 2:\n- two\n\n')
    // Taking out a line break joins two lines.
    expect(await ask('one\ntwo\nthree\n', { old_string: 'two\n', new_string: 'two' })).toContain('- two\n- three\n+ twothree\n')
  })

  it('counts what it leaves out', async () => {
    const places = await ask('a\n'.repeat(10), { old_string: 'a', new_string: 'b', replace_all: true })
    expect(places).toContain('Line 3:\n- a\n+ b\n\nAnd 7 more changes in this file.')
    expect(await ask('a\n', { old_string: 'a', new_string: 'b\n'.repeat(20) + 'c' })).toContain('+ ... 15 more lines')
    // Fewer lines each when there are several places, so the question fits the screen.
    const both = await ask('a\n-\na\n', { old_string: 'a', new_string: 'b\n'.repeat(20) + 'c', replace_all: true })
    expect(both.split('+ ... 19 more lines')).toHaveLength(3)
    // Two on one line are one place.
    expect(await ask('a a\n', { old_string: 'a', new_string: 'b', replace_all: true })).toContain('Line 1:\n- a a\n+ b b\n\nDo')
  })

  it('shortens long lines around the change, and shows characters that could disguise it', async () => {
    const detail = await ask(`${'x'.repeat(900)}needle${'y'.repeat(900)}`, { old_string: 'needle', new_string: 'thr\u202eead' })
    expect(detail).toContain('needle')
    expect(detail).toContain('thr?ead')
    expect(Math.max(...detail.split('\n').map((line) => line.length))).toBeLessThan(130)
  })
})

describe('calls that can not be run', () => {
  it('says so when the arguments were cut off, whatever the tool', async () => {
    for (const name of ['edit_file', 'grep_files']) {
      await expect(run(name, { _raw: '{"path": "a.t' })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
        message: expect.stringContaining(`The arguments of ${name} were not valid JSON, or were cut off`)
      })
    }
  })

  it('asks for a path inside the workspace when given a full one', async () => {
    write('one')
    for (const path of [join(root, 'a.txt'), 'C:\\Users\\a.txt', '/home/a.txt', '\\\\server\\a.txt', '~/a.txt']) {
      await expect(run('edit_file', { path, old_string: 'one', new_string: 'two' })).rejects.toMatchObject({
        code: 'PATH_TRAVERSAL',
        message: expect.stringContaining('relative to the workspace folder')
      })
    }
    await expect(run('edit_file', { path: '../a.txt', old_string: 'one', new_string: 'two' })).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' })
    expect(read()).toBe('one')
  })
})

describe('grep_files', () => {
  it('takes null for the optional numbers, and names files with more matches', async () => {
    write('needle\n'.repeat(40))
    expect(await run('grep_files', { pattern: 'needle', max_results: null, context_chars: null }))
      .toMatchObject({ count: 30, truncated: true, files_with_more_matches: ['a.txt'] })
  })
})
