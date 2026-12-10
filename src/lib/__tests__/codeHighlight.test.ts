import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HIGHLIGHT_MAX_CHARS,
  HIGHLIGHT_MAX_LINES,
  LABEL_MAX_CHARS,
  OPEN_BLOCK_INTERVAL_MS,
  fenceLanguage,
  highlightCacheSize,
  highlightCode,
  hljs,
  resetHighlightCache
} from '../codeHighlight'

beforeEach(() => {
  resetHighlightCache()
  vi.restoreAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('fenceLanguage', () => {
  it.each([
    ['ts', 'typescript', 'typescript'],
    ['tsx', 'typescript', 'tsx'],
    ['js', 'javascript', 'javascript'],
    ['jsx', 'javascript', 'jsx'],
    ['py', 'python', 'python'],
    ['python', 'python', 'python'],
    ['sh', 'bash', 'bash'],
    ['bash', 'bash', 'bash'],
    ['zsh', 'bash', 'zsh'],
    ['shell', 'bash', 'shell'],
    ['ps1', 'powershell', 'powershell'],
    ['powershell', 'powershell', 'powershell'],
    ['yml', 'yaml', 'yaml'],
    ['jsonc', 'json', 'jsonc'],
    ['dockerfile', 'dockerfile', 'dockerfile'],
    ['md', 'markdown', 'markdown'],
    ['sql', 'sql', 'sql'],
    ['rust', 'rust', 'rust'],
    ['go', 'go', 'go'],
    ['c', 'c', 'c'],
    ['cpp', 'cpp', 'cpp'],
    ['c++', 'cpp', 'cpp'],
    ['csharp', 'csharp', 'csharp'],
    ['c#', 'csharp', 'csharp'],
    ['java', 'java', 'java'],
    ['lua', 'lua', 'lua'],
    ['toml', 'ini', 'toml'],
    ['ini', 'ini', 'ini'],
    ['diff', 'diff', 'diff'],
    ['html', 'xml', 'html'],
    ['xml', 'xml', 'xml'],
    ['css', 'css', 'css'],
    ['latex', 'latex', 'latex']
  ])('maps %s to the %s grammar, labeled %s', (fence, grammar, label) => {
    expect(fenceLanguage(fence)).toMatchObject({ grammar, label })
  })

  it('ignores case and anything after the first word', () => {
    expect(fenceLanguage('  Python  title="x.py"')).toMatchObject({ grammar: 'python', label: 'python', classToken: 'python' })
  })

  it('keeps an unknown language as a label with no grammar', () => {
    expect(fenceLanguage('brainfork')).toEqual({ label: 'brainfork', classToken: 'brainfork', grammar: undefined })
  })

  it('has no language for an empty info string', () => {
    expect(fenceLanguage(undefined)).toBeUndefined()
    expect(fenceLanguage('   ')).toBeUndefined()
  })

  it('makes a malicious info string safe', () => {
    const lang = fenceLanguage('"><img/src=x/onerror=alert(1)>&amp;<script>')!
    // Escaped, so the label cannot open a tag or attribute.
    expect(lang.label).not.toMatch(/[<>"]/)
    expect(lang.label).toBe('&quot;&gt;&lt;img/src=x/onerror=ale')
    // Capped: the cut is made before escaping.
    expect(lang.label.replace(/&[a-z0-9#]+;/g, '_').length).toBeLessThanOrEqual(LABEL_MAX_CHARS)
    expect(lang.classToken).toMatch(/^[a-z0-9+#-]*$/)
    expect(lang.grammar).toBeUndefined()
  })

  it('caps a very long language word', () => {
    const lang = fenceLanguage('a'.repeat(500))!
    expect(lang.label).toHaveLength(LABEL_MAX_CHARS)
    expect(lang.classToken).toHaveLength(LABEL_MAX_CHARS)
  })
})

describe('highlightCode', () => {
  it('highlights a known language', () => {
    const html = highlightCode('def f(x):\n    return "<b>" & x', 'python')
    expect(html).toContain('<span class="hljs-keyword">def</span>')
    expect(html).toContain('&lt;b&gt;')
    expect(html).toContain('&amp;')
  })

  it('escapes plain text when there is no grammar', () => {
    expect(highlightCode('<i>"a" & \'b\'</i>', undefined)).toBe('&lt;i&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/i&gt;')
  })

  it('still highlights broken or half-written code', () => {
    // highlight.js stops at the '?' (illegal in Python) unless told to ignore it.
    const html = highlightCode('def area(r):\n    return 3.14 * r ** 2  ?', 'python')
    expect(html).toContain('<span class="hljs-keyword">def</span>')
    expect(html).toContain('<span class="hljs-number">3.14</span>')
  })

  it('caches finished blocks by language and code', () => {
    const spy = vi.spyOn(hljs, 'highlight')
    const first = highlightCode('let x = 1', 'rust')
    expect(highlightCode('let x = 1', 'rust')).toBe(first)
    expect(spy).toHaveBeenCalledTimes(1)

    highlightCode('let x = 1', 'javascript')
    highlightCode('let x = 2', 'rust')
    expect(spy).toHaveBeenCalledTimes(3)
    expect(highlightCacheSize()).toBe(3)
  })

  it('leaves blocks over the size limit plain', () => {
    const spy = vi.spyOn(hljs, 'highlight')
    const long = 'x = 1 # <c>\n'.repeat(Math.ceil(HIGHLIGHT_MAX_CHARS / 12) + 1)
    expect(highlightCode(long, 'python')).not.toContain('<span')
    expect(highlightCode(long, 'python')).toContain('# &lt;c&gt;')

    const tall = 'x\n'.repeat(HIGHLIGHT_MAX_LINES)
    expect(tall.length).toBeLessThan(HIGHLIGHT_MAX_CHARS)
    expect(highlightCode(tall, 'python')).toBe(tall)
    expect(spy).not.toHaveBeenCalled()

    // Just under both limits still highlights.
    expect(highlightCode('def f(): pass\n'.repeat(HIGHLIGHT_MAX_LINES - 1), 'python')).toContain('<span')
  })

  describe('a block still streaming in', () => {
    it('highlights complete lines at most every interval and adds new text plainly', () => {
      vi.useFakeTimers()
      const spy = vi.spyOn(hljs, 'highlight')

      const first = highlightCode('def f():\n    ret', 'python', true)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0][0]).toBe('def f():\n')
      expect(first).toContain('<span class="hljs-keyword">def</span>')
      expect(first.endsWith('    ret')).toBe(true)

      // Within the interval: no new highlighting, the new text is plain.
      vi.advanceTimersByTime(OPEN_BLOCK_INTERVAL_MS - 10)
      const second = highlightCode('def f():\n    return 1\n    <x>', 'python', true)
      expect(spy).toHaveBeenCalledTimes(1)
      expect(second).toBe(first.slice(0, -'    ret'.length) + '    return 1\n    &lt;x&gt;')

      // After it, the complete lines are highlighted again.
      vi.advanceTimersByTime(20)
      const third = highlightCode('def f():\n    return 1\n    <x>', 'python', true)
      expect(spy).toHaveBeenCalledTimes(2)
      expect(third).toContain('<span class="hljs-keyword">return</span>')

      // No new complete line: nothing to highlight, whatever the time.
      vi.advanceTimersByTime(1000)
      highlightCode('def f():\n    return 1\n    <x> +', 'python', true)
      expect(spy).toHaveBeenCalledTimes(2)
    })

    it('starts over for a different block', () => {
      vi.useFakeTimers()
      const spy = vi.spyOn(hljs, 'highlight')
      highlightCode('a = 1\nb', 'python', true)
      highlightCode('x := 1\ny', 'go', true)
      highlightCode('c = 1\nd', 'python', true)
      expect(spy).toHaveBeenCalledTimes(3)
    })

    it('does not fill the cache with partial blocks', () => {
      highlightCode('a = 1\nb', 'python', true)
      expect(highlightCacheSize()).toBe(0)
    })
  })
})
