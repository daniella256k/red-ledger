import { registerTool } from './registry'
import { toolDialog } from './toolDialog'
import { requireObjectArgs, requireStringArg, withKnownNames } from './args'
import { PathJailError } from '../../services/pathJail'
import { applyReplacements, editedLines, explainMiss, planEdit, type EditPlan } from './editMatch'

/** What other apps' edit tools call these; models trained on those mix them up. */
const OTHER_NAMES = {
  path: ['file_path', 'filePath'],
  old_string: ['old_str', 'oldString', 'old_text', 'oldText'],
  new_string: ['new_str', 'newString', 'new_text', 'newText'],
  replace_all: ['replaceAll', 'allow_multiple']
}

const MAX_LISTED_LINES = 10

function listLines(lines: number[]): string {
  const listed = [...new Set(lines)]
  const more = listed.length - MAX_LISTED_LINES
  return `line${listed.length === 1 ? '' : 's'} ${listed.slice(0, MAX_LISTED_LINES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/**
 * Why nothing was edited, and what would work. The app log keeps `error`, so
 * the file's own text only goes in the other fields, and not at all when the
 * user wants to be asked before the model reads a file.
 */
function explainFailure(
  plan: Extract<EditPlan, { ok: false }>,
  path: string,
  content: string,
  oldString: string,
  newString: string,
  showText: boolean
): Record<string, unknown> {
  if (plan.reason === 'numbered') {
    return {
      error: `new_string starts with line numbers ("${plan.line} | "), which are not part of "${path}". Nothing was changed; send it again without them.`,
      path
    }
  }
  if (plan.reason === 'several') {
    const where = `${plan.lines.length} places in "${path}" (${listLines(plan.lines)})`
    return {
      error: plan.loose
        ? `old_string is not in the file exactly as written, and apart from quotes, dashes and spaces it matches ${where}. Copy the file's exact text, with enough of the lines around it to match one place.`
        : `old_string matches ${where}. Include more of the lines around the one you mean, or set replace_all to true to change them all.`,
      path
    }
  }

  const { doneAt, escaped, closest } = explainMiss(content, oldString, newString)
  const parts = [`old_string was not found in "${path}", so nothing was changed.`]
  if (doneAt !== undefined) parts.push(`new_string is already there, at line ${doneAt}: this edit may already be done.`)
  if (escaped) parts.push('old_string has escapes such as \\n written out as text: use real line breaks and quotes.')
  if (closest) {
    const { firstLine, lastLine, difference } = closest
    const oneLine = firstLine === lastLine
    const where = oneLine ? `line ${firstLine}` : `lines ${firstLine}-${lastLine}`
    const how = !difference ? ''
      : difference.spacingOnly ? `${oneLine ? ', which' : `, where line ${difference.line}`} differs only in spaces or tabs`
        : oneLine ? '' : `, where line ${difference.line} is the first to differ`
    parts.push(`The most similar text is at ${where}${how}.`)
    parts.push(`${doneAt !== undefined ? 'If it still needs the edit, ' : 'To edit it, '}${
      showText ? 'copy the exact text from closest_lines, without the line numbers.' : 'read it and copy its exact text.'}`)
  } else if (doneAt === undefined && !escaped) {
    parts.push('Nothing in the file is much like it: check the path, or read the file first.')
  }
  return {
    error: parts.join(' '),
    path,
    ...(closest && showText
      ? {
          closest_lines: closest.lines,
          ...(closest.difference
            ? { first_difference: { line: closest.difference.line, file: closest.difference.file, old_string: closest.difference.old_string } }
            : {})
        }
      : {})
  }
}

/** Says how to put right a call that can't be run at all. */
function checkInput(input: Record<string, unknown>): void {
  const refuse = (message: string): never => {
    throw new PathJailError('INVALID_INPUT', message)
  }
  // Arguments that don't parse arrive as { _raw } (see the OpenAI provider).
  if (typeof input._raw === 'string') refuse('The arguments of edit_file were not valid JSON, or were cut off, so nothing was changed. Send the call again; for a long edit, make several smaller ones.')
  if (Array.isArray(input.edits)) refuse('edit_file makes one edit per call: send path, old_string and new_string, and call it again for each other edit.')
  if (input.old_string === '') refuse('old_string is empty. To add text, use a line next to it as old_string and repeat that line in new_string, or use append_file; to fill an empty file, use write_file.')
  if (input.new_string === undefined && typeof input.old_string === 'string') refuse('edit_file requires a "new_string" string argument. To delete old_string, set new_string to "".')
}

registerTool({
  definition: {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Edit a text file by replacing old_string with new_string. old_string must be text from the file, with its exact indentation, and must match one place: include a few lines around it if needed, or set replace_all to change every match. '
        + 'Leave out the "N | " line numbers read_file shows. The result shows the edited lines, so there is no need to read the file again. If nothing matches, the error shows the most similar lines. '
        + 'In Strict Mode the user is asked first; if they decline, the result is an error with code USER_DENIED.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative path to the file within the workspace'
          },
          old_string: {
            type: 'string',
            description: 'The text to replace, copied from the file'
          },
          new_string: {
            type: 'string',
            description: 'The text to put in its place; "" deletes old_string'
          },
          replace_all: {
            type: 'boolean',
            description: 'Replace every match instead of exactly one. Default false.'
          }
        },
        required: ['path', 'old_string', 'new_string']
      }
    }
  },
  execute: async (args, { win, workspace, signal }) => {
    const input = withKnownNames(requireObjectArgs(args, 'edit_file'), OTHER_NAMES)
    checkInput(input)
    const path = requireStringArg(input, 'path', 'edit_file')
    const oldString = requireStringArg(input, 'old_string', 'edit_file', {
      trim: false,
      allowEmpty: false
    })
    // Never taken as "" when missing: a call that was cut off would delete the text.
    const newString = requireStringArg(input, 'new_string', 'edit_file', {
      trim: false,
      allowEmpty: true
    })
    const replaceAll = input.replace_all === true || input.replace_all === 'true'

    if (oldString === newString) {
      return {
        error: 'old_string and new_string are identical, so there is no change to apply.',
        path
      }
    }

    const adapter = toolDialog(win, signal)
    const showText = !workspace.asksBeforeReading()

    // Read without a prompt: edit_file is one logical operation, so we only
    // want to prompt once (in editFile) when strict mode is on, not twice.
    const content = workspace.readTextForEdit(path)
    const plan = planEdit(content, oldString, newString, replaceAll)
    if (!plan.ok) return explainFailure(plan, path, content, oldString, newString, showText)

    const updated = applyReplacements(content, plan.replacements)
    if (updated === content) {
      return { error: `That edit changes nothing: "${path}" already reads that way, and keeps its own line breaks.`, path }
    }
    await workspace.editFile(adapter, path, updated, content)

    const { lines, notShown } = editedLines(updated, plan.replacements)
    return {
      success: true,
      path,
      replacements: plan.places,
      ...(plan.loose
        ? { note: 'old_string differed from the file in quotes, dashes, spaces, outer line breaks or line numbers. The one place that fits was edited, and text you did not change was kept as it was.' }
        : {}),
      ...(showText ? { edited_lines: lines, ...(notShown > 0 ? { edited_lines_not_shown: notShown } : {}) } : {})
    }
  }
})
