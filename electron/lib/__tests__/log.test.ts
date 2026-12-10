import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios'
import {
  LOG_MAX_BYTES,
  addLogSecretSource,
  cleanText,
  describeError,
  flushLog,
  formatEntry,
  initLog,
  log,
  receiveForwardedLog,
  resetLogForTests,
  setLogForwarder,
  setLogHomeFolder,
  type ForwardedLogEntry
} from '../log'
import { describeEmptyTitle, describeToolArguments } from '../../services/LlmService'

// Real-shaped values. None of them is a real credential.
// Put together at run time: written out whole, it trips GitHub's secret scanning on push.
const OPENROUTER_KEY = ['sk', 'or', 'v1', '3f9c2a7be41d8c06a5f7e29b1c4d08e6f3a2b9c7d5e1f0a4b8c2d6e9f1a3b5c7'].join('-')
const SERPAPI_KEY = '9b2f6e1d4c8a3f7e0b5d2c9a6e1f4b8d3c7a0e5f2b9d6c1a4e8f3b7d0c5a2e9f'
const BLOB_ID = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
const CHAT_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
/** An OAuth access token with no recognizable shape: only the exact match can catch it. */
const MCP_ACCESS_TOKEN = 'q7Zr2mPx9LwT4vKsN8bYh3Jd'
/** A value an MCP server's `${env:...}` reference resolved to. */
const ENV_VALUE = 'Wq4nT8vLp2Xz6Hc1Rb'

const dirs: string[] = []

function tempLog(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rl-log-'))
  dirs.push(dir)
  return join(dir, 'app.log')
}

async function logged(path: string): Promise<string> {
  await flushLog()
  return existsSync(path) ? readFileSync(path, 'utf-8') : ''
}

afterEach(() => {
  resetLogForTests()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('log file', () => {
  it('writes one line per entry with scope and details', async () => {
    const path = tempLog()
    initLog(path)
    log.warn('title', 'No title', { model: 'z-ai/glm', textChars: 0, truncated: true, skipped: undefined })
    expect(await logged(path)).toMatch(
      /^\d{4}-\d\d-\d\dT[\d:.]+Z WARN {2}\[title\] No title \| model=z-ai\/glm textChars=0 truncated=true\n$/
    )
  })

  it('writes entries logged before it started', async () => {
    log.error('app', 'early failure')
    const path = tempLog()
    initLog(path)
    log.info('app', 'later')
    const lines = (await logged(path)).trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('ERROR [app] early failure')
    expect(lines[1]).toContain('INFO  [app] later')
  })

  it('writes asynchronously: nothing is on disk until the buffer is flushed', async () => {
    const path = tempLog()
    initLog(path)
    log.info('app', 'buffered')
    expect(existsSync(path)).toBe(false)
    expect(await logged(path)).toContain('buffered')
  })

  it('indents multi-line values under the entry', () => {
    const text = formatEntry(new Date(0), 'error', 'mcp', 'Could not connect', { error: 'spawn failed\nline two', name: 'my server' })
    expect(text).toBe(
      '1970-01-01T00:00:00.000Z ERROR [mcp] Could not connect | name="my server"\n' +
      '    error:\n' +
      '      spawn failed\n' +
      '      line two\n'
    )
  })

  it('logs objects in details as [object], never their contents', () => {
    const text = formatEntry(new Date(0), 'info', 'x', 'y', { body: { apiKey: 'abc', messages: ['hi'] }, list: ['a', 2] })
    expect(text).toContain('body=[object]')
    expect(text).toContain('list=a,2')
  })
})

describe('rotation', () => {
  it('renames app.log to app.log.1 once a write takes it past 5 MB', async () => {
    const path = tempLog()
    writeFileSync(path, 'x'.repeat(LOG_MAX_BYTES - 200) + '\n')
    writeFileSync(`${path}.1`, 'old rotated file\n')
    initLog(path)

    log.info('app', 'still under the limit')
    await flushLog()
    expect(statSync(path).size).toBeLessThan(LOG_MAX_BYTES)
    expect(readFileSync(`${path}.1`, 'utf-8')).toBe('old rotated file\n')

    log.info('app', 'this entry takes the file past the limit '.repeat(4))
    await flushLog()
    expect(existsSync(path)).toBe(false)
    const rotated = readFileSync(`${path}.1`, 'utf-8')
    expect(rotated.length).toBeGreaterThanOrEqual(LOG_MAX_BYTES)
    expect(rotated).toContain('this entry takes the file past the limit')
    expect(rotated).not.toContain('old rotated file')

    log.info('app', 'first entry of the fresh file')
    const fresh = await logged(path)
    expect(fresh.trim().split('\n')).toHaveLength(1)
    expect(fresh).toContain('first entry of the fresh file')
  })

  it('rotates a file already past the limit before its first write', async () => {
    const path = tempLog()
    writeFileSync(path, 'y'.repeat(LOG_MAX_BYTES + 10))
    initLog(path)
    log.info('app', 'new')
    expect((await logged(path)).trim()).toMatch(/INFO {2}\[app\] new$/)
    expect(statSync(`${path}.1`).size).toBe(LOG_MAX_BYTES + 10)
  })
})

describe('redaction', () => {
  it('redacts a real-shaped OpenRouter key by its shape', async () => {
    const path = tempLog()
    initLog(path)
    log.error('provider', `Request failed: invalid key ${OPENROUTER_KEY} (401)`, { apiError: `key ${OPENROUTER_KEY} revoked` })
    const text = await logged(path)
    expect(text).not.toContain(OPENROUTER_KEY)
    expect(text).not.toContain('3f9c2a7be41d8c06')
    expect(text).toContain('[redacted]')
  })

  it('redacts a SerpAPI key by exact match; ids of the same shape stay', async () => {
    const path = tempLog()
    initLog(path)
    addLogSecretSource('settings', () => [SERPAPI_KEY])
    log.warn('tool', 'web_search failed', { error: `key ${SERPAPI_KEY} rejected`, blob: BLOB_ID, conversationId: CHAT_ID })
    const text = await logged(path)
    expect(text).not.toContain(SERPAPI_KEY)
    expect(text).toContain(`blob=${BLOB_ID}`)
    expect(text).toContain(`conversationId=${CHAT_ID}`)
  })

  it('keeps a SerpAPI URL to its host: no path, no query, no key', async () => {
    const path = tempLog()
    initLog(path)
    log.error('tool', `GET https://serpapi.com/search.json?engine=google&q=tenant+rights&api_key=${SERPAPI_KEY} failed`)
    const text = await logged(path)
    expect(text).toContain('GET serpapi.com failed')
    expect(text).not.toContain(SERPAPI_KEY)
    expect(text).not.toContain('search.json')
    expect(text).not.toContain('tenant')
  })

  it('redacts saved MCP OAuth tokens and resolved ${env:} values by exact match', async () => {
    const path = tempLog()
    initLog(path)
    addLogSecretSource('mcp', () => [MCP_ACCESS_TOKEN, ENV_VALUE])
    log.error('mcp', `Could not connect to "Notes": server said token ${MCP_ACCESS_TOKEN} expired`, {
      stderr: `started with NOTES_KEY=${ENV_VALUE}\nlistening`
    })
    const text = await logged(path)
    expect(text).not.toContain(MCP_ACCESS_TOKEN)
    expect(text).not.toContain(ENV_VALUE)
  })

  it('hides a header secret on its own as well as with its scheme', () => {
    addLogSecretSource('customTools', () => [`Bearer ${MCP_ACCESS_TOKEN}`])
    expect(cleanText(`token was ${MCP_ACCESS_TOKEN}`)).toBe('token was [redacted]')
  })
})

describe('errors', () => {
  function axiosErrorWithHeaders(): AxiosError {
    const config = {
      url: `https://serpapi.com/search.json?q=private&api_key=${SERPAPI_KEY}`,
      method: 'get',
      headers: new AxiosHeaders({ Authorization: `Bearer ${OPENROUTER_KEY}`, 'X-Session': MCP_ACCESS_TOKEN })
    } as InternalAxiosRequestConfig
    return new AxiosError('Request failed with status code 401', 'ERR_BAD_REQUEST', config, {}, {
      status: 401,
      statusText: 'Unauthorized',
      headers: {},
      config,
      data: { error: { message: 'bad key' } }
    })
  }

  it('logs an axios error as message, code, status and stack, never its config or headers', async () => {
    const path = tempLog()
    initLog(path)
    const err = axiosErrorWithHeaders()
    log.error('provider', 'Request failed', describeError(err))
    const text = await logged(path)
    expect(text).toContain('error="Request failed with status code 401"')
    expect(text).toContain('code=ERR_BAD_REQUEST')
    expect(text).toContain('status=401')
    expect(text).not.toContain(MCP_ACCESS_TOKEN)
    expect(text).not.toContain(OPENROUTER_KEY)
    expect(text).not.toContain('X-Session')
    expect(text).not.toContain('private')
  })

  it('walks the cause chain the same way', async () => {
    const path = tempLog()
    initLog(path)
    const err = new Error('Title request failed', { cause: new Error('Provider error', { cause: axiosErrorWithHeaders() }) })
    log.error('title', 'Failed', describeError(err))
    const text = await logged(path)
    expect(text).toContain('cause="Provider error <- AxiosError: Request failed with status code 401, code ERR_BAD_REQUEST, status 401"')
    expect(text).not.toContain(MCP_ACCESS_TOKEN)
    expect(text).not.toContain('X-Session')
  })

  it('logs a thrown non-error value without its contents', () => {
    expect(describeError({ headers: { Authorization: MCP_ACCESS_TOKEN } })).toEqual({ error: '[non-error value]' })
    expect(describeError('plain')).toEqual({ error: 'plain' })
  })
})

describe('control characters', () => {
  it('strips ANSI escapes and control characters so no entry can fake another line', async () => {
    const path = tempLog()
    initLog(path)
    const fake = '\r\n2026-01-01T00:00:00.000Z ERROR [app] fake entry'
    log.warn('popup', `\u001b[31mred\u001b[0m text\u0007${fake}\u2028${fake}\u202e`, { stderr: `a\u0000b${fake}` })
    const text = await logged(path)
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e]/)
    expect(text).toContain('red text')
    // Every line is an entry's first line or indented under one.
    const lines = text.trimEnd().split('\n')
    expect(lines[0]).toMatch(/^\d{4}-.*WARN {2}\[popup\] red text$/)
    for (const line of lines.slice(1)) expect(line.startsWith('    ')).toBe(true)
  })
})

describe('home folder', () => {
  it('shows the home folder as ~ in paths, file URLs and stack traces, in any letter case', async () => {
    const path = tempLog()
    initLog(path)
    setLogHomeFolder('C:\\Users\\alice')
    const err = new Error('boom')
    err.stack = [
      'Error: boom',
      '    at onChunk (file:///C:/Users/alice/dev/red-ledger/out/main/main.js:6846:14)',
      '    at read (C:\\Users\\Alice\\AppData\\Local\\Programs\\red-ledger\\resources\\app.asar\\out\\main\\main.js:10:2)'
    ].join('\n')
    log.error('title', 'Could not read c:\\users\\ALICE\\notes.txt', describeError(err))
    const text = await logged(path)
    expect(text).not.toMatch(/alice/i)
    expect(text).toContain('Could not read ~\\notes.txt')
    expect(text).toContain('file:///~/dev/red-ledger/out/main/main.js:6846:14')
    expect(text).toContain('at read (~\\AppData\\Local\\Programs')
  })

  it('leaves a different folder that only starts with the same name', () => {
    setLogHomeFolder('C:\\Users\\al')
    expect(cleanText('C:\\Users\\alice\\x and C:\\Users\\al\\y')).toBe('C:\\Users\\alice\\x and ~\\y')
  })

  it('works for Unix home folders too', () => {
    setLogHomeFolder('/home/alice')
    expect(cleanText('at /home/alice/app/main.js:1:2')).toBe('at ~/app/main.js:1:2')
  })
})

describe('forwarded entries', () => {
  it('a worker forwards cleaned entries instead of writing', () => {
    const sent: ForwardedLogEntry[] = []
    setLogForwarder((entry) => sent.push(entry))
    log.warn('DocumentTextService', 'Could not extract pdf text', { error: `bad file at https://example.org/a.pdf?token=${MCP_ACCESS_TOKEN}`, size: 3 })
    expect(sent).toEqual([{
      level: 'warn',
      scope: 'DocumentTextService',
      message: 'Could not extract pdf text',
      details: { error: 'bad file at example.org', size: 3 }
    }])
  })

  it('the main process writes what a runner sent, keeping only primitive details', async () => {
    const path = tempLog()
    initLog(path)
    receiveForwardedLog({ level: 'warn', scope: 'console', message: 'Warning: bad XRef', details: { n: 2, obj: { a: 1 } } }, 'documents runner')
    receiveForwardedLog('not an entry', 'documents runner')
    const text = await logged(path)
    expect(text.trim().split('\n')).toHaveLength(1)
    expect(text).toMatch(/WARN {2}\[console\] Warning: bad XRef \| from="documents runner" n=2\n$/)
  })
})

describe('metadata helpers', () => {
  it('describes tool arguments by name and size only', () => {
    expect(describeToolArguments({ url: 'https://example.org/private', max_chars: 4000, tags: ['a', 'b'] }))
      .toBe('url:27,max_chars:4,tags:9')
    expect(describeToolArguments(null)).toBeUndefined()
  })

  it('names why a title request gave nothing', () => {
    expect(describeEmptyTitle({ textChars: 0, thinkingChars: 120, truncated: true })).toMatch(/whole token budget reasoning/)
    expect(describeEmptyTitle({ textChars: 0, thinkingChars: 0, truncated: true })).toMatch(/hidden reasoning/)
    expect(describeEmptyTitle({ textChars: 0, thinkingChars: 0, truncated: false })).toBe('the model sent no text')
    expect(describeEmptyTitle({ textChars: 5, thinkingChars: 0, truncated: false })).toMatch(/no usable title/)
  })
})
