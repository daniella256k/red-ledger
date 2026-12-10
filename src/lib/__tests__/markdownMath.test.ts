// @vitest-environment jsdom
// jsdom: renderMarkdown sanitizes with DOMPurify, which needs a DOM.
import { describe, expect, it, vi } from 'vitest'
import temml from 'temml'
import { renderMarkdown } from '../markdown'
import { mathCacheSize, matchBlockMath, matchInlineMath, maskMath, renderMath } from '../markdownMath'

/** The rendered HTML parsed, for structural checks. */
function dom(markdown: string): HTMLElement {
  const host = document.createElement('div')
  host.innerHTML = renderMarkdown(markdown)
  return host
}

function mathCount(markdown: string): number {
  return dom(markdown).querySelectorAll('math').length
}

/** Text of the rendered output with the math left out. */
function proseText(markdown: string): string {
  const host = dom(markdown)
  host.querySelectorAll('math').forEach((m) => m.replaceWith('<M>'))
  return (host.textContent ?? '').trim()
}

/** Text of the rendered output. */
function text(markdown: string): string {
  return (dom(markdown).textContent ?? '').trim()
}

const noSpace = (value: string) => value.replace(/\s+/g, '')

describe('dollar signs and currency', () => {
  it.each([
    'It costs $5 and $10.',
    'costs $5.99',
    'Prices run $20,000 and $30,000 a year.',
    'From $5 to $10, then $15.'
  ])('keeps %j as text', (input) => {
    expect(mathCount(input)).toBe(0)
    expect(text(input)).toBe(input)
  })

  it('needs a non-space after the opening $', () => {
    expect(mathCount('a $ x$ b')).toBe(0)
  })

  it('needs a non-space before the closing $', () => {
    expect(mathCount('a $x $ b')).toBe(0)
  })

  it('rejects a closing $ followed by a digit', () => {
    expect(mathCount('$x$5')).toBe(0)
    expect(mathCount('$x$ 5')).toBe(1)
  })

  it('does not look past an invalid closer for a later one', () => {
    // Pandoc's rule: the next $ decides. "$5 and $x$" is not "5 and $x" as math.
    expect(proseText('$5 and $x$')).toBe('$5 and <M>')
  })

  it('reads \\$ as a literal dollar', () => {
    expect(mathCount('\\$x\\$')).toBe(0)
    expect(text('\\$x\\$')).toBe('$x$')
    expect(proseText('pay \\$5 for $y$')).toBe('pay $5 for <M>')
  })

  it('allows an escaped dollar inside math', () => {
    expect(matchInlineMath('$a \\$ b$ c')).toMatchObject({ tex: 'a \\$ b', pending: false })
  })
})

describe('delimiters', () => {
  it('renders $...$ inline', () => {
    const host = dom('so $x^2$ here')
    expect(host.querySelectorAll('p math')).toHaveLength(1)
    expect(host.querySelector('.math-display')).toBeNull()
  })

  it('renders \\(...\\) inline', () => {
    const host = dom('so \\(x^2\\) here')
    expect(host.querySelectorAll('p math')).toHaveLength(1)
    expect(host.querySelector('.math-display')).toBeNull()
  })

  it('renders $$...$$ on its own lines as a display block', () => {
    const host = dom('before\n\n$$\n\\sum_{i=1}^n i\n$$\n\nafter')
    const block = host.querySelector('div.math-display')
    expect(block?.querySelector('math[display="block"]')).not.toBeNull()
    expect(host.querySelectorAll('p')).toHaveLength(2)
  })

  it('renders \\[...\\] on its own lines as a display block, even right after a paragraph line', () => {
    const host = dom('line\n\\[\n\\frac{a}{b}\n\\]\nnext')
    expect(host.querySelector('div.math-display math')).not.toBeNull()
    expect(host.textContent).toContain('line')
    expect(host.textContent).toContain('next')
  })

  it('renders $$...$$ and \\[...\\] mid-paragraph as display math', () => {
    expect(dom('see $$x$$ here').querySelector('p > span.math-display math')).not.toBeNull()
    expect(dom('see \\[x\\] here').querySelector('p > span.math-display math')).not.toBeNull()
  })

  it('renders a ```math fence as display math', () => {
    const host = dom('```math\n\\int_0^1 x\\,dx\n```')
    expect(host.querySelector('div.math-display math')).not.toBeNull()
    expect(host.querySelector('.code-block')).toBeNull()
  })

  it('keeps ```latex and other fences as code blocks with the copy button', () => {
    for (const lang of ['latex', 'tex', '']) {
      const host = dom(`\`\`\`${lang}\n\\int_0^1 x\\,dx\n\`\`\``)
      expect(host.querySelector('math')).toBeNull()
      expect(host.querySelector('.code-block .code-copy-btn')).not.toBeNull()
      expect(host.querySelector('.code-block code')?.textContent).toBe('\\int_0^1 x\\,dx')
    }
  })

  it('renders math in lists, tables and emphasis', () => {
    expect(dom('- item $x^2$').querySelector('li math')).not.toBeNull()
    expect(dom('| a | $b$ |\n|---|---|\n| 1 | $c_1$ |').querySelectorAll('table math')).toHaveLength(2)
    expect(dom('**bold $x$**').querySelector('strong math')).not.toBeNull()
  })
})

describe('Markdown does not touch math', () => {
  it('leaves math alone inside code spans', () => {
    const host = dom('`$x$` and `\\(y\\)` then $z$')
    expect([...host.querySelectorAll('code')].map((c) => c.textContent)).toEqual(['$x$', '\\(y\\)'])
    expect(host.querySelectorAll('math')).toHaveLength(1)
  })

  it('leaves math alone inside fenced and indented code', () => {
    expect(mathCount('```\n$x$ and $$y$$\n\\[z\\]\n```')).toBe(0)
    expect(mathCount('text\n\n    $x$\n')).toBe(0)
  })

  it('does not turn underscores or asterisks in math into emphasis', () => {
    const host = dom('$a_1 + b_2$ and $c_3$ and $x*y*z$')
    expect(host.querySelector('em, strong')).toBeNull()
    expect(host.querySelectorAll('math')).toHaveLength(3)
  })

  it('does not close emphasis on a delimiter inside math', () => {
    const host = dom('*see $a*b$*')
    expect(host.querySelector('em math')).not.toBeNull()
    expect(host.textContent).not.toContain('*')
  })

  it('passes \\\\ through, so rows stay rows', () => {
    const tex = '\\begin{aligned}a&=b\\\\c&=d\\end{aligned}'
    expect(matchBlockMath(`$$\n${tex}\n$$`)?.tex).toBe(`\n${tex}\n`)
    expect(dom(`$$\n${tex}\n$$`).querySelectorAll('mtr')).toHaveLength(2)
    expect(dom(`\\(\\begin{matrix}1&2\\\\3&4\\end{matrix}\\)`).querySelectorAll('mtr')).toHaveLength(2)
  })

  it('keeps backslash delimiters from losing their backslashes', () => {
    expect(dom('\\(x\\) and \\[y\\]').textContent).not.toMatch(/[()[\]]/)
  })

  it('masks math for emphasis pairing but leaves code spans and escapes alone', () => {
    expect(maskMath('*a $x*y$ b*')).toBe('*a $aaaa b*')
    expect(maskMath('`$x*y$` \\$z*')).toBe('`$x*y$` \\$z*')
  })
})

describe('what models write', () => {
  it.each([
    ['fractions', '\\frac{a}{b} + \\tfrac12 + \\dfrac{x}{y}'],
    ['sums and integrals', '\\sum_{i=1}^n x_i^2 + \\int_0^\\infty e^{-x}\\,dx + \\prod_k k'],
    ['matrices', '\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}\\begin{bmatrix}a\\end{bmatrix}\\begin{vmatrix}x\\end{vmatrix}'],
    ['aligned', '\\begin{aligned}f(x)&=x^2\\\\&=x\\cdot x\\end{aligned}'],
    ['cases', 'f(x)=\\begin{cases}1&x>0\\\\0&\\text{otherwise}\\end{cases}'],
    ['text and operatorname', '\\text{if } x \\in \\mathbb{R},\\ \\operatorname{argmax}_x f(x)'],
    ['assorted', '\\sqrt[3]{x}\\hat{x}\\vec v\\overline{z}\\binom nk\\left(\\frac12\\right)\\mathcal{L}\\boxed{1}']
  ])('renders %s', (_name, tex) => {
    const host = dom(`$$${tex}$$`)
    expect(host.querySelector('math')).not.toBeNull()
    expect(host.querySelector('.math-error')).toBeNull()
  })
})

describe('invalid LaTeX', () => {
  it('shows the source as written, styled as an error, with the error as a tooltip', () => {
    const host = dom('before $\\frac{a$ after')
    const error = host.querySelector('span.math-error')
    expect(error?.textContent).toBe('$\\frac{a$')
    expect(error?.getAttribute('title')).toMatch(/end of input/i)
    expect(host.textContent?.trim()).toBe('before $\\frac{a$ after')
  })

  it('shows a broken display block as a block error', () => {
    const host = dom('$$\n\\begin{matrix}1\n$$')
    expect(host.querySelector('div.math-error')?.textContent).toBe('$$\n\\begin{matrix}1\n$$')
  })

  it('does not break the rest of the message', () => {
    const host = dom('$\\undefinedmacro{x}$ and **bold** and $y$')
    expect(host.querySelector('strong')?.textContent).toBe('bold')
    expect(host.querySelectorAll('math').length).toBeGreaterThanOrEqual(1)
  })
})

describe('streaming', () => {
  it.each([
    ['$$', 'the sum $$\\frac{a_1}{b'],
    ['\\(', 'so \\(x_1 *a* + y_1'],
    ['\\[', 'so \\[x_1 *a* + y_1'],
    ['$$ block', 'intro\n\n$$\n\\frac{a_1}{b_2} *c*'],
    ['\\[ block', 'intro\n\n\\[\n\\frac{a_1}{b_2} *c*']
  ])('shows an unclosed %s exactly as typed', (_name, input) => {
    const host = dom(input)
    expect(host.querySelector('math, em, strong, .math-error')).toBeNull()
    expect(noSpace(host.textContent ?? '')).toBe(noSpace(input))
  })

  it('keeps an unclosed display block whole, even where a line looks like Markdown', () => {
    const host = dom('intro\n\n$$\na\n- b\n# c')
    expect(host.querySelector('ul, h1, math')).toBeNull()
    expect(host.querySelectorAll('br')).toHaveLength(3)
  })

  it('escapes the text of unclosed math', () => {
    const host = dom('so \\(x <b>y</b>')
    expect(host.querySelector('b')).toBeNull()
    expect(text('so \\(x <b>y</b>')).toBe('so \\(x <b>y</b>')
  })

  it('never pairs display delimiters across a blank line', () => {
    expect(matchBlockMath('$$\na\n\nb\n$$')).toBeNull()
    expect(matchBlockMath('$$\na\nb\n$$')).toMatchObject({ tex: '\na\nb\n', pending: false })
  })

  it('keeps an unclosed ```math fence as code until it closes', () => {
    for (const partial of ['```math\n\\frac{a}{b', '```math\n\\frac{a}{b}\n``', '````math\n\\frac{a}{b}\n```']) {
      const host = dom(partial)
      expect(host.querySelector('math, .math-error')).toBeNull()
      expect(host.querySelector('.code-block')).not.toBeNull()
    }
    expect(dom('```math\n\\frac{a}{b}\n```').querySelector('.math-display math')).not.toBeNull()
    expect(dom('~~~math\n\\frac{a}{b}\n~~~~\n').querySelector('.math-display math')).not.toBeNull()
  })

  it('renders each prefix of a reply without errors, and math only once closed', () => {
    const reply = 'Area is $\\pi r^2$, and\n\n$$\n\\int_0^1 x_i\\,dx = \\frac{1}{2}\n$$\n\nalso \\(a_1 *b*\\) done.\n\n```math\n\\binom{n}{k} = \\frac{n!}{k!}\n```\n'
    let sawMath = 0
    for (let n = 1; n <= reply.length; n++) {
      const host = dom(reply.slice(0, n))
      expect(host.querySelector('.math-error')).toBeNull()
      sawMath = Math.max(sawMath, host.querySelectorAll('math').length)
    }
    expect(sawMath).toBe(4)
    expect(dom(reply).querySelector('em')).toBeNull()
  })

  it('leaves an unclosed single $ to Markdown, since it may be currency', () => {
    expect(text('it costs $5')).toBe('it costs $5')
  })

  it('keeps a stray $$ to its own paragraph', () => {
    // Inline text can't tell a finished paragraph from a streaming one, so a
    // $$ that never closes stays plain to the end of its paragraph, no further.
    const host = dom('$$ is *two* dollars\n\nnext *one*')
    expect(host.querySelector('math')).toBeNull()
    expect(host.querySelectorAll('p')[0].textContent).toBe('$$ is *two* dollars')
    expect(host.querySelectorAll('p')[1].querySelector('em')?.textContent).toBe('one')
  })

  it('caches rendered math by its source', () => {
    const spy = vi.spyOn(temml, 'renderToString')
    try {
      const first = renderMath('q_{cache}', false, '$q_{cache}$')
      const calls = spy.mock.calls.length
      for (let i = 0; i < 5; i++) expect(renderMath('q_{cache}', false, '$q_{cache}$')).toBe(first)
      expect(renderMarkdown('so $q_{cache}$')).toContain(first)
      expect(spy.mock.calls.length).toBe(calls)
      renderMath('q_{cache}', true, '$$q_{cache}$$')
      expect(spy.mock.calls.length).toBe(calls + 1)
      expect(mathCacheSize()).toBeLessThanOrEqual(500)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('sanitizing', () => {
  it('removes <script> and onerror written inside math delimiters', () => {
    for (const text of [
      '$<script>alert(1)</script>$',
      '$<img src=x onerror=alert(1)>$',
      '$$\n<script>alert(1)</script>\n$$',
      '\\(<img src=x onerror=alert(1)>\\)'
    ]) {
      const html = renderMarkdown(text)
      expect(html).not.toMatch(/<script|<img|onerror=/i)
    }
  })

  it('removes script and handlers from raw MathML next to math', () => {
    const html = renderMarkdown('$x$ <math><mi onerror="alert(1)">y</mi><script>alert(1)</script><mtext><img src=x onerror=alert(2)></mtext></math>')
    expect(html).not.toMatch(/<script|onerror=/i)
  })

  it('keeps \\href, \\url and \\includegraphics out (trust: false)', () => {
    const host = dom('$\\href{javascript:alert(1)}{x}$ $\\url{https://example.com}$ $$\\includegraphics{a.png}$$')
    expect(host.querySelector('[href], [src], a, img')).toBeNull()
    expect(host.querySelectorAll('.math-error')).toHaveLength(3)
  })

  it('keeps the `form` attribute Temml puts on <mo>', () => {
    expect(dom('$\\left(x\\right)$').querySelector('mo[form="prefix"]')).not.toBeNull()
  })

  it('allows `form` on <mo> only', () => {
    const host = dom('<button form="f">a</button><mi form="prefix">b</mi>')
    expect(host.querySelector('[form]')).toBeNull()
  })
})
