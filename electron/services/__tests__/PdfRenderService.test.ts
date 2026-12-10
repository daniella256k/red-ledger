import { describe, expect, it, vi } from 'vitest'

const loadedUrls: string[] = []

vi.mock('electron', () => ({
  BrowserWindow: class {
    webContents = { printToPDF: async () => Buffer.from('pdf') }
    async loadURL(url: string) { loadedUrls.push(url) }
    isDestroyed() { return false }
    destroy() {}
  }
}))

const { renderMarkdownToPdf } = await import('../PdfRenderService')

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
