import { describe, expect, it, vi } from 'vitest'

const loadedUrls: string[] = []

// What the last render window was made with, and what happened to it in order.
const win = vi.hoisted(() => ({
  options: null as null | { webPreferences?: Record<string, unknown> },
  events: [] as string[],
  openHandler: null as null | ((details: { url: string }) => unknown),
  listeners: new Map<string, (event: { preventDefault(): void }) => void>(),
  session: { webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {} },
  partitions: [] as string[]
}))

vi.mock('electron', () => ({
  session: {
    fromPartition: (partition: string) => { win.partitions.push(partition); return win.session }
  },
  BrowserWindow: class {
    constructor(options: typeof win.options) {
      win.options = options
      win.events = []
      win.openHandler = null
      win.listeners.clear()
    }
    webContents = {
      printToPDF: async () => { win.events.push('print'); return Buffer.from('pdf') },
      setWindowOpenHandler: (handler: (details: { url: string }) => unknown) => {
        win.events.push('open-handler')
        win.openHandler = handler
      },
      on: (name: string, listener: (event: { preventDefault(): void }) => void) => {
        win.events.push(`on:${name}`)
        win.listeners.set(name, listener)
      }
    }
    async loadURL(url: string) { win.events.push('load'); loadedUrls.push(url) }
    isDestroyed() { return false }
    destroy() {}
  }
}))

const { isPdfLinkAllowed, renderMarkdownToPdf } = await import('../PdfRenderService')

async function renderedBody(markdown: string): Promise<string> {
  loadedUrls.length = 0
  await renderMarkdownToPdf(markdown, { title: 'Test' })
  const html = decodeURIComponent(loadedUrls[0].replace('data:text/html;charset=utf-8,', ''))
  return html.slice(html.indexOf('<body>') + '<body>'.length, html.indexOf('</body>')).trim()
}

const SAMPLE = `# Heading

Some **bold**, *italic* and \`code\`.
Next line after a single break.

- tight item
- item with nested list
  - nested one
  - nested two

1. first
2. second

- loose item one

- loose item two

- [ ] open task
- [x] done task

| Name | Value |
| --- | ---: |
| a | 1 |
| b | 2 |

> quoted text

\`\`\`ts
const x = 1
\`\`\`

<div onclick="alert(1)">raw html</div>

Trailing paragraph.


`

describe('renderMarkdownToPdf', () => {
  it('renders GFM markdown to stable HTML', async () => {
    expect(await renderedBody(SAMPLE)).toMatchSnapshot()
  })

  it('drops raw HTML blocks', async () => {
    const body = await renderedBody('before\n\n<script>alert(1)</script>\n\nafter')
    expect(body).not.toContain('<script')
    expect(body).toContain('<p>before</p>')
    expect(body).toContain('<p>after</p>')
  })

  it('renders LaTeX math as MathML, as the chat does', async () => {
    const body = await renderedBody('Area $\\pi r^2$, price $5 and $10.\n\n$$\n\\begin{aligned}a&=b\\\\c&=d\\end{aligned}\n$$\n\n```math\n\\sum_i x_i\n```')
    expect(body.match(/<math[\s>]/g)).toHaveLength(3)
    expect(body).toContain('price $5 and $10.')
    expect(body.match(/<mtr>/g)).toHaveLength(2)
    expect(body).toContain('<div class="math-display">')
  })

  it('keeps ```latex fences and code spans as code', async () => {
    const body = await renderedBody('`$x$`\n\n```latex\n\\frac{a}{b}\n```')
    expect(body).not.toContain('<math')
    expect(body).toContain('<code>$x$</code>')
    expect(body).toContain('<code class="language-latex">')
    expect(body.replace(/<[^>]+>/g, '')).toContain('\\frac{a}{b}')
  })

  it('shows invalid LaTeX escaped, with the error as a tooltip', async () => {
    const body = await renderedBody('bad $\\frac{<b>$ here')
    expect(body).toContain('class="math-error"')
    expect(body).toContain('$\\frac{&lt;b&gt;$')
    expect(body).not.toContain('<b>')
  })

  it('escapes unclosed math, since the PDF page has no sanitizer', async () => {
    const body = await renderedBody('so \\(x <img src=x onerror=alert(1)>\n\n$$\n<script>alert(1)</script>')
    expect(body).not.toMatch(/<img|<script/)
    expect(body).toContain('&lt;img')
  })

  it('includes the math styles without Temml\'s font, which the page CSP blocks', async () => {
    loadedUrls.length = 0
    await renderMarkdownToPdf('$x$', { title: 'Test' })
    const html = decodeURIComponent(loadedUrls[0].replace('data:text/html;charset=utf-8,', ''))
    expect(html).toContain('math.tml-display')
    expect(html).toContain('.math-error')
    expect(html).not.toContain('@font-face')
  })

  it('highlights fenced code with the chat\'s token colors', async () => {
    const body = await renderedBody('```py\ndef f(x):\n    return x\n```\n\n```\nplain <b>\n```')
    expect(body).toContain('<pre><code class="language-py"><span class="hljs-keyword">def</span>')
    expect(body).toContain('<pre><code>plain &lt;b&gt;</code></pre>')
    loadedUrls.length = 0
    await renderMarkdownToPdf('x', { title: 'Test' })
    expect(decodeURIComponent(loadedUrls[0])).toContain('.hljs-keyword')
  })

  it('escapes hostile code and fence languages, since the PDF page has no sanitizer', async () => {
    const body = await renderedBody('```"><img/src=x/onerror=alert(1)>\n</code></pre><script>alert(1)</script>\n```\n\n```js\n<img src=x onerror=alert(2)>\n```')
    expect(body).not.toMatch(/<img|<script|<\/code><\/pre><script/)
    expect(body).toContain('&lt;/code&gt;&lt;/pre&gt;&lt;script&gt;')
    expect(body).toMatch(/<code class="language-[a-z0-9+#-]+">/)
  })
})

describe('render window lockdown', () => {
  it('renders with script off, in the offline session', async () => {
    await renderMarkdownToPdf('x', { title: 'Test' })
    const prefs = win.options?.webPreferences ?? {}
    expect(prefs.javascript).toBe(false)
    expect(prefs.session).toBe(win.session)
    expect(win.partitions).toEqual(['red-ledger-offline'])
    expect(prefs).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false })
  })

  it('blocks navigation and new windows before the page loads', async () => {
    await renderMarkdownToPdf('x', { title: 'Test' })
    const load = win.events.indexOf('load')
    expect(win.events.indexOf('open-handler')).toBeGreaterThanOrEqual(0)
    expect(win.events.indexOf('open-handler')).toBeLessThan(load)
    expect(win.events.indexOf('on:will-navigate')).toBeGreaterThanOrEqual(0)
    expect(win.events.indexOf('on:will-navigate')).toBeLessThan(load)

    expect(win.openHandler?.({ url: 'http://192.168.0.1/' })).toEqual({ action: 'deny' })
    const event = { preventDefault: vi.fn() }
    // A meta refresh navigates even under the page's CSP.
    win.listeners.get('will-navigate')?.(event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
  })
})

describe('PDF links', () => {
  it('allows only web and mail targets', () => {
    for (const href of ['https://example.com/a?b=1', 'http://example.com', 'mailto:a@example.com', 'HTTPS://EXAMPLE.COM']) {
      expect(isPdfLinkAllowed(href), href).toBe(true)
    }
    for (const href of [
      'file:///C:/Users/me/secret.txt', 'javascript:fetch(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)',
      'java\tscript:alert(1)', 'data:text/html,<script>', 'vbscript:x', 'ftp://host/x', 'smb://host/share',
      'docs/report.md', '#heading', '//example.com/x', ''
    ]) {
      expect(isPdfLinkAllowed(href), href).toBe(false)
    }
  })

  it('keeps web and mail links and turns the rest into plain text', async () => {
    const body = await renderedBody([
      '[web](https://example.com/x) [mail](mailto:a@example.com) <https://example.com/auto>',
      '[local **file**](file:///C:/Users/me/secret.txt) [js](javascript:fetch(1)) [rel](docs/x.md)',
      '<file:///C:/Users/me/secret.txt>'
    ].join('\n\n'))
    expect(body).toContain('<a href="https://example.com/x">web</a>')
    expect(body).toContain('<a href="mailto:a@example.com">mail</a>')
    expect(body).toContain('<a href="https://example.com/auto">https://example.com/auto</a>')
    expect(body).toContain('local <strong>file</strong>')
    expect(body).toContain('local <strong>file</strong> js rel')
    // An autolink's text is its address: it stays, as text only.
    expect(body).toContain('<p>file:///C:/Users/me/secret.txt</p>')
    expect(body).not.toMatch(/href="(?!https:|mailto:)/)
    expect(body.match(/<a /g)).toHaveLength(3)
  })
})
