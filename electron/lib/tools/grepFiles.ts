import { registerTool } from './registry'
import { toolDialog } from './toolDialog'
import { GREP_MAX_PER_FILE } from '../../services/grep'
import {
  numberArg,
  optionalStringArg,
  requireObjectArgs,
  requireStringArg
} from './args'

registerTool({
  definition: {
    type: 'function',
    function: {
      name: 'grep_files',
      description: 'Search file contents in the workspace for a literal substring or regex. Returns matching file paths with line numbers and the matching line text. Respects .gitignore and skips binary files, dotfiles, and files over 2 MB. Returns at most max_results matches, and at most 30 per file; if the result has truncated: true there may be more, so narrow your pattern or path (files_with_more_matches lists files past their 30). Long lines are shown as a window around the match (see context_chars). Regex mode uses JavaScript syntax: use case_sensitive: false rather than inline flags like (?i). A regex that runs too long is stopped with a TIMEOUT error. In Strict Mode the user is asked first; if they decline, the result is an error with code USER_DENIED.',
      parameters: {
        type: 'object',
        properties: {
          pattern: {
            type: 'string',
            description: 'Text or regex to search for'
          },
          is_regex: {
            type: 'boolean',
            description: 'Treat pattern as a JS regular expression. Default false (literal substring).'
          },
          case_sensitive: {
            type: 'boolean',
            description: 'Match case exactly. Default true.'
          },
          path: {
            type: 'string',
            description: 'Optional relative subdirectory to restrict the search. Omit to search the whole workspace.'
          },
          glob: {
            type: 'string',
            description: 'Optional filename glob filter (e.g. "*.ts", "**/test/*.py"). Supports * and ?.'
          },
          max_results: {
            type: 'number',
            description: 'Cap on total matches returned (1-1000, default 200).'
          },
          context_chars: {
            type: 'number',
            description: 'For long lines, how many characters to show on each side of the match (20-1000, default 200). Short lines are always shown whole.'
          }
        },
        required: ['pattern']
      }
    }
  },
  // Strict Mode asks before each read, and questions come one at a time.
  parallel: { aloneInStrictMode: true },
  execute: async (args, { win, workspace, signal }) => {
    const input = requireObjectArgs(args, 'grep_files')
    const pattern = requireStringArg(input, 'pattern', 'grep_files', { trim: false, allowEmpty: false })
    const path = optionalStringArg(input, 'path', 'grep_files')
    const glob = optionalStringArg(input, 'glob', 'grep_files')

    const isRegex = input.is_regex === true
    const caseSensitive = input.case_sensitive !== false
    const maxResults = input.max_results === undefined || input.max_results === null
      ? 200
      : numberArg(input, 'max_results', 'grep_files', { integer: true, min: 1, max: 1000 })
    const contextChars = input.context_chars === undefined || input.context_chars === null
      ? undefined
      : numberArg(input, 'context_chars', 'grep_files', { integer: true, min: 20, max: 1000 })

    await workspace.confirmSearch(toolDialog(win, signal), pattern, path)

    const { matches, truncated, cappedFiles } = await workspace.searchFiles({
      pattern,
      isRegex,
      caseSensitive,
      path,
      glob,
      maxResults,
      contextChars
    })

    return {
      pattern,
      count: matches.length,
      truncated,
      ...(cappedFiles.length > 0
        ? {
            files_with_more_matches: cappedFiles,
            note: `Only the first ${GREP_MAX_PER_FILE} matches of each file are shown.`
          }
        : {}),
      matches
    }
  }
})
