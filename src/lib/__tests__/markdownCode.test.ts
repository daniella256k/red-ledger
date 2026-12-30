// @vitest-environment jsdom
// jsdom: renderMarkdown sanitizes with DOMPurify, which needs a DOM.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MouseEvent } from 'react'
import { copyCodeOnClick, renderCodeBlock, renderMarkdown, splitFencedCode } from '../markdown'
import { hljs, resetHighlightCache } from '../codeHighlight'

function render(markdown: string, streaming = false): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = renderMarkdown(markdown, { streaming })
  return root
}

beforeEach(() => {
  resetHighlightCache()
  vi.restoreAllMocks()
})

describe('code blocks in Markdown', () => {
  it('highlights a known language and labels it', () => {
    const root = render('```py\nimport os\n```')
    expect(root.querySelector('.code-block-header .code-lang')?.textContent).toBe('python')
    const code = root.querySelector('pre > code')!
    expect(code.className).toBe('language-py')
    expect(code.querySelector('span.hljs-keyword')?.textContent).toBe('import')
    expect(code.textContent).toBe('import os')
  })

  it('shows an unknown language as plain text with its label', () => {
    const root = render('```klingon\nqaStaH nuq\n```')
    expect(root.querySelector('.code-lang')?.textContent).toBe('klingon')
    expect(root.querySelector('pre > code span')).toBeNull()
    expect(root.querySelector('pre > code')?.textContent).toBe('qaStaH nuq')
  })

  it('leaves a block with no language plain, with no label', () => {
    const root = render('```\nfunction f() { return 1 }\n```')
    expect(root.querySelector('.code-block-header')).toBeNull()
    expect(root.querySelector('pre > code')?.hasAttribute('class')).toBe(false)
    expect(root.querySelector('pre > code span')).toBeNull()
  })

  it('keeps ```math as math', () => {
    const root = render('```math\nx^2\n```')
    expect(root.querySelector('math')).not.toBeNull()
    expect(root.querySelector('.code-block')).toBeNull()
  })

  it('highlights ```latex as LaTeX source', () => {
    const root = render('```latex\n\\section{Intro} % note\n```')
    expect(root.querySelector('math')).toBeNull()
    expect(root.querySelector('.code-lang')?.textContent).toBe('latex')
    expect(root.querySelector('pre > code .hljs-comment')).not.toBeNull()
    expect(root.querySelector('pre > code')?.textContent).toBe('\\section{Intro} % note')
  })

  it('keeps ```mermaid as plain code with its label', () => {
    const root = render('```mermaid\ngraph TD; A-->B\n```')
    expect(root.querySelector('.code-lang')?.textContent).toBe('mermaid')
    expect(root.querySelector('pre > code span')).toBeNull()
    expect(root.querySelector('pre > code')?.textContent).toBe('graph TD; A-->B')
  })

  it('copies the raw code, not HTML', async () => {
    const raw = 'if a < b && c > "d":\n    print(\'<b>&amp;</b>\')'
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

    const root = render('```python\n' + raw + '\n```')
    expect(root.querySelectorAll('pre > code span').length).toBeGreaterThan(0)
    const button = root.querySelector<HTMLButtonElement>('.code-copy-btn')!
    copyCodeOnClick({ target: button } as unknown as MouseEvent<HTMLElement>)
    expect(writeText).toHaveBeenCalledWith(raw)
  })
})

describe('code blocks while a reply streams', () => {
  it('highlights a finished block once and only the open last block changes', () => {
    const spy = vi.spyOn(hljs, 'highlight')
    const done = '```py\nx = 1\n```\n\n'
    render(done + '```go\nfunc', true)
    render(done + '```go\nfunc main() {\n', true)
    render(done + '```go\nfunc main() {\n  x := 1\n', true)
    const pythonCalls = spy.mock.calls.filter(([, options]) => (options as unknown as { language: string }).language === 'python')
    expect(pythonCalls).toHaveLength(1)
  })

  it('highlights an unclosed block fully once the reply is no longer streaming', () => {
    const root = render('```py\nimport os\nimport sys')
    expect([...root.querySelectorAll('.hljs-keyword')].map((el) => el.textContent)).toEqual(['import', 'import'])
  })
})

describe('sanitizing code blocks', () => {
  const NASTY = '</code></pre><script>alert(1)</script><img src=x onerror="alert(2)"> &amp; &lt;b&gt; &#x3C;'

  it.each([['python'], ['nolang'], ['']])('keeps hostile code inert (fence language %j)', (lang) => {
    const root = render('```' + lang + '\n' + NASTY + '\n```')
    expect(root.querySelector('script')).toBeNull()
    expect(root.querySelector('img')).toBeNull()
    expect(root.querySelectorAll('pre')).toHaveLength(1)
    expect(root.innerHTML).not.toMatch(/<(script|img)/i)
    // The code reads exactly as written, entities included.
    expect(root.querySelector('pre > code')?.textContent).toBe(NASTY)
  })

  it('keeps a malicious info string inert', () => {
    const root = render('```"><img/src=x/onerror=alert(1)>\ncode\n```')
    expect(root.querySelector('img')).toBeNull()
    expect(root.querySelector('[onerror]')).toBeNull()
    expect(root.querySelector('.code-lang')?.textContent).toMatch(/^"><img\/src=x\/onerror/)
    expect(root.querySelector('pre > code')?.className).toMatch(/^language-[a-z0-9+#-]+$/)
  })

  it('keeps only highlighter spans and token classes inside code', () => {
    const root = render(
      '<pre><code class="language-py evil" onclick="x()"><img src="x"><b>bold</b>'
      + '<span class="hljs-keyword other" style="color:red" onclick="y()">def</span>'
      + '<span class="hljs-title function_">f</span></code></pre>'
    )
    const code = root.querySelector('pre > code')!
    expect(code.getAttributeNames()).toEqual(['class'])
    expect(code.className).toBe('language-py')
    expect(code.querySelector('img, b')).toBeNull()
    expect(code.textContent).toBe('bolddeff')
    const [keyword, title] = code.querySelectorAll('span')
    expect(keyword.getAttributeNames()).toEqual(['class'])
    expect(keyword.className).toBe('hljs-keyword')
    expect(title.className).toBe('hljs-title function_')
  })

  it('keeps elements outside code blocks, without their classes', () => {
    const root = render('<p><b class="x">bold</b> <span class="any">s</span></p>')
    expect(root.querySelector('p > b')).not.toBeNull()
    expect(root.querySelector('p > span')).not.toBeNull()
    expect(root.querySelector('[class]')).toBeNull()
  })
})

describe('user message code blocks', () => {
  it('keeps the fence language when splitting', () => {
    expect(splitFencedCode('```ts\nconst a = 1\n```')).toEqual([{ kind: 'code', text: 'const a = 1', lang: 'ts' }])
  })

  it('renders a sanitized, highlighted block', () => {
    const root = document.createElement('div')
    root.innerHTML = renderCodeBlock('const a = "<img src=x onerror=y>"', 'ts')
    expect(root.querySelector('.code-lang')?.textContent).toBe('typescript')
    expect(root.querySelector('.hljs-keyword')?.textContent).toBe('const')
    expect(root.querySelector('img')).toBeNull()
  })
})
