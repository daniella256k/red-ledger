import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ensureGrammar,
  fenceLanguage,
  grammarLoadVersion,
  highlightCode,
  hljs,
  loadGrammarsFor,
  resetHighlightCache,
  subscribeGrammarLoads
} from '../codeHighlight'

// cmake's chunk fails to load here, to test the fallback.
vi.mock('highlight.js/lib/languages/cmake', () => {
  throw new Error('chunk failed to load')
})

beforeEach(() => {
  resetHighlightCache()
  vi.restoreAllMocks()
})

/** The grammar a fence word resolves to, highlighted once it has loaded. */
async function highlightFence(info: string, code: string): Promise<string> {
  const grammar = fenceLanguage(info)?.grammar
  expect(grammar).toBeDefined()
  await ensureGrammar(grammar!)
  return highlightCode(code, grammar)
}

describe('lazy grammars', () => {
  it.each([
    ['kt', 'kotlin'], ['kotlin', 'kotlin'], ['hs', 'haskell'], ['erl', 'erlang'], ['ex', 'elixir'],
    ['scala', 'scala'], ['pl', 'perl'], ['php', 'php'], ['php-template', 'php-template'], ['r', 'r'],
    ['docker', 'dockerfile'], ['ps1', 'powershell'], ['cmake', 'cmake'], ['zig', 'zig']
  ])('maps %s to the %s grammar', (fence, grammar) => {
    expect(fenceLanguage(fence)).toMatchObject({ grammar, label: fence === 'ps1' ? 'powershell' : fence })
  })

  it('shows a block plain until its grammar loads, then tells listeners', async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeGrammarLoads(listener)
    const version = grammarLoadVersion()

    const code = 'fun main() { println("<hi>") }'
    expect(highlightCode(code, 'kotlin')).toBe('fun main() { println(&quot;&lt;hi&gt;&quot;) }')

    expect(await ensureGrammar('kotlin')).toBe(true)
    expect(listener).toHaveBeenCalled()
    expect(grammarLoadVersion()).toBeGreaterThan(version)
    expect(highlightCode(code, 'kotlin')).toContain('<span class="hljs-keyword">fun</span>')
    unsubscribe()
  })

  it('loads each grammar once, sharing the request in flight', async () => {
    const register = vi.spyOn(hljs, 'registerLanguage')
    const [a, b] = [ensureGrammar('elixir'), ensureGrammar('elixir')]
    expect(a).toBe(b)
    await a
    await ensureGrammar('elixir')
    expect(register.mock.calls.filter(([name]) => name === 'elixir')).toHaveLength(1)
  })

  it('falls back to plain text when a chunk fails to load, and logs it in development', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await ensureGrammar('cmake')).toBe(false)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('cmake'), expect.any(Error))
    expect(highlightCode('project(<x>)', 'cmake')).toBe('project(&lt;x&gt;)')
    // Not retried on every render.
    expect(await ensureGrammar('cmake')).toBe(false)
    expect(error).toHaveBeenCalledTimes(1)
  })

  it('treats an unknown language as plain text', async () => {
    expect(fenceLanguage('brainfork')?.grammar).toBeUndefined()
    expect(await ensureGrammar('brainfork')).toBe(false)
  })

  it('registers php before php-template, which embeds it', async () => {
    const register = vi.spyOn(hljs, 'registerLanguage')
    await ensureGrammar('php-template')
    const order = register.mock.calls.map(([name]) => name)
    expect(order.indexOf('php')).toBeGreaterThanOrEqual(0)
    expect(order.indexOf('php')).toBeLessThan(order.indexOf('php-template'))
  })

  it('loadGrammarsFor waits for every grammar listed', async () => {
    await loadGrammarsFor(['r', undefined, 'r', 'perl'])
    expect(hljs.getLanguage('r')).toBeDefined()
    expect(hljs.getLanguage('perl')).toBeDefined()
  })
})

describe('one block in each new language', () => {
  it('kotlin', async () => {
    const html = await highlightFence('kotlin', 'fun greet(name: String): String = "Hi, $name"\n')
    expect(html).toContain('<span class="hljs-keyword">fun</span>')
    expect(html).toContain('<span class="hljs-type">String</span>')
  })

  it('haskell', async () => {
    const html = await highlightFence('haskell', 'module Main where\n\nmain :: IO ()\nmain = putStrLn "hi" -- greet\n')
    expect(html).toContain('<span class="hljs-keyword">module</span>')
    expect(html).toContain('<span class="hljs-comment">-- greet</span>')
  })

  it('scala', async () => {
    const html = await highlightFence('scala', 'object Main extends App {\n  val xs = List(1, 2)\n}\n')
    expect(html).toContain('<span class="hljs-keyword">object</span>')
    expect(html).toContain('<span class="hljs-keyword">val</span>')
  })

  it('zig, by the cpp grammar', async () => {
    // An alias: highlighted at once, with nothing to load.
    const html = highlightCode('fn answer() u32 {\n    return 42; // answer\n}', fenceLanguage('zig')?.grammar)
    expect(html).toContain('<span class="hljs-keyword">return</span>')
    expect(html).toContain('<span class="hljs-number">42</span>')
    expect(html).toContain('<span class="hljs-comment">// answer</span>')
    expect(fenceLanguage('zig')).toMatchObject({ label: 'zig', classToken: 'zig' })
  })

  it('php-template, with xml and php inside', async () => {
    const html = await highlightFence('php-template', '<ul>\n<?php foreach ($items as $item): ?>\n  <li><?= $item ?></li>\n<?php endforeach; ?>\n</ul>\n')
    // The page, by the xml grammar.
    expect(html).toContain('<span class="hljs-name">li</span>')
    // The code, by the php grammar.
    expect(html).toContain('<span class="hljs-keyword">foreach</span>')
    expect(html).toContain('<span class="hljs-variable">$items</span>')
  })

  it('dockerfile, with bash in RUN', async () => {
    const html = await highlightFence('dockerfile', 'FROM node:22-alpine\nRUN if [ -f x ]; then echo ok; fi\n')
    expect(html).toContain('<span class="hljs-keyword">FROM</span>')
    // The RUN line, by the bash grammar.
    expect(html).toContain('<span class="hljs-keyword">if</span>')
    expect(html).toContain('<span class="hljs-built_in">echo</span>')
  })
})
