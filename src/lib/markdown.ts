import { marked } from 'marked'
import DOMPurify, { type DOMPurify as DOMPurifyInstance } from 'dompurify'
import type { MouseEvent } from 'react'
import { mathExtension } from './markdownMath'
import { fenceLanguage, highlightCode } from './codeHighlight'

// Lucide's Copy and Check icons as markup, since code blocks are rendered from an
// HTML string. CSS shows one at a time based on the button's data-copied flag.
const ICON_ATTRS = 'xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'
const COPY_ICON = `<svg class="code-copy-icon" ${ICON_ATTRS}><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`
const CHECK_ICON = `<svg class="code-copied-icon" ${ICON_ATTRS}><path d="M20 6 9 17l-5-5"/></svg>`

/**
 * A code block with a copy button; `copyCodeOnClick` on an ancestor handles the
 * button. `info` is the fence's info string: a known language is highlighted,
 * and any language shows as a label. `streaming` marks a block whose closing
 * fence has not arrived yet in a reply still streaming in.
 */
export function codeBlockHtml(code: string, info?: string, streaming = false): string {
  const lang = fenceLanguage(info)
  const header = lang ? `<div class="code-block-header"><span class="code-lang">${lang.label}</span></div>` : ''
  const codeClass = lang?.classToken ? ` class="language-${lang.classToken}"` : ''
  return `<div class="code-block${lang ? ' has-lang' : ''}">`
    + header
    + `<button type="button" class="code-copy-btn" title="Copy code" aria-label="Copy code">${COPY_ICON}${CHECK_ICON}</button>`
    + `<pre><code${codeClass}>${highlightCode(code, lang?.grammar, streaming)}</code></pre>`
    + '</div>'
}

/** Whether a fenced code token's raw source ends with its closing fence. */
function fenceIsClosed(raw: string): boolean {
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1]
  if (!fence) return true // an indented block has no fence to wait for
  const closing = new RegExp(`\\n {0,3}${fence[0]}{${fence.length},}[ \\t]*\\n*$`)
  return closing.test(raw)
}

/** Set while renderMarkdown parses a reply that is still streaming in. */
let parsingStreamingReply = false

// GFM + line breaks; every code block gets a copy button.
marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    code({ text, lang, raw }) {
      return codeBlockHtml(text, lang, parsingStreamingReply && !fenceIsClosed(raw))
    }
  }
})

// LaTeX math ($...$, \(...\), $$...$$, \[...\], ```math) as MathML. Registered
// after the code renderer so its ```math check runs first and falls through.
marked.use(mathExtension)

// DOMPurify's defaults already allow MathML and inline styles. The one thing
// Temml writes that they drop is `form` on <mo> (prefix/postfix spacing), so
// it is allowed there and nowhere else: on HTML elements `form` links a
// button to a form.
//
// Raw HTML in a reply (which may repeat a web page) can't be allowed to look
// like the app: no style sheets, no form fields, nothing that opens on top of
// the window. index.css also clips each reply to its own box.
const SANITIZE_CONFIG = {
  ADD_ATTR: (attr: string, tag: string) => tag === 'mo' && attr === 'form',
  FORBID_TAGS: ['style', 'form', 'fieldset', 'textarea', 'select', 'option', 'optgroup', 'datalist', 'dialog'],
  FORBID_ATTR: ['popover', 'popovertarget', 'popovertargetaction']
}

// Classes kept outside and inside math: what this file, markdownMath.ts and
// Temml write. The app's own (Tailwind's `fixed`, daisyUI's `modal`) would
// otherwise work in a reply too.
const REPLY_CLASS = /^(?:code-(?:block|block-header|lang|copy-btn|copy-icon|copied-icon)|has-lang|math-(?:display|error))$/
const MATH_CLASS = /^(?:(?:tml|chr|wbk|ff|phasor|longdiv)-[a-z0-9-]+|mathcal|mathscr|menclose|upstrike|downstrike|sout|actuarial|circle-pad|textcircle|special-fraction)$/

function keepClasses(node: Element, allowed: RegExp): void {
  const written = node.getAttribute('class')
  if (written === null) return
  const kept = written.split(/\s+/).filter((name) => allowed.test(name)).join(' ')
  if (kept) node.setAttribute('class', kept)
  else node.removeAttribute('class')
}

/** Drops inline positioning, except how Temml overlaps symbols inside a formula. */
function dropPositioning(node: Element): void {
  const { style } = node as HTMLElement
  if (!style?.position) return
  const inFormula = !!node.parentElement?.closest('math')
  if (inFormula && (style.position === 'relative' || style.position === 'absolute')) return
  style.removeProperty('position')
}

/** A task list's checkbox and a code block's copy button; any other field or button goes. */
function isOwnControl(node: Element): boolean {
  return node.tagName === 'INPUT'
    ? node.getAttribute('type') === 'checkbox'
    : node.classList.contains('code-copy-btn') && !!node.parentElement?.classList.contains('code-block')
}

// Inside a code block's <pre><code>, only what the highlighter writes is kept:
// <span> elements whose classes are highlight.js token names. Any other element
// becomes its text, and every other attribute or class goes. The code itself
// is escaped before it gets here; this is the second line of defense.
const CODE_CLASS = /^language-[a-z0-9+#-]+$/
const TOKEN_CLASS = /^(?:hljs-[a-z0-9_-]+|[a-z]+_+|language-[a-z0-9+#-]+)$/

function inCodeBlock(node: Element): boolean {
  return !!node.parentElement?.closest('pre > code')
}

function keepOnlyClasses(node: Element, allowed: RegExp): void {
  const classes = (node.getAttribute('class') ?? '').split(/\s+/).filter((c) => allowed.test(c))
  for (const name of node.getAttributeNames()) node.removeAttribute(name)
  if (classes.length > 0) node.setAttribute('class', classes.join(' '))
}

let purifier: DOMPurifyInstance | undefined

/** A DOMPurify instance of its own, so its hooks touch no other sanitizing. */
function markdownPurifier(): DOMPurifyInstance {
  if (purifier) return purifier
  purifier = DOMPurify(window)
  purifier.addHook('uponSanitizeElement', (node, data) => {
    if (!(node instanceof Element) || data.tagName === 'span' || !inCodeBlock(node)) return
    node.replaceWith(node.ownerDocument.createTextNode(node.textContent ?? ''))
  })
  purifier.addHook('uponSanitizeElement', (node, data) => {
    if (!(node instanceof Element) || (data.tagName !== 'input' && data.tagName !== 'button') || isOwnControl(node)) return
    node.replaceWith(node.ownerDocument.createTextNode(node.textContent ?? ''))
  })
  purifier.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'INPUT') node.setAttribute('disabled', '')
    if (!inCodeBlock(node) && node.tagName !== 'CODE') keepClasses(node, node.closest('math') ? MATH_CLASS : REPLY_CLASS)
    dropPositioning(node)
    if (node.tagName === 'CODE' && node.parentElement?.tagName === 'PRE') keepOnlyClasses(node, CODE_CLASS)
    else if (node.tagName === 'SPAN' && inCodeBlock(node)) keepOnlyClasses(node, TOKEN_CLASS)
  })
  return purifier
}

export interface RenderOptions {
  /** The text is a reply still streaming in: its last, unclosed code block is highlighted lazily. */
  streaming?: boolean
}

/** Markdown to sanitized HTML. */
export function renderMarkdown(text: string, options: RenderOptions = {}): string {
  parsingStreamingReply = options.streaming ?? false
  let html: string
  try {
    html = marked.parse(text) as string
  } catch {
    // Thousands of nested quotes or lists overflow the parser: show the text as written.
    const plain = document.createElement('p')
    plain.textContent = text
    html = plain.outerHTML
  } finally {
    parsingStreamingReply = false
  }
  return markdownPurifier().sanitize(html, SANITIZE_CONFIG)
}

/** A code block on its own (a user message's), sanitized like rendered Markdown. */
export function renderCodeBlock(code: string, info?: string): string {
  return markdownPurifier().sanitize(codeBlockHtml(code, info), SANITIZE_CONFIG)
}

export interface TextPart {
  kind: 'text' | 'code'
  text: string
  /** A code part's fence info string, if it has one. */
  lang?: string
}

/**
 * Split plain text into prose and its top-level fenced code blocks (``` or ~~~),
 * for messages shown as plain text rather than rendered Markdown.
 */
export function splitFencedCode(text: string): TextPart[] {
  if (!text.includes('```') && !text.includes('~~~')) return [{ kind: 'text', text }]

  const parts: TextPart[] = []
  let prose = ''
  const flushProse = () => {
    const trimmed = prose.replace(/^\n+|\n+$/g, '')
    if (trimmed) parts.push({ kind: 'text', text: trimmed })
    prose = ''
  }

  for (const token of marked.lexer(text)) {
    if (token.type === 'code' && token.codeBlockStyle !== 'indented') {
      flushProse()
      parts.push(token.lang ? { kind: 'code', text: token.text, lang: token.lang } : { kind: 'code', text: token.text })
    } else {
      prose += token.raw
    }
  }
  flushProse()
  return parts
}

/** Delegated click handler for the copy buttons inside rendered code blocks. */
export function copyCodeOnClick(event: MouseEvent<HTMLElement>): void {
  const button = (event.target as Element).closest<HTMLButtonElement>('.code-copy-btn')
  const code = button?.closest('.code-block')?.querySelector('code')
  if (!button || !code) return

  navigator.clipboard.writeText(code.textContent ?? '').then(() => {
    button.dataset.copied = 'true'
    button.title = 'Copied!'
    setTimeout(() => {
      delete button.dataset.copied
      button.title = 'Copy code'
    }, 1500)
  }, () => {
    // Clipboard access can be denied by the environment/user permissions.
  })
}
