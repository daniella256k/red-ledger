import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import go from 'highlight.js/lib/languages/go'
import ini from 'highlight.js/lib/languages/ini'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import latex from 'highlight.js/lib/languages/latex'
import lua from 'highlight.js/lib/languages/lua'
import markdown from 'highlight.js/lib/languages/markdown'
import powershell from 'highlight.js/lib/languages/powershell'
import python from 'highlight.js/lib/languages/python'
import rust from 'highlight.js/lib/languages/rust'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'

// Syntax highlighting for fenced code, by highlight.js with a fixed set of
// grammars. Shared by the chat (src/lib/markdown.ts, which sanitizes the
// result) and write_pdf (electron/services/PdfRenderService.ts), so it
// touches no DOM. The output is the inside of a <code> element: escaped text
// and <span class="hljs-..."> tokens.
//
// A block with no language, or one not listed here, stays plain text: the
// highlighter's auto-detection guesses wrong too often on short snippets.

const GRAMMARS = {
  bash, c, cpp, csharp, css, diff, dockerfile, go, ini, java, javascript, json,
  latex, lua, markdown, powershell, python, rust, sql, typescript, xml, yaml
}
type Grammar = keyof typeof GRAMMARS

for (const [name, grammar] of Object.entries(GRAMMARS)) hljs.registerLanguage(name, grammar)

/** Fence word (lowercase) to grammar. Every grammar's own name also works. */
const ALIASES: Record<string, Grammar> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript',
  py: 'python', python3: 'python',
  sh: 'bash', zsh: 'bash', shell: 'bash', console: 'bash',
  ps1: 'powershell', ps: 'powershell', pwsh: 'powershell',
  yml: 'yaml',
  jsonc: 'json', json5: 'json',
  docker: 'dockerfile',
  md: 'markdown',
  rs: 'rust',
  golang: 'go',
  h: 'c',
  'c++': 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp',
  cs: 'csharp', 'c#': 'csharp',
  toml: 'ini', cfg: 'ini', conf: 'ini',
  patch: 'diff',
  html: 'xml', htm: 'xml', svg: 'xml', xhtml: 'xml',
  tex: 'latex'
}

/** Short fence words shown by their full name; any other word is its own label. */
const LABELS: Record<string, string> = {
  ts: 'typescript', js: 'javascript', py: 'python', sh: 'bash', ps1: 'powershell',
  ps: 'powershell', pwsh: 'powershell', yml: 'yaml', md: 'markdown', rs: 'rust',
  cs: 'csharp', 'c#': 'csharp', 'c++': 'cpp', tex: 'latex'
}

/** Longest label shown; longer fence words are cut. */
export const LABEL_MAX_CHARS = 24

/** Blocks over either limit stay plain, so the chat stays responsive. */
export const HIGHLIGHT_MAX_CHARS = 100_000
export const HIGHLIGHT_MAX_LINES = 3_000

/** How often a block still streaming in is highlighted again, at most. */
export const OPEN_BLOCK_INTERVAL_MS = 150

const ESCAPE_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch])
}

export interface FenceLanguage {
  /** Text for the block's label, HTML-escaped and at most LABEL_MAX_CHARS long. */
  label: string
  /** For the language-* class: only a-z, 0-9, +, # and -. Empty if nothing is left. */
  classToken: string
  /** The grammar to highlight with, if the language is known. */
  grammar?: Grammar
}

/**
 * The language of a fence's info string (its first word), made safe to show:
 * undefined if there is none.
 */
export function fenceLanguage(info: string | undefined): FenceLanguage | undefined {
  const word = (info ?? '').trim().split(/\s/, 1)[0].toLowerCase().slice(0, LABEL_MAX_CHARS)
  if (!word) return undefined
  const grammar = word in GRAMMARS ? word as Grammar : ALIASES[word]
  return {
    label: escapeHtml(LABELS[word] ?? word),
    classToken: word.replace(/[^a-z0-9+#-]/g, ''),
    grammar
  }
}

function overLimit(code: string): boolean {
  if (code.length > HIGHLIGHT_MAX_CHARS) return true
  let lines = 1
  for (let i = code.indexOf('\n'); i !== -1; i = code.indexOf('\n', i + 1)) {
    if (++lines > HIGHLIGHT_MAX_LINES) return true
  }
  return false
}

function runHighlighter(code: string, grammar: Grammar): string {
  // ignoreIllegals: half-streamed or slightly invalid code still highlights
  // instead of failing back to plain text.
  return hljs.highlight(code, { language: grammar, ignoreIllegals: true }).value
}

// ─── Finished blocks: cached by (grammar, code) ─────────────────────────────

const CACHE_LIMIT = 300
/** Total cached HTML, in characters; the oldest entries go first past it. */
const CACHE_BUDGET_CHARS = 4_000_000
const cache = new Map<string, string>()
let cachedChars = 0

function highlightCached(code: string, grammar: Grammar): string {
  const key = `${grammar}\0${code}`
  const hit = cache.get(key)
  if (hit !== undefined) {
    // Most recently used last, so eviction drops the stalest.
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }

  const html = runHighlighter(code, grammar)
  cache.set(key, html)
  cachedChars += html.length
  while (cache.size > CACHE_LIMIT || (cachedChars > CACHE_BUDGET_CHARS && cache.size > 1)) {
    const oldest = cache.keys().next().value!
    cachedChars -= cache.get(oldest)!.length
    cache.delete(oldest)
  }
  return html
}

// ─── The block still streaming in ───────────────────────────────────────────
//
// Its complete lines are highlighted at most every OPEN_BLOCK_INTERVAL_MS;
// in between, the last result is reused and whatever came after it is added
// as plain text. When the block closes, the full highlight differs from what
// was shown only in its last lines, so nothing visibly flickers. One reply
// streams at a time, so one slot is enough.

let open: { grammar: Grammar; prefix: string; html: string; at: number } | undefined

function highlightOpen(code: string, grammar: Grammar): string {
  const now = Date.now()
  if (open && open.grammar === grammar && code.startsWith(open.prefix)) {
    const committed = code.slice(0, code.lastIndexOf('\n') + 1)
    if (committed.length === open.prefix.length || now - open.at < OPEN_BLOCK_INTERVAL_MS) {
      return open.html + escapeHtml(code.slice(open.prefix.length))
    }
  }

  const prefix = code.slice(0, code.lastIndexOf('\n') + 1)
  const html = prefix ? runHighlighter(prefix, grammar) : ''
  open = { grammar, prefix, html, at: now }
  return html + escapeHtml(code.slice(prefix.length))
}

/**
 * The inside of a code block's <code> element. `streaming` marks a block
 * whose closing fence has not arrived yet in a reply still streaming in.
 */
export function highlightCode(code: string, grammar: Grammar | undefined, streaming = false): string {
  if (!grammar || overLimit(code)) return escapeHtml(code)
  return streaming ? highlightOpen(code, grammar) : highlightCached(code, grammar)
}

/** For tests. */
export function resetHighlightCache(): void {
  cache.clear()
  cachedChars = 0
  open = undefined
}

/** For tests. */
export function highlightCacheSize(): number {
  return cache.size
}

export { hljs }
