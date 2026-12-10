import { BrowserWindow } from 'electron'
import { Marked } from 'marked'
import temmlCss from 'temml/dist/Temml-Local.css?raw'
import { mathExtension } from '../../src/lib/markdownMath'
import { fenceLanguage, highlightCode, loadGrammarsFor } from '../../src/lib/codeHighlight'
import { blockNavigation, offlineSession } from './offlineSession'

interface RenderMarkdownPdfOptions {
  title?: string
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Link targets a PDF may carry: web and mail only, never file: or javascript:. */
const PDF_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:'])

export function isPdfLinkAllowed(href: string): boolean {
  try {
    return PDF_LINK_PROTOCOLS.has(new URL(href).protocol)
  } catch {
    // Relative or malformed: there is nothing for it to point at in a PDF.
    return false
  }
}

// Raw HTML in the Markdown is dropped; LaTeX math renders as MathML and code
// is highlighted, as in the chat. The highlighter escapes the code itself.
// A link to anywhere else than the web or mail keeps only its text.
const pdfMarked = new Marked(
  {
    gfm: true,
    breaks: true,
    renderer: {
      html: () => '',
      link({ href, tokens }) {
        if (isPdfLinkAllowed(href)) return false
        return this.parser.parseInline(tokens)
      },
      code({ text, lang }) {
        const language = fenceLanguage(lang)
        const codeClass = language?.classToken ? ` class="language-${language.classToken}"` : ''
        return `<pre><code${codeClass}>${highlightCode(text, language?.grammar)}</code></pre>\n`
      }
    }
  },
  mathExtension
)

// The chat's light-theme token colors (src/styles/index.css).
const CODE_CSS = `
    .hljs-keyword, .hljs-selector-tag, .hljs-doctag, .hljs-template-tag, .hljs-name, .hljs-meta .hljs-keyword { color: #B3141B; }
    .hljs-string, .hljs-regexp, .hljs-symbol, .hljs-char, .hljs-meta .hljs-string { color: #4A6622; }
    .hljs-number, .hljs-literal, .hljs-bullet { color: #8B4513; }
    .hljs-title, .hljs-section, .hljs-built_in, .hljs-type, .hljs-selector-id, .hljs-selector-class { color: #2F5D73; }
    .hljs-attr, .hljs-attribute, .hljs-property, .hljs-variable, .hljs-template-variable, .hljs-selector-attr, .hljs-selector-pseudo { color: #76407F; }
    .hljs-comment, .hljs-quote { color: #6B655C; font-style: italic; }
    .hljs-meta { color: #5B6770; }
    .hljs-addition { color: #4A6622; background: #E8EEDD; }
    .hljs-deletion { color: #B3141B; background: #F7E2E0; }
    .hljs-emphasis { font-style: italic; }
    .hljs-strong { font-weight: 700; }
`

// The page's CSP allows no font loads, so Temml's one font (script letters,
// \mathscr) is left out; the system math font covers the rest.
const MATH_CSS = temmlCss.replace(/@font-face\s*\{[^}]*\}/g, '') + `
    .math-display {
      display: block;
      margin: 0.75em 0;
      page-break-inside: avoid;
    }

    .math-error {
      color: #b91c1c;
      font-family: "Consolas", "Courier New", monospace;
      font-size: 0.9em;
      white-space: pre-wrap;
    }
`

/** Markdown to the HTML body of a PDF, once every grammar its code needs has loaded. */
async function markdownToPdfHtml(markdown: string): Promise<string> {
  const tokens = pdfMarked.lexer(markdown)
  const grammars: (string | undefined)[] = []
  pdfMarked.walkTokens(tokens, (token) => {
    if (token.type === 'code') grammars.push(fenceLanguage(token.lang)?.grammar)
  })
  await loadGrammarsFor(grammars)
  return pdfMarked.parser(tokens)
}

function buildDocumentHtml(contentHtml: string, title: string): string {
  const escapedTitle = escapeHtml(title)
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src data:; style-src 'unsafe-inline';"
  />
  <title>${escapedTitle}</title>
  <style>
    @page {
      size: A4;
      margin: 24mm 18mm;
    }

    html, body {
      font-family: "Segoe UI", Helvetica, Arial, sans-serif;
      color: #1f2937;
      line-height: 1.5;
      font-size: 12pt;
    }

    h1, h2, h3, h4, h5, h6 {
      color: #111827;
      margin-top: 1.6em;
      margin-bottom: 0.5em;
      page-break-after: avoid;
    }

    p, ul, ol, blockquote, table, pre {
      margin: 0 0 1em 0;
    }

    code {
      background: #f3f4f6;
      padding: 0.1em 0.3em;
      border-radius: 4px;
      font-family: "Consolas", "Courier New", monospace;
      font-size: 0.95em;
    }

    pre code {
      display: block;
      padding: 0.8em;
      overflow-x: auto;
    }

    blockquote {
      border-left: 3px solid #d1d5db;
      padding-left: 1em;
      color: #4b5563;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.95em;
    }

    th, td {
      border: 1px solid #d1d5db;
      padding: 0.45em 0.6em;
      text-align: left;
      vertical-align: top;
    }

    th {
      background: #f3f4f6;
    }

    a {
      color: #1d4ed8;
      text-decoration: none;
    }
${MATH_CSS}
${CODE_CSS}
  </style>
</head>
<body>
${contentHtml}
</body>
</html>`
}

/**
 * Render markdown content to a PDF buffer using an offscreen BrowserWindow.
 */
export async function renderMarkdownToPdf(
  markdown: string,
  options: RenderMarkdownPdfOptions = {}
): Promise<Buffer> {
  const title = options.title?.trim() || 'Document'
  const markdownHtml = await markdownToPdfHtml(markdown)
  const documentHtml = buildDocumentHtml(markdownHtml, title)

  // The page needs no script, no network and no navigation. Raw HTML is
  // already dropped above; these guard the window should any ever get in.
  const renderWindow = new BrowserWindow({
    show: false,
    width: 816,
    height: 1056,
    webPreferences: {
      session: offlineSession(),
      javascript: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })

  try {
    blockNavigation(renderWindow.webContents)
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(documentHtml)}`
    await renderWindow.loadURL(dataUrl)
    return await renderWindow.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      preferCSSPageSize: true
    })
  } finally {
    if (!renderWindow.isDestroyed()) {
      renderWindow.destroy()
    }
  }
}
