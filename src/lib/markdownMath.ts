import temml from 'temml'
import type { MarkedExtension, Tokens } from 'marked'

// LaTeX math for marked, rendered to MathML by Temml. Shared by the chat
// (src/lib/markdown.ts, which sanitizes the result) and write_pdf
// (electron/services/PdfRenderService.ts), so it touches no DOM.
//
// Math is taken out by tokenizers before marked's own inline rules run, so
// Markdown never sees its backslashes, underscores or asterisks.
//
//   Inline:  $...$  \(...\)        Display: $$...$$  \[...\]  ```math fences
//
// A single $ follows Pandoc's rule, so currency stays text: the opening $ must
// be followed by a non-space, and the next unescaped $ must follow a non-space
// and not be followed by a digit, or there is no math at all. \$ is a dollar.
// An unclosed $$, \( or \[ (a reply still streaming) shows exactly as typed,
// up to the end of its paragraph, until its closing delimiter arrives.

const ESCAPE_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch])
}

// ─── Rendering ──────────────────────────────────────────────────────────────

const CACHE_LIMIT = 500
type Rendered = { html: string } | { error: string }
const cache = new Map<string, Rendered>()

function renderCached(source: string, display: boolean): Rendered {
  const key = (display ? 'D' : 'I') + source
  const hit = cache.get(key)
  if (hit) return hit

  let result: Rendered
  try {
    // trust: false (the default, stated here on purpose) keeps out \href, \url
    // and \includegraphics. annotate stays off: DOMPurify strips <annotation>
    // but keeps its text, which would show the source twice.
    result = { html: temml.renderToString(source, { displayMode: display, throwOnError: true, trust: false, annotate: false }) }
  } catch (err) {
    result = { error: err instanceof Error ? err.message : String(err) }
  }

  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!)
  cache.set(key, result)
  return result
}

/**
 * One math expression as HTML. `raw` is what was written, delimiters included:
 * invalid LaTeX shows it, styled as an error, with the message as a tooltip.
 */
export function renderMath(source: string, display: boolean, raw: string, block = false): string {
  const rendered = renderCached(source, display)
  const tag = block ? 'div' : 'span'
  if ('error' in rendered) {
    return `<${tag} class="math-error" title="${escapeHtml(rendered.error)}">${escapeHtml(raw)}</${tag}>`
  }
  return display ? `<${tag} class="math-display">${rendered.html}</${tag}>` : rendered.html
}

/** For tests. */
export function mathCacheSize(): number {
  return cache.size
}

// ─── Scanning ───────────────────────────────────────────────────────────────

export interface MathMatch {
  /** Length of the source consumed, delimiters included. */
  length: number
  /** The TeX between the delimiters. */
  tex: string
  display: boolean
  /** No closing delimiter: shown as plain text until it arrives. */
  pending: boolean
}

/** Index of the next `closer` at or after `from`, skipping backslash escapes; -1 if none. */
function findCloser(src: string, from: number, closer: string): number {
  for (let i = from; i < src.length; i++) {
    if (src.startsWith(closer, i)) return i
    if (src[i] === '\\') i++
  }
  return -1
}

/** Math starting at `src[at]`, or null. Within one paragraph's inline text. */
export function matchInlineMath(src: string, at = 0): MathMatch | null {
  const ch = src[at]
  if (ch === '\\') {
    const next = src[at + 1]
    if (next !== '(' && next !== '[') return null
    const closer = next === '(' ? '\\)' : '\\]'
    const end = findCloser(src, at + 2, closer)
    if (end < 0) return { length: src.length - at, tex: '', display: next === '[', pending: true }
    const tex = src.slice(at + 2, end)
    if (!tex.trim()) return null
    return { length: end + 2 - at, tex, display: next === '[', pending: false }
  }

  if (ch !== '$') return null

  if (src[at + 1] === '$') {
    const end = findCloser(src, at + 2, '$$')
    if (end < 0) {
      // "$$" with nothing after it yet: keep it as text, not an empty pending run.
      if (at + 2 >= src.length) return null
      return { length: src.length - at, tex: '', display: true, pending: true }
    }
    const tex = src.slice(at + 2, end)
    if (!tex.trim()) return null
    return { length: end + 2 - at, tex, display: true, pending: false }
  }

  // Pandoc's rule for a single $.
  if (at + 1 >= src.length || /\s/.test(src[at + 1])) return null
  const end = findCloser(src, at + 1, '$')
  if (end < 0) return null
  if (/\s/.test(src[end - 1])) return null
  if (/[0-9]/.test(src[end + 1] ?? '')) return null
  return { length: end + 1 - at, tex: src.slice(at + 1, end), display: false, pending: false }
}

/** Display math on its own lines, starting at `src[0]` ($$ or \[ at the start of a line). */
export function matchBlockMath(src: string): MathMatch | null {
  const open = /^ {0,3}(\$\$|\\\[)/.exec(src)
  if (!open) return null
  const closer = open[1] === '$$' ? '$$' : '\\]'
  const from = open[0].length
  // Display math never spans a blank line: a stray opener can't swallow the reply.
  const blank = /\n[ \t]*\n/.exec(src.slice(from))
  const limit = blank ? from + blank.index : src.length
  const end = findCloser(src.slice(0, limit), from, closer)

  if (end < 0) {
    // Unclosed before a blank line: not a block. The inline rule shows it as
    // typed up to the end of its paragraph.
    if (blank) return null
    // Unclosed at the end of the reply (still streaming): all of it as typed,
    // line breaks kept, so a "- " or "# " line inside it doesn't turn into Markdown.
    return { length: src.length, tex: '', display: true, pending: true }
  }

  const after = /^[ \t]*(?:\n+|$)/.exec(src.slice(end + closer.length))
  if (!after) return null // text follows on the closing line: leave it to the inline rule
  const tex = src.slice(from, end)
  if (!tex.trim()) return null
  return { length: end + closer.length + after[0].length, tex, display: true, pending: false }
}

/**
 * Hide math from marked's emphasis pairing: `*see $a*b$*` must not close the
 * emphasis inside the math. Mirrors the inline tokenizer's walk, skipping
 * backslash escapes and code spans the way marked does.
 */
export function maskMath(src: string): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    if (ch === '`') {
      const run = /^`+/.exec(src.slice(i))![0]
      // Only a backtick run of exactly the same length closes a code span.
      const closing = new RegExp(`(?<!\`)${run}(?!\`)`, 'g')
      closing.lastIndex = i + run.length
      const end = closing.exec(src)
      const stop = end ? end.index + run.length : i + run.length
      out += src.slice(i, stop)
      i = stop
      continue
    }
    if (ch === '$' || (ch === '\\' && (src[i + 1] === '(' || src[i + 1] === '['))) {
      const math = matchInlineMath(src, i)
      if (math) {
        out += src[i] + 'a'.repeat(math.length - 1)
        i += math.length
        continue
      }
    }
    if (ch === '\\') {
      out += src.slice(i, i + 2)
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

// ─── The marked extension ───────────────────────────────────────────────────

interface MathToken extends Tokens.Generic {
  type: 'math' | 'mathBlock'
  raw: string
  tex: string
  display: boolean
  pending: boolean
}

function toToken(type: MathToken['type'], src: string, match: MathMatch): MathToken {
  return { type, raw: src.slice(0, match.length), tex: match.tex, display: match.display, pending: match.pending }
}

function renderToken(token: MathToken, block: boolean): string {
  if (token.pending) {
    const text = escapeHtml(token.raw.replace(/\n+$/, ''))
    return block ? `<p>${text.replace(/\n/g, '<br>')}</p>\n` : text
  }
  const raw = token.raw.replace(/\s+$/, '')
  return renderMath(token.tex, token.display, raw, block) + (block ? '\n' : '')
}

/** Whether a fenced code block's source ends with its closing fence. */
export function fenceIsClosed(raw: string): boolean {
  const open = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1]
  if (!open) return false
  const lines = raw.replace(/\n+$/, '').split('\n')
  if (lines.length < 2) return false
  const last = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[lines.length - 1])?.[1]
  return !!last && last[0] === open[0] && last.length >= open.length
}

/** Math for marked: register with `marked.use(mathExtension)` or `new Marked(..., mathExtension)`. */
export const mathExtension: MarkedExtension = {
  extensions: [
    {
      name: 'mathBlock',
      level: 'block',
      start(src: string) {
        return /^ {0,3}(?:\$\$|\\\[)/m.exec(src)?.index
      },
      tokenizer(src: string) {
        const match = matchBlockMath(src)
        return match ? toToken('mathBlock', src, match) : undefined
      },
      renderer(token) {
        return renderToken(token as MathToken, true)
      }
    },
    {
      name: 'math',
      level: 'inline',
      start(src: string) {
        return /\\?\$|\\[([]/.exec(src)?.index
      },
      tokenizer(src: string) {
        const match = matchInlineMath(src)
        return match ? toToken('math', src, match) : undefined
      },
      renderer(token) {
        return renderToken(token as MathToken, false)
      }
    }
  ],
  hooks: {
    emStrongMask: maskMath
  },
  renderer: {
    // ```math is display math, as on GitHub. Every other fence, ```latex
    // included, stays code: returning false falls through to the next renderer.
    code({ text, lang, raw }) {
      if ((lang ?? '').match(/^\S*/)?.[0].toLowerCase() !== 'math') return false
      // marked runs an unclosed fence to the end of the reply. While it streams,
      // it stays a code block: half an expression would flash an error.
      if (!fenceIsClosed(raw)) return false
      return renderMath(text, true, text, true) + '\n'
    }
  }
}
