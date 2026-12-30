import { resolve } from 'path'
import { existsSync, readFileSync } from 'fs'

/**
 * Gitignore parsing — pure utility.
 * No Electron imports. Directly testable.
 *
 * Matches the way git does (its wildmatch rules), without regular
 * expressions: a pattern git accepts can be an invalid regex, and one with
 * many wildcards can take a regex minutes.
 */

export interface GitignoreRule {
  /** Whether the pattern matches a path (relative to the workspace, with forward slashes). */
  matches: (relativePath: string) => boolean
  negation: boolean
  directoryOnly: boolean
}

/** Git ignores case where the file system does (its core.ignorecase default). */
const IGNORES_CASE = process.platform === 'win32' || process.platform === 'darwin'

type Token =
  | { type: 'char'; char: string }
  /** One character other than a slash that passes the test: ? and [classes]. */
  | { type: 'one'; test: (char: string) => boolean }
  /** `*`: any run of characters other than slashes. */
  | { type: 'star' }
  /** A leading or middle `**` with its slash: any number of folders, none included. */
  | { type: 'folders' }
  /** A trailing `**`: everything inside. */
  | { type: 'rest' }

const NAMED_CLASSES: Record<string, RegExp> = {
  alnum: /[A-Za-z0-9]/,
  alpha: /[A-Za-z]/,
  blank: /[ \t]/,
  // eslint-disable-next-line no-control-regex -- what [:cntrl:] means
  cntrl: /[\x00-\x1F\x7F]/,
  digit: /[0-9]/,
  graph: /[\x21-\x7E]/,
  lower: /[a-z]/,
  print: /[\x20-\x7E]/,
  punct: /[!-/:-@[-`{-~]/,
  space: /[ \t\n\r\f\v]/,
  upper: /[A-Z]/,
  xdigit: /[0-9A-Fa-f]/
}

/** The character class starting at `pattern[start]` ("["), or null when it is never closed or not valid. */
function parseClass(pattern: string, start: number, ignoreCase: boolean): { test: (char: string) => boolean; end: number } | null {
  const tests: Array<(char: string) => boolean> = []
  let i = start + 1
  const negated = pattern[i] === '!' || pattern[i] === '^'
  if (negated) i++

  // A "]" right at the start is an ordinary character.
  for (let first = true; first || pattern[i] !== ']'; first = false) {
    if (i >= pattern.length) return null
    if (pattern.startsWith('[:', i)) {
      const close = pattern.indexOf(':]', i + 2)
      if (close !== -1) {
        const named = NAMED_CLASSES[pattern.slice(i + 2, close)]
        if (!named) return null
        tests.push((char) => named.test(char))
        i = close + 2
        continue
      }
    }
    if (pattern[i] === '\\') i++
    const from = pattern[i]
    if (from === undefined) return null
    i++
    let to = from
    if (pattern[i] === '-' && pattern[i + 1] !== undefined && pattern[i + 1] !== ']') {
      i++
      if (pattern[i] === '\\') i++
      to = pattern[i]
      if (to === undefined) return null
      i++
    }
    tests.push((char) => char >= from && char <= to)
  }

  const inClass = (char: string) => tests.some((test) => test(char))
  const test = ignoreCase
    ? (char: string) => (inClass(char) || inClass(char.toLowerCase()) || inClass(char.toUpperCase())) !== negated
    : (char: string) => inClass(char) !== negated
  return { test, end: i + 1 }
}

/** The pattern's tokens, or null when it is one git never matches (an unclosed class, a lone "\" at the end). */
function parseGlob(pattern: string, ignoreCase: boolean): Token[] | null {
  const tokens: Token[] = []
  let i = 0
  while (i < pattern.length) {
    const char = pattern[i]
    if (char === '*') {
      let end = i
      while (pattern[end] === '*') end++
      const wholeSegment = end - i > 1 && (i === 0 || pattern[i - 1] === '/')
      if (wholeSegment && end === pattern.length) {
        tokens.push({ type: 'rest' })
      } else if (wholeSegment && pattern[end] === '/') {
        tokens.push({ type: 'folders' })
        end++
      } else {
        tokens.push({ type: 'star' })
      }
      i = end
    } else if (char === '?') {
      tokens.push({ type: 'one', test: () => true })
      i++
    } else if (char === '[') {
      const parsed = parseClass(pattern, i, ignoreCase)
      if (!parsed) return null
      tokens.push({ type: 'one', test: parsed.test })
      i = parsed.end
    } else {
      if (char === '\\') i++
      if (i >= pattern.length) return null
      tokens.push({ type: 'char', char: ignoreCase ? pattern[i].toLowerCase() : pattern[i] })
      i++
    }
  }
  return tokens
}

/**
 * Whether the tokens match the whole text. Follows every way to match at
 * once, so the time only grows with pattern length times text length.
 */
function matchTokens(tokens: Token[], text: string): boolean {
  // reached[i]: the text so far matches the tokens before i.
  let reached = new Uint8Array(tokens.length + 1)
  const reach = (states: Uint8Array, index: number) => {
    states[index] = 1
    const type = tokens[index]?.type
    if (type === 'star' || type === 'folders') reach(states, index + 1)
  }
  reach(reached, 0)

  for (let at = 0; at < text.length; at++) {
    const char = text[at]
    const next = new Uint8Array(tokens.length + 1)
    for (let i = 0; i < tokens.length; i++) {
      if (!reached[i]) continue
      const token = tokens[i]
      if (token.type === 'char') {
        if (token.char === char) reach(next, i + 1)
      } else if (token.type === 'one') {
        if (char !== '/' && token.test(char)) reach(next, i + 1)
      } else if (token.type === 'star') {
        if (char !== '/') reach(next, i)
      } else if (token.type === 'folders') {
        next[i] = 1
        if (char === '/') reach(next, i + 1)
      } else {
        next[i] = 1
        reach(next, i + 1)
      }
    }
    reached = next
  }
  return reached[tokens.length] === 1
}

/** A matcher for one .gitignore glob against a whole path (or name). */
export function gitignoreGlobMatcher(pattern: string, ignoreCase = IGNORES_CASE): (path: string) => boolean {
  const tokens = parseGlob(pattern, ignoreCase)
  if (!tokens) return () => false

  // Most patterns are plain names.
  if (tokens.every((token) => token.type === 'char')) {
    const literal = tokens.map((token) => token.char).join('')
    return (path) => (ignoreCase ? path.toLowerCase() : path) === literal
  }
  return (path) => matchTokens(tokens, ignoreCase ? path.toLowerCase() : path)
}

/** Drops spaces at the end of a line, except one kept with a backslash ("name\ "). */
function trimTrailingSpaces(line: string): string {
  let end = line.length
  while (end > 0 && line[end - 1] === ' ') {
    let backslashes = 0
    while (line[end - 2 - backslashes] === '\\') backslashes++
    if (backslashes % 2 === 1) break
    end--
  }
  return line.slice(0, end)
}

/**
 * Parse a .gitignore file and return an array of rules.
 */
export function parseGitignore(content: string): GitignoreRule[] {
  const rules: GitignoreRule[] = []

  for (let line of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    line = trimTrailingSpaces(line)

    // Skip empty lines and comments
    if (!line || line.startsWith('#')) continue

    let negation = false
    let directoryOnly = false

    // Handle negation
    if (line.startsWith('!')) {
      negation = true
      line = line.slice(1)
    }

    // Handle directory-only suffix
    if (line.endsWith('/')) {
      directoryOnly = true
      line = line.slice(0, -1)
    }

    if (!line) continue

    // If the pattern contains a slash (not trailing), it's relative to root
    // Otherwise it matches a name anywhere in the tree
    const anchored = line.includes('/')
    const matchesGlob = gitignoreGlobMatcher(line.startsWith('/') ? line.slice(1) : line)

    rules.push({
      matches: anchored
        ? matchesGlob
        : (relativePath) => matchesGlob(relativePath.slice(relativePath.lastIndexOf('/') + 1)),
      negation,
      directoryOnly
    })
  }

  return rules
}

/**
 * Load and parse the workspace .gitignore, returning parsed rules.
 * Returns an empty array if no .gitignore is found.
 */
export function loadGitignoreRules(workspaceRoot: string): GitignoreRule[] {
  const gitignorePath = resolve(workspaceRoot, '.gitignore')
  try {
    if (existsSync(gitignorePath)) {
      const content = readFileSync(gitignorePath, 'utf-8')
      return parseGitignore(content)
    }
  } catch {
    // Ignore read errors
  }
  return []
}

/**
 * Check if a relative path should be ignored according to gitignore rules.
 */
export function isIgnoredByGitignore(
  relativePath: string,
  isDirectory: boolean,
  rules: GitignoreRule[]
): boolean {
  // The last rule that matches decides.
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]
    // Directory-only rules only apply to directories
    if (rule.directoryOnly && !isDirectory) continue
    if (rule.matches(relativePath)) return !rule.negation
  }
  return false
}
