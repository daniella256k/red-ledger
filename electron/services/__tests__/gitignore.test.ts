import { execFileSync } from 'child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterAll, beforeAll, describe, it, expect } from 'vitest'
import { gitignoreGlobMatcher, parseGitignore, isIgnoredByGitignore } from '../gitignore'

describe('gitignoreGlobMatcher', () => {
  it('matches a literal name', () => {
    const matches = gitignoreGlobMatcher('foo')
    expect(matches('foo')).toBe(true)
    expect(matches('bar')).toBe(false)
  })

  it('handles * wildcard (no slashes)', () => {
    const matches = gitignoreGlobMatcher('*.js')
    expect(matches('index.js')).toBe(true)
    expect(matches('src/index.js')).toBe(false) // * doesn't match /
  })

  it('handles a leading ** folder', () => {
    const matches = gitignoreGlobMatcher('**/foo')
    expect(matches('foo')).toBe(true)
    expect(matches('bar/foo')).toBe(true)
    expect(matches('a/b/foo')).toBe(true)
  })

  it('handles ? wildcard', () => {
    const matches = gitignoreGlobMatcher('fil?')
    expect(matches('file')).toBe(true)
    expect(matches('fill')).toBe(true)
    expect(matches('files')).toBe(false)
  })

  it('takes regex special chars literally', () => {
    const matches = gitignoreGlobMatcher('file.txt')
    expect(matches('file.txt')).toBe(true)
    expect(matches('filextxt')).toBe(false) // . is escaped
  })
})

describe('parseGitignore', () => {
  it('parses simple patterns', () => {
    const rules = parseGitignore('node_modules\n*.log')
    expect(rules).toHaveLength(2)
  })

  it('skips comments and empty lines', () => {
    const rules = parseGitignore('# comment\n\nnode_modules')
    expect(rules).toHaveLength(1)
  })

  it('handles negation', () => {
    const rules = parseGitignore('!important.log')
    expect(rules).toHaveLength(1)
    expect(rules[0].negation).toBe(true)
  })

  it('handles directory-only patterns', () => {
    const rules = parseGitignore('build/')
    expect(rules).toHaveLength(1)
    expect(rules[0].directoryOnly).toBe(true)
  })

  it('anchors patterns with leading slash', () => {
    const rules = parseGitignore('/dist')
    expect(rules).toHaveLength(1)
    // Should match 'dist' at root, not '**/dist'
    expect(rules[0].matches('dist')).toBe(true)
    expect(rules[0].matches('src/dist')).toBe(false)
  })
})

describe('isIgnoredByGitignore', () => {
  it('ignores matching files', () => {
    const rules = parseGitignore('*.log')
    expect(isIgnoredByGitignore('error.log', false, rules)).toBe(true)
    expect(isIgnoredByGitignore('error.txt', false, rules)).toBe(false)
  })

  it('handles negation (un-ignore)', () => {
    const rules = parseGitignore('*.log\n!important.log')
    expect(isIgnoredByGitignore('error.log', false, rules)).toBe(true)
    expect(isIgnoredByGitignore('important.log', false, rules)).toBe(false)
  })

  it('directory-only rules skip files', () => {
    const rules = parseGitignore('build/')
    expect(isIgnoredByGitignore('build', true, rules)).toBe(true)
    expect(isIgnoredByGitignore('build', false, rules)).toBe(false)
  })

  it('handles nested paths', () => {
    const rules = parseGitignore('node_modules')
    expect(isIgnoredByGitignore('src/node_modules', true, rules)).toBe(true)
  })
})

describe('patterns that used to break', () => {
  const ignores = (gitignore: string, path: string) => isIgnoredByGitignore(path, false, parseGitignore(gitignore))

  it('keeps the other rules when one pattern is not valid', () => {
    expect(ignores('[z-a]\nsecret.txt', 'secret.txt')).toBe(true)
    expect(ignores('[]\nsecret.txt', 'secret.txt')).toBe(true)
    expect(ignores('[[:nope:]]\nsecret.txt', 'secret.txt')).toBe(true)
    expect(ignores('name\\\nsecret.txt', 'secret.txt')).toBe(true)
  })

  it('matches many wildcards in no time', () => {
    const started = performance.now()
    expect(ignores('*a'.repeat(20) + 'b', 'a'.repeat(200))).toBe(false)
    expect(ignores('**/'.repeat(20) + 'zz', Array(100).fill('a').join('/'))).toBe(false)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

/** Whether git is there to compare with. */
function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

describe.runIf(hasGit())('the same answers as git', () => {
  let repo: string
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'rl-gitignore-'))
    execFileSync('git', ['init', '-q'], { cwd: repo })
  })
  afterAll(() => rmSync(repo, { recursive: true, force: true }))

  it.each([
    ['log[!0-9].txt', ['logx.txt', 'log1.txt', 'log!.txt']],
    ['log[^0-9].txt', ['logx.txt', 'log1.txt']],
    ['\\#x\n\\!y\n#z', ['#x', '!y', '#z']],
    ['a\\+b\\[c', ['a+b[c']],
    ['foo\\ \nbar  ', ['foo ', 'foo', 'bar']],
    ['[[:digit:]].txt\n[[:upper:]_]x', ['1.txt', 'a.txt', '_x', '-x']],
    ['x[\ny', ['x[', 'x', 'y']],
    ['[]-]z', [']z', '-z', 'az']],
    ['[a-c-]q', ['bq', '-q', 'dq']],
    ['a[/]b', ['a/b']],
    ['a?b', ['a/b', 'axb']],
    ['\uFEFFsecret.txt', ['secret.txt']],
    ['Secret.txt\n[A-C]up', ['secret.txt', 'SECRET.TXT', 'bup']],
    ['a/**', ['a/b.txt', 'a/b/c', 'b/a/c']],
    ['a/**/b', ['a/b', 'a/x/b', 'a/x/y/b', 'ab']],
    ['**/deep/f', ['deep/f', 'x/y/deep/f', 'xdeep/f']],
    ['foo**bar', ['fooxbar', 'foo/bar', 'x/fooxbar']],
    ['doc/*.txt', ['doc/a.txt', 'doc/x/a.txt', 'x/doc/a.txt']],
    ['build/', ['build/x', 'src/build/x', 'build']],
    ['/top.txt', ['top.txt', 'sub/top.txt']],
    ['*.log\n!keep.log', ['a.log', 'keep.log', 'x/keep.log']],
    ['node_modules\r\ndist\r\n', ['node_modules/a', 'x/dist/a', 'distx']],
    ['**', ['a', 'a/b']],
    ['*.min.*', ['a.min.js', 'x/a.min.css.map', 'a.js']]
  ])('%j', (gitignore, paths) => {
    writeFileSync(join(repo, '.gitignore'), gitignore)
    const git = paths.filter((path) => {
      try {
        execFileSync('git', ['check-ignore', '-q', '--no-index', '--', path], { cwd: repo, stdio: 'ignore' })
        return true
      } catch {
        return false
      }
    })
    const rules = parseGitignore(gitignore)
    const ours = paths.filter((path) => {
      const parts = path.split('/')
      // Searches never go into an ignored folder, so its files count as ignored.
      return parts.some((_, i) => isIgnoredByGitignore(parts.slice(0, i + 1).join('/'), i < parts.length - 1, rules))
    })
    expect(ours).toEqual(git)
  })
})
