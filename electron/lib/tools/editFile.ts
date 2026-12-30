import { registerTool } from './registry'
import { toolDialog } from './toolDialog'
import { requireObjectArgs, requireStringArg } from './args'

/** Where `text` occurs in `content`, overlaps included; two are enough to tell it isn't unique. */
function findMatches(content: string, text: string): number[] {
  const first = content.indexOf(text)
  if (first === -1) return []
  const second = content.indexOf(text, first + 1)
  return second === -1 ? [first] : [first, second]
}

const withLf = (text: string) => text.replace(/\r\n/g, '\n')

/** The offset in `content` of an offset in withLf(content). */
function originalOffset(content: string, lfOffset: number): number {
  let removed = 0
  for (let at = content.indexOf('\r\n'); at !== -1 && at - removed < lfOffset; at = content.indexOf('\r\n', at + 2)) {
    removed += 1
  }
  return lfOffset + removed
}

/** Whether most of a text's line breaks are Windows ones. */
function usesCrlf(content: string): boolean {
  const crlf = content.split('\r\n').length - 1
  return crlf > (content.split('\n').length - 1) - crlf
}

/**
 * Where old_string is: exactly as given, or with the file's own line breaks,
 * since read_file shows a range of lines without their CRs.
 */
function locate(content: string, oldString: string): { matches: number; start: number; end: number } {
  if (oldString.includes('\r') || !content.includes('\r\n')) {
    const exact = findMatches(content, oldString)
    if (exact.length > 0) return { matches: exact.length, start: exact[0], end: exact[0] + oldString.length }
  }
  const wanted = withLf(oldString)
  const found = findMatches(withLf(content), wanted)
  if (found.length === 0) return { matches: 0, start: -1, end: -1 }
  return {
    matches: found.length,
    start: originalOffset(content, found[0]),
    end: originalOffset(content, found[0] + wanted.length)
  }
}

registerTool({
  definition: {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Perform an exact-match string replacement in an existing file. Searches for old_string as a literal substring and replaces it with new_string. Fails if the string is not found or appears more than once; provide more surrounding context to disambiguate. Use this to iteratively refine a file without rewriting the whole thing. In Strict Mode the user is asked first; if they decline, the result is an error with code USER_DENIED.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path to the file within the workspace'
          },
          old_string: {
            type: 'string',
            description: 'Exact literal string to find and replace. Must match character-for-character including whitespace (line breaks match either style, and the file keeps its own). Must be unique within the file.'
          },
          new_string: {
            type: 'string',
            description: 'Replacement string to substitute in place of old_string. May be empty to delete the matched region.'
          }
        },
        required: ['path', 'old_string', 'new_string']
      }
    }
  },
  execute: async (args, { win, workspace, signal }) => {
    const input = requireObjectArgs(args, 'edit_file')
    const path = requireStringArg(input, 'path', 'edit_file')
    const oldString = requireStringArg(input, 'old_string', 'edit_file', {
      trim: false,
      allowEmpty: false
    })
    const newString = requireStringArg(input, 'new_string', 'edit_file', {
      trim: false,
      allowEmpty: true
    })

    if (oldString === newString) {
      return {
        error: 'old_string and new_string are identical, so there is no change to apply.',
        path
      }
    }

    const adapter = toolDialog(win, signal)

    // Read without a prompt: edit_file is one logical operation, so we only
    // want to prompt once (in editFile) when strict mode is on, not twice.
    const content = workspace.readTextForEdit(path)

    const { matches, start, end } = locate(content, oldString)
    if (matches === 0) {
      return {
        error: `old_string not found in "${path}". The file content may differ from what you expected; re-read the file before retrying.`,
        path
      }
    }

    if (matches > 1) {
      return {
        error: `old_string matches multiple locations in "${path}". Include more surrounding context so it uniquely identifies the target region.`,
        path
      }
    }

    // New lines get the line breaks the file already uses.
    const replacement = usesCrlf(content) ? withLf(newString).replace(/\n/g, '\r\n') : newString
    const updated = content.slice(0, start) + replacement + content.slice(end)
    if (updated === content) {
      return { error: `That edit changes nothing: "${path}" keeps its own line breaks.`, path }
    }
    await workspace.editFile(adapter, path, updated, content)

    return { success: true, path }
  }
})
