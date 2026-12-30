import { describe, expect, it } from 'vitest'
import { LlmService, MAX_PARALLEL_TOOL_CALLS, MAX_TOOL_CALLS, runWithinLimits, type ToolExecutor, addCacheUsage, addRequestCost, addToolCost, emptyReplyCost, hasReportedCost, buildPastReplyMessages, needsReasoningReplay, buildToolCallBudgetNotice, estimateUsage, fitToolResultsToContext, formatMessageTime, dropOldestToFit, titlePromptText, TITLE_PROMPT_MAX_CHARS } from '../LlmService'
import { parseStoredToolCalls } from '../../../src/lib/storedToolCalls'
import { sanitizeSettings } from '../SettingsService'
import { BaseLLMProvider, CONTEXT_FULL_NOTICE, TRUNCATED_REPLY_NOTICE, readContextLength, reportedUsageChunk } from '../../lib/providers/base'
import type { LLMMessage, ProviderSendOptions } from '../../lib/providers/base'
import { registerProvider } from '../../lib/providers/registry'
import { registerTool } from '../../lib/tools/registry'
import { FETCH_URL_PARALLEL, SEARCH_API_PARALLEL } from '../../lib/tools/searchShared'
// The real file tools, for their Strict Mode policy (the test executor stands in for running them).
import '../../lib/tools/readFile'
import '../../lib/tools/grepFiles'
import { detectFileType } from '../../lib/fileType'
import type { Attachment, LLMRequest, StreamChunk, ToolCall } from '../../../src/types'

function createService(): LlmService {
  return new LlmService({
    getSettings: () => ({} as never),
    getSystemPrompt: () => ''
  })
}

function invokeBuildOrgSearchToolDescription(service: LlmService, orgSite: string): string {
  const internal = service as unknown as {
    buildOrgSearchToolDescription: (value: string | undefined) => string
  }
  return internal.buildOrgSearchToolDescription(orgSite)
}

function invokeBuildTextAttachmentBlocks(service: LlmService, attachments: Attachment[]): string {
  const internal = service as unknown as {
    buildTextAttachmentBlocks: (value: Attachment[]) => string[]
  }
  return internal.buildTextAttachmentBlocks(attachments).join('\n\n')
}

describe('LlmService org_search tool description', () => {
  it('includes the configured org site and effective site operator', () => {
    const service = createService()
    const description = invokeBuildOrgSearchToolDescription(service, 'reuters.com')

    expect(description).toContain('Current org_search site setting: "reuters.com"')
    expect(description).toContain('effective filter: site:reuters.com')
  })

  it('normalizes URL org sites to hostname for the effective site operator', () => {
    const service = createService()
    const description = invokeBuildOrgSearchToolDescription(
      service,
      'https://www.reuters.com/world/business?foo=1'
    )

    expect(description).toContain(
      'Current org_search site setting: "https://www.reuters.com/world/business?foo=1"'
    )
    expect(description).toContain('effective filter: site:www.reuters.com')
  })

  it('reports when org site is not set', () => {
    const service = createService()
    const description = invokeBuildOrgSearchToolDescription(service, '   ')

    expect(description).toContain('Current org_search site setting: not set')
  })
})

describe('LlmService text attachment formatting', () => {
  it('renders text attachments as strict tags with type, line and byte metadata', () => {
    const service = createService()
    const content = 'Workers of the world,\nunite!'
    const result = invokeBuildTextAttachmentBlocks(service, [
      { kind: 'text', name: 'manifesto.txt', content }
    ])

    expect(result).toContain('<attached_file name="manifesto.txt" type="text" lines="2" bytes="28">')
    expect(result).not.toContain('md5')
    expect(result).toContain(content)
    expect(result).toContain('</attached_file>')
    expect(result).not.toContain('```')
  })

  it('escapes attachment names and ignores image attachments', () => {
    const service = createService()
    const result = invokeBuildTextAttachmentBlocks(service, [
      { kind: 'text', name: 'dialectics "v1" <draft>&.md', content: 'line one' },
      { kind: 'image', name: 'poster.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' }
    ])

    expect(result).toContain('name="dialectics &quot;v1&quot; &lt;draft&gt;&amp;.md"')
    expect((result.match(/<attached_file /g) || []).length).toBe(1)
    expect(result).not.toContain('poster.png')
  })
})

describe('LlmService tool call budget', () => {
  it('only produces a notice when a warning threshold is crossed', () => {
    expect(buildToolCallBudgetNotice(0, 24)).toBeNull()
    expect(buildToolCallBudgetNotice(23, 26)).toContain('used=26')
    expect(buildToolCallBudgetNotice(25, 39)).toBeNull()
    expect(buildToolCallBudgetNotice(39, 40)).toContain('used=40')
    expect(buildToolCallBudgetNotice(49, 50)).toContain(`limit=${MAX_TOOL_CALLS}`)
    expect(buildToolCallBudgetNotice(74, 75)).toContain('reached the tool call limit')
    expect(buildToolCallBudgetNotice(75, 75)).toBeNull()
  })

  function createLoopingService(stopWhenLimited: boolean) {
    const roundsSeen: LLMMessage[][] = []

    class LoopingProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        roundsSeen.push([...options.messages])
        const last = options.messages[options.messages.length - 1]
        const limited = typeof last?.content === 'string' && last.content.includes('LIMIT_REACHED')
        queueMicrotask(() => {
          if (!(stopWhenLimited && limited)) {
            options.onChunk({
              type: 'tool_call',
              toolCall: { id: `call-${roundsSeen.length}`, name: 'noop', arguments: {} }
            })
          } else {
            options.onChunk({ type: 'text', content: 'Final answer' })
          }
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }

      async listModels() {
        return []
      }
    }

    registerProvider({
      name: 'openai',
      displayName: 'Looping',
      defaultBaseUrl: '',
      factory: () => new LoopingProvider('', '')
    })

    const service = new LlmService({
      getSettings: () => sanitizeSettings(undefined),
      getSystemPrompt: () => 'system'
    })
    const chunks: StreamChunk[] = []
    const run = () => service.orchestrateStream(
      {
        conversationId: 'c1',
        messages: [{ role: 'user', content: 'research', timestamp: '2026-01-01T00:00:00.000Z' }],
        model: 'test',
        provider: 'openai'
      },
      'stream-1',
      { send: (chunk) => chunks.push(chunk) },
      async (tc) => ({ ...tc, result: { ok: true } })
    )

    return { run, chunks, roundsSeen }
  }

  function toolMessages(messages: LLMMessage[]): string[] {
    return messages
      .filter((m) => m.role === 'tool')
      .map((m) => (typeof m.content === 'string' ? m.content : ''))
  }

  it('warns the model at thresholds and stops a model that ignores the hard limit', async () => {
    const { run, chunks, roundsSeen } = createLoopingService(false)
    await run()

    const finalHistory = toolMessages(roundsSeen[roundsSeen.length - 1])
    const noticeIndexes = finalHistory
      .map((content, index) => (content.includes('[system: tool_call_budget') ? index + 1 : null))
      .filter((value) => value !== null)
    expect(noticeIndexes).toEqual([25, 40, 50, 75])

    const limited = chunks.filter((c) =>
      c.type === 'tool_result'
      && (c.toolCall?.result as { code?: string } | undefined)?.code === 'LIMIT_REACHED'
    )
    expect(limited).toHaveLength(2)
    expect(chunks.filter((c) => c.type === 'notice')).toHaveLength(1)
    expect(chunks.some((c) => c.type === 'error')).toBe(true)
    expect(chunks[chunks.length - 1].type).toBe('done')
  })

  it('lets the model finish normally after reaching the limit', async () => {
    const { run, chunks } = createLoopingService(true)
    await run()

    expect(chunks.some((c) => c.type === 'error')).toBe(false)
    expect(chunks.some((c) => c.type === 'text' && c.content === 'Final answer')).toBe(true)
    expect(chunks[chunks.length - 1].type).toBe('done')
  })
})

describe('LlmService tool call history', () => {
  it('keeps past tool results, ids and offsets when parsing stored calls', () => {
    const toolCalls = parseStoredToolCalls(JSON.stringify([
      { id: '1', name: 'web_search', arguments: { query: 'archipelago paint' }, result: { results: ['big payload'] }, contentOffset: 4 },
      { id: '2', name: 'read_file', arguments: { path: 'a.txt' } },
      { name: 42 }
    ]))

    expect(toolCalls).toEqual([
      { id: '1', name: 'web_search', arguments: { query: 'archipelago paint' }, result: { results: ['big payload'] }, contentOffset: 4 },
      { id: '2', name: 'read_file', arguments: { path: 'a.txt' } }
    ])
    expect(parseStoredToolCalls(undefined)).toBeUndefined()
    expect(parseStoredToolCalls('not json')).toBeUndefined()
  })

  it('rebuilds each round of an earlier reply with its full results', () => {
    const content = 'Searching. Reading the page. It is blue.'
    const messages = buildPastReplyMessages(content, [
      { id: 'tool_0', name: 'web_search', arguments: { query: 'sky' }, result: { results: ['sky.example'] }, contentOffset: 11 },
      { id: 'tool_0', name: 'fetch_url', arguments: { url: 'https://sky.example' }, result: { text: 'The sky is blue.' }, contentOffset: 29 },
      { id: 'tool_1', name: 'read_file', arguments: { path: 'notes.md' }, contentOffset: 29 }
    ])

    expect(messages.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant', 'tool', 'tool', 'assistant'])
    expect(messages[0]).toMatchObject({ content: 'Searching. ', tool_calls: [{ id: 'tool_0', function: { name: 'web_search' } }] })
    expect(messages[1]).toEqual({ role: 'tool', content: '{"results":["sky.example"]}', tool_call_id: 'tool_0' })

    // A repeated id is made unique, and each result still answers its own call.
    const secondRound = messages[2].tool_calls!
    expect(messages[2].content).toBe('Reading the page. ')
    expect(secondRound.map((tc) => tc.function.name)).toEqual(['fetch_url', 'read_file'])
    expect(secondRound[0].id).not.toBe('tool_0')
    expect(messages[3]).toMatchObject({ content: '{"text":"The sky is blue."}', tool_call_id: secondRound[0].id })
    expect(messages[4].tool_call_id).toBe('tool_1')
    expect(messages[4].content).toContain('did not finish')

    expect(messages[5]).toEqual({ role: 'assistant', content: 'It is blue.' })
  })

  it('replays an earlier reply exactly as its last live request sent it, budget notices included', async () => {
    // Two calls per round with no text between rounds, so rounds share a place
    // in the text; 30 calls cross the 25-call notice.
    const ROUNDS = 15
    class ScriptedProvider extends BaseLLMProvider {
      requests: LLMMessage[][] = []
      sendStreaming(options: ProviderSendOptions) {
        this.requests.push(JSON.parse(JSON.stringify(options.messages)))
        const round = this.requests.length
        queueMicrotask(() => {
          if (round === 1) options.onChunk({ type: 'text', content: 'Looking. ' })
          if (round <= ROUNDS) {
            options.onChunk({ type: 'tool_call', toolCall: { id: `r${round}a`, name: 'noop', arguments: { n: round } } })
            options.onChunk({ type: 'tool_call', toolCall: { id: `r${round}b`, name: 'noop', arguments: { n: round } } })
          } else {
            options.onChunk({ type: 'text', content: 'Done.' })
          }
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    const provider = new ScriptedProvider('', '')
    registerProvider({ name: 'openai', displayName: 'Scripted', defaultBaseUrl: '', factory: () => provider })
    registerTool({
      definition: { type: 'function', function: { name: 'noop', description: 'Does nothing', parameters: { type: 'object' } } },
      execute: async () => ({ ok: true })
    })
    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system', timeZone: 'UTC' })
    const prompt = { role: 'user' as const, content: 'research', timestamp: '2026-01-01T00:00:00.000Z' }

    // Turn 1, saved the way TurnService saves a reply.
    let content = ''
    let saved: ToolCall[] = []
    await service.orchestrateStream(
      { conversationId: 'c1', model: 'test', provider: 'openai', messages: [prompt] },
      'replay-1',
      {
        send: (chunk) => {
          if (chunk.type === 'text') content += chunk.content ?? ''
          if (chunk.type === 'tool_call' && chunk.toolCall) saved.push({ ...chunk.toolCall, contentOffset: content.length })
          if (chunk.type === 'tool_result' && chunk.toolCall) {
            const result = chunk.toolCall
            saved = saved.map((tc) => (tc.id === result.id ? { ...result, contentOffset: tc.contentOffset } : tc))
          }
        }
      },
      async (tc) => ({ ...tc, result: { ok: true } })
    )
    const lastLive = provider.requests[provider.requests.length - 1]
    expect(lastLive.some((m) => m.role === 'tool' && String(m.content).includes('[system: tool_call_budget used=26'))).toBe(true)

    // Turn 2 starts from the saved reply.
    // Read back as TurnService reads it: the parser must keep each call's round.
    const stored = parseStoredToolCalls(JSON.stringify(saved))!
    await service.orchestrateStream(
      {
        conversationId: 'c1',
        model: 'test',
        provider: 'openai',
        messages: [prompt, { role: 'assistant', content, toolCalls: stored, timestamp: '2026-01-01T00:00:01.000Z' }, { ...prompt, content: 'more' }]
      },
      'replay-2',
      { send: () => {} },
      async (tc) => ({ ...tc, result: { ok: true } })
    )
    const replayed = provider.requests[ROUNDS + 1]
    expect(replayed.slice(0, lastLive.length)).toEqual(lastLive)
  })

  it('keeps rounds with no text between them apart, and an unfinished call with its round', () => {
    const messages = buildPastReplyMessages('Done.', [
      { id: 'a', name: 'web_search', arguments: {}, result: { ok: 1 }, round: 1, contentOffset: 0 },
      { id: 'b', name: 'fetch_url', arguments: {}, result: { ok: 2 }, round: 2, contentOffset: 0 },
      // Stopped before it ran: no result and no round recorded.
      { id: 'c', name: 'fetch_url', arguments: {}, contentOffset: 0 }
    ], new Set(), ['first', 'second', 'closing'])

    expect(messages.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant', 'tool', 'tool', 'assistant'])
    expect(messages[0].tool_calls!.map((tc) => tc.id)).toEqual(['a'])
    expect(messages[2].tool_calls!.map((tc) => tc.id)).toEqual(['b', 'c'])
    // Each round keeps its own stretch of thinking (DeepSeek).
    expect(messages.filter((m) => m.role === 'assistant').map((m) => m.reasoning_content)).toEqual(['first', 'second', 'closing'])
  })

  it('puts calls stored without an offset before the reply text', () => {
    const messages = buildPastReplyMessages('Done.', [
      { id: 'a', name: 'list_files', arguments: {}, result: { files: [] } }
    ])

    expect(messages).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'list_files', arguments: '{}' } }] },
      { role: 'tool', content: '{"files":[]}', tool_call_id: 'a' },
      { role: 'assistant', content: 'Done.' }
    ])
  })

  it('gives each replayed round its stretch of thinking when asked', () => {
    const messages = buildPastReplyMessages('Looking. Done.', [
      { id: 'a', name: 'list_files', arguments: {}, result: { files: [] }, contentOffset: 9 }
    ], new Set(), ['plan the search', 'summarize'])

    expect(messages[0]).toMatchObject({ role: 'assistant', content: 'Looking. ', reasoning_content: 'plan the search' })
    expect(messages[2]).toEqual({ role: 'assistant', content: 'Done.', reasoning_content: 'summarize' })

    const fewer = buildPastReplyMessages('Done.', [{ id: 'b', name: 'list_files', arguments: {} }], new Set(), [])
    expect(fewer[0].reasoning_content).toBe('')
  })

  it('replays reasoning only for servers that require it', () => {
    expect(needsReasoningReplay('https://api.deepseek.com')).toBe(true)
    expect(needsReasoningReplay('https://api.deepseek.com/v1')).toBe(true)
    expect(needsReasoningReplay('https://openrouter.ai/api/v1')).toBe(false)
    expect(needsReasoningReplay('https://notdeepseek.com')).toBe(false)
    expect(needsReasoningReplay(undefined)).toBe(false)
  })

  it('shortens only the oldest results, and only when a known context window would overflow', () => {
    const build = (): LLMMessage[] => [
      { role: 'system', content: 'system' },
      ...buildPastReplyMessages('Old answer.', [{ id: 'old', name: 'fetch_url', arguments: {}, result: 'x'.repeat(40_000) }]),
      ...buildPastReplyMessages('New answer.', [{ id: 'new', name: 'fetch_url', arguments: {}, result: 'y'.repeat(40_000) }])
    ]

    const unknownWindow = build()
    expect(fitToolResultsToContext(unknownWindow, [], null)).toBe(0)
    expect(unknownWindow.filter((m) => m.role === 'tool').every((m) => (m.content as string).length > 40_000)).toBe(true)

    const roomy = build()
    expect(fitToolResultsToContext(roomy, [], 200_000)).toBe(0)

    // ~20k tokens of results against a 16k window: the older one gives way.
    const tight = build()
    expect(fitToolResultsToContext(tight, [], 16_000)).toBe(1)
    const [oldResult, newResult] = tight.filter((m) => m.role === 'tool').map((m) => m.content as string)
    expect(oldResult).toContain('"shortened":true')
    expect(oldResult.length).toBeLessThan(3_000)
    expect(newResult.length).toBeGreaterThan(40_000)
  })

  it('sends past and live results in the tool\'s own text form, and errors as JSON', async () => {
    registerTool({
      definition: {
        type: 'function',
        function: { name: 'page_reader', description: 'Reads a page', parameters: { type: 'object', properties: {} } }
      },
      execute: async () => ({ text: 'unused' }),
      formatForModel: (result) => `PAGE: ${(result as { text: string }).text}`
    })

    const past = buildPastReplyMessages('Read them.', [
      { id: 'ok', name: 'page_reader', arguments: {}, result: { text: 'old page' } },
      { id: 'bad', name: 'page_reader', arguments: {}, result: { error: 'HTTP 403', code: 'HTTP_ERROR' } }
    ])
    expect(past[1].content).toBe('PAGE: old page')
    expect(past[2].content).toBe('{"error":"HTTP 403","code":"HTTP_ERROR"}')

    const seen: LLMMessage[][] = []
    class ToolThenAnswerProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        seen.push([...options.messages])
        const round = seen.length
        queueMicrotask(() => {
          if (round === 1) {
            options.onChunk({ type: 'tool_call', toolCall: { id: 'live', name: 'page_reader', arguments: {} } })
          }
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'Tool then answer', defaultBaseUrl: '', factory: () => new ToolThenAnswerProvider('', '') })

    const chunks: StreamChunk[] = []
    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    await service.orchestrateStream(
      { conversationId: 'c1', model: 'test', provider: 'openai', messages: [{ role: 'user', content: 'read it', timestamp: 't1' }] },
      'stream-format',
      { send: (chunk) => chunks.push(chunk) },
      async (tc) => ({ ...tc, result: { text: 'live page' } })
    )

    expect(seen[1].at(-1)).toEqual({ role: 'tool', content: 'PAGE: live page', tool_call_id: 'live' })
    // The renderer gets which round made the call and how long it ran, for the call's details.
    const resultChunk = chunks.find((chunk) => chunk.type === 'tool_result')
    expect(resultChunk?.toolCall).toMatchObject({ id: 'live', round: 1, result: { text: 'live page' } })
    expect(resultChunk?.toolCall?.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('replays earlier tool calls and results in the request', async () => {
    const seen: LLMMessage[][] = []
    class OneShotProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        seen.push(options.messages)
        queueMicrotask(() => options.onChunk({ type: 'done' }))
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'One shot', defaultBaseUrl: '', factory: () => new OneShotProvider('', '') })

    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    await service.orchestrateStream(
      {
        conversationId: 'c1',
        model: 'test',
        provider: 'openai',
        messages: [
          { role: 'user', content: 'what is this file?', timestamp: 't1' },
          {
            role: 'assistant',
            content: 'It is a Paint options file.',
            timestamp: 't2',
            toolCalls: [{ id: 'call_1', name: 'web_search', arguments: { query: 'paint' }, result: { results: ['paint.example'] } }]
          },
          { role: 'user', content: 'what did the search find?', timestamp: 't3' }
        ]
      },
      'stream-2',
      { send: () => {} },
      async (tc) => tc
    )

    const [, firstUser, toolRound, toolResult, reply, secondUser] = seen[0]
    expect(firstUser.content).toContain('what is this file?')
    expect(toolRound).toMatchObject({ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', function: { name: 'web_search' } }] })
    expect(toolResult).toEqual({ role: 'tool', content: '{"results":["paint.example"]}', tool_call_id: 'call_1' })
    expect(reply).toEqual({ role: 'assistant', content: 'It is a Paint options file.' })
    expect(secondUser.content).toBe('what did the search find?')
  })
})

describe('LlmService saved images', () => {
  it('sends stored images by their bytes and notes removed ones', async () => {
    const seen: LLMMessage[][] = []
    class OneShotProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        seen.push(options.messages)
        queueMicrotask(() => options.onChunk({ type: 'done' }))
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'One shot', defaultBaseUrl: '', factory: () => new OneShotProvider('', '') })

    const blobId = 'a'.repeat(64)
    const service = new LlmService({
      getSettings: () => sanitizeSettings(undefined),
      getSystemPrompt: () => 'system',
      getAttachmentBlob: (id) => id === blobId ? { mimeType: 'image/png', data: Buffer.from([1, 2, 3]) } : null
    })
    await service.orchestrateStream(
      {
        conversationId: 'c1',
        model: 'test',
        provider: 'openai',
        messages: [{
          role: 'user',
          content: 'compare these',
          timestamp: 't1',
          attachments: [
            { kind: 'image', name: 'kept.png', mimeType: 'image/png', blobId },
            { kind: 'image', name: 'gone.png', mimeType: 'image/png', removed: true }
          ]
        }]
      },
      'stream-images',
      { send: () => {} },
      async (tc) => tc
    )

    const parts = seen[0][1].content as Array<{ type: string; text?: string; image_url?: { url: string } }>
    expect(parts.filter((part) => part.type === 'image_url')).toEqual([
      { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from([1, 2, 3]).toString('base64')}` } }
    ])
    // Each image follows its label; the removed one is only named; the words come last.
    expect(parts.map((part) => part.type === 'text' ? part.text : 'IMAGE')).toEqual([
      'Image 1: kept.png',
      'IMAGE',
      'Image 2: gone.png [removed by the user to free space]\n\ncompare these'
    ])
  })
})

describe('detectFileType', () => {
  it('maps extensions, known filenames, and falls back sensibly', () => {
    expect(detectFileType('paint.yaml')).toBe('yaml')
    expect(detectFileType('options.YML')).toBe('yaml')
    expect(detectFileType('script.py')).toBe('python')
    expect(detectFileType('Dockerfile')).toBe('dockerfile')
    expect(detectFileType('.env.example')).toBe('dotenv')
    expect(detectFileType('notes.weird-ext')).toBe('weird-ext')
    expect(detectFileType('LICENSE')).toBe('text')
    expect(detectFileType('report.pdf')).toBe('pdf')
  })
})

describe('LlmService system prompt', () => {
  it('builds the system message from the conversation being answered', async () => {
    const seen: LLMMessage[][] = []

    class CapturingProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        seen.push([...options.messages])
        queueMicrotask(() => {
          options.onChunk({ type: 'text', content: 'ok' })
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }

      async listModels() {
        return []
      }
    }

    registerProvider({
      name: 'openai',
      displayName: 'Capturing',
      defaultBaseUrl: '',
      factory: () => new CapturingProvider('', '')
    })

    const prompts: Record<string, string> = { 'chat-a': 'Campaign A prompt', 'chat-b': 'Committee B prompt' }
    const service = new LlmService({
      getSettings: () => sanitizeSettings(undefined),
      getSystemPrompt: (conversationId) => prompts[conversationId]
    })

    for (const conversationId of ['chat-b', 'chat-a']) {
      await service.orchestrateStream(
        {
          conversationId,
          messages: [{ role: 'user', content: 'hi', timestamp: '2026-01-01T00:00:00.000Z' }],
          model: 'test',
          provider: 'openai'
        },
        `stream-${conversationId}`,
        { send: () => {} },
        async (tc) => tc
      )
    }

    expect(seen.map((messages) => (messages[0].content as string).split('\n\n')[1])).toEqual([
      'Committee B prompt',
      'Campaign A prompt'
    ])
  })
})

describe('LlmService cancellation', () => {
  it('stops between rounds when cancelled while a tool runs', async () => {
    let rounds = 0
    class ToolCallingProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        rounds += 1
        queueMicrotask(() => {
          options.onChunk({ type: 'tool_call', toolCall: { id: `a-${rounds}`, name: 'noop', arguments: {} } })
          options.onChunk({ type: 'tool_call', toolCall: { id: `b-${rounds}`, name: 'noop', arguments: {} } })
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'Tools', defaultBaseUrl: '', factory: () => new ToolCallingProvider('', '') })
    // Only registered tools reach the executor.
    registerTool({
      definition: { type: 'function', function: { name: 'noop', description: 'Does nothing', parameters: { type: 'object' } } },
      execute: async () => ({ ok: true })
    })

    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    const executed: string[] = []
    const chunks: StreamChunk[] = []
    await service.orchestrateStream(
      { conversationId: 'c1', model: 'test', provider: 'openai', messages: [{ role: 'user', content: 'go', timestamp: 't' }] },
      'stream-cancel',
      { send: (chunk) => chunks.push(chunk) },
      async (tc) => {
        executed.push(tc.id)
        service.cancelStream('stream-cancel')
        return { ...tc, result: { ok: true } }
      }
    )

    expect(rounds).toBe(1)
    expect(executed).toEqual(['a-1'])
    expect(chunks.some((c) => c.type === 'usage')).toBe(false)
    expect(chunks[chunks.length - 1].type).toBe('done')
  })

  it('ends the turn at once when stopped while a tool is still running', async () => {
    let rounds = 0
    class OneToolProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        rounds += 1
        queueMicrotask(() => {
          options.onChunk({ type: 'tool_call', toolCall: { id: 'slow-1', name: 'slow', arguments: {} } })
          options.onChunk({ type: 'tool_call', toolCall: { id: 'slow-2', name: 'slow', arguments: {} } })
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'Slow', defaultBaseUrl: '', factory: () => new OneToolProvider('', '') })
    registerTool({
      definition: { type: 'function', function: { name: 'slow', description: 'Never finishes', parameters: { type: 'object' } } },
      execute: () => new Promise(() => {})
    })

    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    const chunks: StreamChunk[] = []
    const signals: AbortSignal[] = []
    await service.orchestrateStream(
      { conversationId: 'c1', model: 'test', provider: 'openai', messages: [{ role: 'user', content: 'go', timestamp: 't' }] },
      'stream-stop-slow',
      { send: (chunk) => chunks.push(chunk) },
      (_tc, signal) => {
        signals.push(signal)
        setTimeout(() => service.cancelStream('stream-stop-slow'), 0)
        return new Promise(() => {})
      }
    )

    expect(rounds).toBe(1)
    // The tool was told, and only the first one ever started.
    expect(signals).toHaveLength(1)
    expect(signals[0].aborted).toBe(true)
    const results = chunks.filter((c) => c.type === 'tool_result')
    expect(results).toHaveLength(1)
    expect(results[0].toolCall?.result).toMatchObject({ code: 'CANCELLED' })
    expect(chunks[chunks.length - 1].type).toBe('done')
  })

  it('stops when cancelled while the context window is still being looked up', async () => {
    let requests = 0
    let releaseLookup: (value: number | null) => void = () => {}
    class SlowLookupProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        requests += 1
        queueMicrotask(() => options.onChunk({ type: 'done' }))
        return { abort: () => {} }
      }
      async listModels() { return [] }
      override getContextLength() {
        return new Promise<number | null>((resolve) => { releaseLookup = resolve })
      }
    }
    registerProvider({ name: 'openai', displayName: 'Slow', defaultBaseUrl: '', factory: () => new SlowLookupProvider('', '') })

    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    const chunks: StreamChunk[] = []
    const turn = service.orchestrateStream(
      { conversationId: 'c1', model: 'slow-lookup', provider: 'openai', messages: [{ role: 'user', content: 'hi', timestamp: 't' }] },
      'stream-early-stop',
      { send: (chunk) => chunks.push(chunk) },
      async (tc) => tc
    )
    service.cancelStream('stream-early-stop')
    releaseLookup(8192)
    await turn

    expect(requests).toBe(0)
    expect(chunks).toEqual([{ type: 'done' }])
  })

  it('returns no summary when compaction is cancelled during the context window lookup', async () => {
    let requests = 0
    let releaseLookup: (value: number | null) => void = () => {}
    class SlowLookupProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        requests += 1
        queueMicrotask(() => {
          options.onChunk({ type: 'text', content: 'Summary' })
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
      override getContextLength() {
        return new Promise<number | null>((resolve) => { releaseLookup = resolve })
      }
    }
    registerProvider({ name: 'openai', displayName: 'Slow', defaultBaseUrl: '', factory: () => new SlowLookupProvider('', '') })

    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    const result = service.compactConversation(
      { conversationId: 'c1', model: 'slow-compact', provider: 'openai', messages: [{ role: 'user', content: 'hi', timestamp: 't' }] },
      'compact-early-stop'
    )
    service.cancelStream('compact-early-stop')
    releaseLookup(8192)

    expect(await result).toBeNull()
    expect(requests).toBe(0)
  })

  it('ignores a cancel for a channel that is not streaming', () => {
    expect(() => createService().cancelStream('unknown')).not.toThrow()
  })
})

describe('LlmService context usage', () => {
  function createUsageService(reported: StreamChunk | null, contextLength: number | null) {
    class UsageProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        queueMicrotask(() => {
          options.onChunk({ type: 'text', content: 'Hello there' })
          if (reported) options.onChunk(reported)
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
      override async getContextLength() { return contextLength }
    }
    registerProvider({ name: 'openai', displayName: 'Usage', defaultBaseUrl: '', factory: () => new UsageProvider('', '') })

    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    const chunks: StreamChunk[] = []
    const run = () => service.orchestrateStream(
      { conversationId: 'c1', model: 'test', provider: 'openai', messages: [{ role: 'user', content: 'hi', timestamp: 't' }] },
      'stream-usage',
      { send: (chunk) => chunks.push(chunk) },
      async (tc) => tc
    )
    return { run, chunks }
  }

  it('sends the reported usage once, with the context window, before done', async () => {
    const { run, chunks } = createUsageService(reportedUsageChunk(1200, 30), 8192)
    await run()

    const usageChunks = chunks.filter((c) => c.type === 'usage')
    expect(usageChunks).toHaveLength(1)
    expect(usageChunks[0].usage).toEqual({ promptTokens: 1200, completionTokens: 30, contextLength: 8192, estimated: false })
    expect(chunks[chunks.length - 2].type).toBe('usage')
    expect(chunks[chunks.length - 1].type).toBe('done')
  })

  it('estimates usage when the provider reports none', async () => {
    const { run, chunks } = createUsageService(null, null)
    await run()

    const usage = chunks.find((c) => c.type === 'usage')?.usage
    expect(usage?.estimated).toBe(true)
    expect(usage?.contextLength).toBeNull()
    expect(usage?.promptTokens).toBeGreaterThan(0)
    expect(usage?.completionTokens).toBe(Math.ceil('Hello there'.length / 4))
  })

  it('shortens old tool results on the first request after launch', async () => {
    const sent: LLMMessage[][] = []
    class SmallWindowProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        sent.push(options.messages.map((m) => ({ ...m })))
        queueMicrotask(() => options.onChunk({ type: 'done' }))
        return { abort: () => {} }
      }
      async listModels() { return [] }
      override async getContextLength() { return 16_000 }
    }
    registerProvider({ name: 'openai', displayName: 'Small', defaultBaseUrl: '', factory: () => new SmallWindowProvider('', '') })

    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    const chunks: StreamChunk[] = []
    await service.orchestrateStream(
      {
        conversationId: 'c1',
        model: 'small',
        provider: 'openai',
        messages: [
          { role: 'user', content: 'read it', timestamp: 't' },
          { role: 'assistant', content: 'Done.', timestamp: 't', toolCalls: [{ id: 'a', name: 'fetch_url', arguments: {}, result: 'x'.repeat(100_000) }] },
          { role: 'user', content: 'and now?', timestamp: 't' }
        ]
      },
      'stream-fit',
      { send: (chunk) => chunks.push(chunk) },
      async (tc) => tc
    )

    const toolMessage = sent[0].find((m) => m.role === 'tool')!
    expect((toolMessage.content as string).length).toBeLessThan(5_000)
    expect(chunks.some((c) => c.type === 'notice' && c.content?.startsWith('Shortened 1 older tool result'))).toBe(true)
  })

  it('counts text, tool calls and images in an estimate', () => {
    const estimate = estimateUsage(
      [
        { role: 'user', content: [{ type: 'text', text: 'x'.repeat(400) }, { type: 'image_url', image_url: { url: 'data:' } }] },
        { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'read', arguments: '{}' } }] }
      ],
      [],
      ''
    )
    // 400 text + "read{}" + "[]" tool definitions = 408 chars -> 102 tokens, plus one image.
    expect(estimate.promptTokens).toBe(102 + 1000)
    expect(estimate.completionTokens).toBe(0)
  })

  it('ignores missing or zero reported usage', () => {
    expect(reportedUsageChunk(undefined, 5)).toBeNull()
    expect(reportedUsageChunk(0, 5)).toBeNull()
    expect(reportedUsageChunk(10, undefined)?.usage?.completionTokens).toBe(0)
  })
})

describe('readContextLength', () => {
  it('reads the field each server uses and prefers the loaded window', () => {
    expect(readContextLength({ id: 'm', context_length: 128000 })).toBe(128000)
    expect(readContextLength({ id: 'm', max_model_len: 32768 })).toBe(32768)
    expect(readContextLength({ id: 'm', max_context_length: 131072, loaded_context_length: 8192 })).toBe(8192)
    expect(readContextLength({ key: 'm', max_context_length: 131072, loaded_instances: [{ config: { context_length: 4096 } }] })).toBe(4096)
    expect(readContextLength({ id: 'gpt-x' })).toBeNull()
    expect(readContextLength(undefined)).toBeNull()
  })
})

describe('LlmService request format', () => {
  /** Registers a provider that records each request; `reply` decides what each round streams back. */
  function captureRequests(reply?: (options: ProviderSendOptions, round: number) => void) {
    const seen: LLMMessage[][] = []
    class CapturingProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        seen.push(options.messages.map((message) => ({ ...message })))
        const round = seen.length
        queueMicrotask(() => {
          if (reply) reply(options, round)
          else options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'Capturing', defaultBaseUrl: '', factory: () => new CapturingProvider('', '') })
    return seen
  }

  function chicagoService() {
    return new LlmService({
      getSettings: () => sanitizeSettings(undefined),
      getSystemPrompt: () => 'system',
      timeZone: 'America/Chicago'
    })
  }

  async function run(service: LlmService, messages: LLMRequest['messages']) {
    await service.orchestrateStream(
      { conversationId: 'c1', model: 'test', provider: 'openai', messages },
      'stream-format',
      { send: () => {} },
      async (tc) => ({ ...tc, result: { ok: true } })
    )
  }

  it('formats message times in local time with weekday and UTC offset', () => {
    expect(formatMessageTime('2026-10-22T14:41:05.000Z', 'America/Chicago')).toBe('Thursday, 2026-10-22 09:41 (UTC-05:00)')
    expect(formatMessageTime('2026-01-01T00:05:00.000Z', 'UTC')).toBe('Thursday, 2026-01-01 00:05 (UTC+00:00)')
    expect(formatMessageTime('not a time', 'UTC')).toBeNull()
    expect(formatMessageTime(undefined, 'UTC')).toBeNull()
  })

  it('opens each user message with its send time and names the time zone in the request metadata', async () => {
    const seen = captureRequests()
    await run(chicagoService(), [{ role: 'user', content: 'hello', timestamp: '2026-10-22T14:41:05.000Z' }])

    const [system, user] = seen[0]
    expect(system.content).toMatch(/^<request_metadata>\n/)
    expect(system.content).toMatch(/\n\nsystem$/)
    expect(system.content).toContain('time_zone: America/Chicago\n</request_metadata>\n\nsystem')
    expect(system.content).not.toContain('2026')
    expect(user.content).toBe('<sent_at>Thursday, 2026-10-22 09:41 (UTC-05:00)</sent_at>\n\nhello')
  })

  it('puts attachments before the words, each image after its label', async () => {
    const seen = captureRequests()
    await run(chicagoService(), [{
      role: 'user',
      content: 'summarize these',
      timestamp: '2026-10-22T14:41:05.000Z',
      attachments: [
        { kind: 'text', name: 'notes.md', content: 'buy paint' },
        { kind: 'image', name: 'chart.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AA==' }
      ]
    }])

    const parts = seen[0][1].content as Array<{ type: string; text?: string }>
    expect(parts.map((part) => part.type === 'text' ? part.text : 'IMAGE')).toEqual([
      '<sent_at>Thursday, 2026-10-22 09:41 (UTC-05:00)</sent_at>\n\nImage 1: chart.png',
      'IMAGE',
      '<attached_file name="notes.md" type="markdown" lines="1" bytes="9">\nbuy paint\n</attached_file>\n\nsummarize these'
    ])
  })

  it('never sends the UI placeholder, and skips replies with nothing to replay', async () => {
    const seen = captureRequests()
    await run(chicagoService(), [
      { role: 'user', content: 'q1', timestamp: '' },
      {
        role: 'assistant',
        content: '_(No text response)_',
        timestamp: '',
        toolCalls: [{ id: 'call_1', name: 'list_files', arguments: {}, result: { files: [] } }]
      },
      { role: 'user', content: 'q2', timestamp: '' },
      { role: 'assistant', content: '', timestamp: '' },
      { role: 'user', content: 'q3', timestamp: '' }
    ])

    const request = seen[0]
    expect(request.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user', 'user'])
    expect(request[2]).toMatchObject({ content: null, tool_calls: [{ id: 'call_1' }] })
    expect(JSON.stringify(request)).not.toContain('No text response')
  })

  it('sends a round\'s reasoning back with the tool calls it led to', async () => {
    const reasoning = { reasoning_details: [{ type: 'reasoning.text', text: 'Read the notes first.', index: 0 }] }
    const seen = captureRequests((options, round) => {
      if (round === 1) {
        options.onChunk({ type: 'reasoning_echo', reasoning })
        options.onChunk({ type: 'tool_call', toolCall: { id: 'call_1', name: 'read_file', arguments: { path: 'notes.md' } } })
      }
      options.onChunk({ type: 'done' })
    })
    await run(chicagoService(), [{ role: 'user', content: 'what do my notes say?', timestamp: '' }])

    expect(seen).toHaveLength(2)
    expect(seen[0].some((message) => 'reasoning_details' in message)).toBe(false)
    const toolRound = seen[1].find((message) => message.role === 'assistant')!
    expect(toolRound).toMatchObject({ tool_calls: [{ id: 'call_1' }], ...reasoning })
  })
})

describe('LlmService compaction', () => {
  function recordingProvider(reply: string, sent: Array<{ messages: LLMMessage[]; tools: unknown[] }>) {
    class RecordingProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        sent.push({ messages: options.messages.map((m) => ({ ...m })), tools: options.tools })
        queueMicrotask(() => {
          if (reply) options.onChunk({ type: 'text', content: reply })
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
      override async getContextLength() { return 100_000 }
    }
    registerProvider({ name: 'openai', displayName: 'Recording', defaultBaseUrl: '', factory: () => new RecordingProvider('', '') })
    return new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system prompt' })
  }

  const chat: LLMRequest['messages'] = [
    { role: 'user', content: 'first question', timestamp: 't' },
    { role: 'assistant', content: 'first answer', timestamp: 't' },
    { role: 'system', content: 'SUMMARY OF EARLIER', timestamp: 't' },
    { role: 'user', content: 'next question', timestamp: 't' }
  ]

  it('sends a summary in place of the messages before it', async () => {
    const sent: Array<{ messages: LLMMessage[]; tools: unknown[] }> = []
    const service = recordingProvider('ok', sent)

    await service.orchestrateStream(
      { conversationId: 'c1', model: 'm', provider: 'openai', messages: chat },
      'stream-summary',
      { send: () => {} },
      async (tc) => tc
    )

    const [system, ...rest] = sent[0].messages
    expect(system.role).toBe('system')
    expect(system.content).toContain('system prompt')
    expect(system.content).toContain('<conversation_summary>\nSUMMARY OF EARLIER\n</conversation_summary>')
    expect(rest.map((m) => m.role)).toEqual(['user'])
    expect(JSON.stringify(rest)).toContain('next question')
    expect(JSON.stringify(sent[0].messages)).not.toContain('first question')
  })

  it('tells the model which model and provider serve the chat', async () => {
    const sent: Array<{ messages: LLMMessage[]; tools: unknown[] }> = []
    const service = recordingProvider('ok', sent)

    await service.orchestrateStream(
      { conversationId: 'c1', model: 'gpt-test-1', provider: 'openai', messages: [{ role: 'user', content: 'hi', timestamp: 't' }] },
      'stream-identity',
      { send: () => {} },
      async (tc) => tc
    )

    const [system] = sent[0].messages
    expect(system.content).toContain('<request_metadata>\nmodel: gpt-test-1\nprovider: Recording\nclient: Red Ledger\n')
  })

  it('asks for a summary without tools and estimates the context left', async () => {
    const sent: Array<{ messages: LLMMessage[]; tools: unknown[] }> = []
    const service = recordingProvider('  The new summary.  ', sent)

    const result = await service.compactConversation(
      { conversationId: 'c1', model: 'm', provider: 'openai', messages: chat },
      'compact-1'
    )

    expect(result?.summary).toBe('The new summary.')
    expect(result?.usage).toMatchObject({ estimated: true, contextLength: 100_000 })
    expect(sent[0].tools).toEqual([])
    const last = sent[0].messages[sent[0].messages.length - 1]
    expect(last.role).toBe('user')
    expect(last.content).toContain('Write a summary of this conversation')
    // The earlier summary is part of what gets summarized again.
    expect(sent[0].messages[0].content).toContain('SUMMARY OF EARLIER')
  })

  it.each([TRUNCATED_REPLY_NOTICE, CONTEXT_FULL_NOTICE])('refuses a summary that was cut off (%s)', async (notice) => {
    const maxTokens: Array<number | undefined> = []
    class CutOffProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        maxTokens.push(options.maxTokens)
        queueMicrotask(() => {
          options.onChunk({ type: 'text', content: 'Half a summ' })
          options.onChunk({ type: 'notice', content: notice })
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'Cut off', defaultBaseUrl: '', factory: () => new CutOffProvider('', '') })
    const settings = { ...sanitizeSettings(undefined), maxTokensEnabled: true, maxTokens: 256 }
    const service = new LlmService({ getSettings: () => settings, getSystemPrompt: () => 'system' })

    await expect(service.compactConversation(
      { conversationId: 'c1', model: 'm', provider: 'openai', messages: chat },
      'compact-cut-off'
    )).rejects.toThrow(/cut off/)
    // The user's Max Tokens is for replies.
    expect(maxTokens).toEqual([undefined])
  })

  it('refuses an empty summary', async () => {
    const service = recordingProvider('', [])
    await expect(service.compactConversation(
      { conversationId: 'c1', model: 'm', provider: 'openai', messages: chat },
      'compact-2'
    )).rejects.toThrow(/empty summary/)
  })

  it('leaves out the oldest messages, with their tool results, to fit', () => {
    const messages: LLMMessage[] = [
      { role: 'system', content: 'system' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', content: 'x'.repeat(40_000), tool_call_id: 'a' },
      { role: 'user', content: 'recent' }
    ]

    expect(dropOldestToFit(messages, [], 8_000)).toBe(2)
    expect(messages.map((m) => m.role)).toEqual(['system', 'user'])
    expect(dropOldestToFit(messages, [], null)).toBe(0)
  })
})

describe('LlmService prompt cache use', () => {
  it('adds up cache reads and writes over a turn, and reports nothing for providers that say nothing', () => {
    const base = { completionTokens: 1, contextLength: null, estimated: false }
    let total = addCacheUsage(null, { ...base, promptTokens: 1000, cacheWriteTokens: 900 })
    total = addCacheUsage(total, { ...base, promptTokens: 1500, cachedTokens: 900, cacheWriteTokens: 500 })
    expect(total).toEqual({ requests: 2, promptTokens: 2500, readTokens: 900, writeTokens: 1400 })

    expect(addCacheUsage(null, { ...base, promptTokens: 1000 })).toBeNull()
    expect(addCacheUsage(total, { ...base, promptTokens: 1000 })).toBe(total)
  })

  it('sends the chat id as the cache key and reports the turn cache use with its final usage', async () => {
    const keys: Array<string | undefined> = []
    let round = 0
    class CachingProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        keys.push(options.cacheKey)
        round += 1
        const current = round
        queueMicrotask(() => {
          if (current === 1) {
            options.onChunk({ type: 'tool_call', toolCall: { id: 'c1', name: 'noop_cache', arguments: {} } })
            options.onChunk(reportedUsageChunk(2000, 10, { cachedTokens: 0, cacheWriteTokens: 1800 })!)
          } else {
            options.onChunk({ type: 'text', content: 'Done.' })
            options.onChunk(reportedUsageChunk(2100, 5, { cachedTokens: 1800 })!)
          }
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'Caching', defaultBaseUrl: '', factory: () => new CachingProvider('', '') })
    registerTool({
      definition: { type: 'function', function: { name: 'noop_cache', description: 'Does nothing', parameters: { type: 'object' } } },
      execute: async () => ({ ok: true })
    })

    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    const chunks: StreamChunk[] = []
    await service.orchestrateStream(
      { conversationId: 'chat-7', model: 'cache-test', provider: 'openai', messages: [{ role: 'user', content: 'go', timestamp: 't' }] },
      'stream-cache',
      { send: (chunk) => chunks.push(chunk) },
      async (tc) => ({ ...tc, result: { ok: true } })
    )

    expect(keys).toEqual(['chat-7', 'chat-7'])
    const usage = chunks.find((c) => c.type === 'usage')?.usage
    expect(usage).toMatchObject({ promptTokens: 2100, cachedTokens: 1800 })
    expect(usage?.cache).toEqual({ requests: 2, promptTokens: 4100, readTokens: 1800, writeTokens: 1800 })
  })
})

describe('LlmService reply cost', () => {
  const usage = (cost: number | undefined, extra: { cachedTokens?: number } = {}) => ({
    promptTokens: 1000, completionTokens: 50, contextLength: null, estimated: false, ...extra,
    ...(cost !== undefined ? { cost } : {})
  })

  it('adds up every request of a turn, like the cache counts', () => {
    let cost = addRequestCost(emptyReplyCost(), usage(0.002, { cachedTokens: 0 }))
    cost = addRequestCost(cost, usage(0.003, { cachedTokens: 800 }))
    expect(cost).toEqual({
      total: 0.005, requests: 2, costedRequests: 2, modelCost: 0.005,
      promptTokens: 2000, completionTokens: 100, cacheReadTokens: 800
    })
    expect(cost.partial).toBeUndefined()
  })

  it('marks the total partial when a request reported no cost or never finished', () => {
    let cost = addRequestCost(emptyReplyCost(), usage(0.002))
    cost = addRequestCost(cost, null)
    expect(cost).toMatchObject({ total: 0.002, requests: 2, costedRequests: 1, partial: true })

    // A provider that reports no cost at all has nothing to show.
    const silent = addRequestCost(addRequestCost(emptyReplyCost(), usage(undefined)), usage(undefined))
    expect(hasReportedCost(silent)).toBe(false)
  })

  it('adds what generation tools reported, and only for calls that made something', () => {
    let cost = addRequestCost(emptyReplyCost(), usage(0.01))
    cost = addToolCost(cost, 'generate_video', { success: true, cost_usd: 0.5 })
    cost = addToolCost(cost, 'generate_image', { success: false, error: 'no credit' })
    cost = addToolCost(cost, 'read_file', { success: true, cost_usd: 9 })
    expect(cost).toMatchObject({ total: 0.51, modelCost: 0.01, tools: { generate_video: { calls: 1, costed: 1, cost: 0.5 } } })
    expect(cost.tools).not.toHaveProperty('generate_image')
    expect(cost.partial).toBeUndefined()

    // A picture made with no cost reported (OpenAI's Images API): spent, but unknown.
    cost = addToolCost(cost, 'generate_image', { success: true })
    expect(cost).toMatchObject({ total: 0.51, partial: true, tools: { generate_image: { calls: 1, costed: 0, cost: 0 } } })
  })

  /** A provider whose first round calls a tool and second answers, each reporting `costs[round]`; 'fail' ends the round in an error. */
  function costProvider(name: 'custom' | 'openrouter', costs: Array<number | 'fail'>) {
    let round = 0
    class CostingProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        const current = round++
        queueMicrotask(() => {
          const outcome = costs[current]
          if (outcome === 'fail') {
            options.onChunk({ type: 'error', error: 'connection reset' })
            return
          }
          if (current === 0) options.onChunk({ type: 'tool_call', toolCall: { id: 'c1', name: 'noop_cost', arguments: {} } })
          else options.onChunk({ type: 'text', content: 'Done.' })
          options.onChunk(reportedUsageChunk(1000, 20, { cost: outcome })!)
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name, displayName: 'Costing', defaultBaseUrl: '', factory: () => new CostingProvider('', '') })
  }

  registerTool({
    definition: { type: 'function', function: { name: 'noop_cost', description: 'Does nothing', parameters: { type: 'object' } } },
    execute: async () => ({ ok: true })
  })

  async function runTurn(provider: 'custom' | 'openrouter') {
    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    const chunks: StreamChunk[] = []
    await service.orchestrateStream(
      { conversationId: 'chat-cost', model: 'cost-test', provider, messages: [{ role: 'user', content: 'go', timestamp: 't' }] },
      `stream-cost-${provider}`,
      { send: (chunk) => chunks.push(chunk) },
      async (tc) => ({ ...tc, result: { ok: true } })
    )
    return chunks.filter((c) => c.type === 'cost').map((c) => c.cost!)
  }

  it('sends the running cost after each round, summed over the turn', async () => {
    costProvider('custom', [0.002, 0.003])
    const costs = await runTurn('custom')
    expect(costs.map((c) => c.total)).toEqual([0.002, 0.005])
    expect(costs.at(-1)).toMatchObject({ requests: 2, costedRequests: 2, promptTokens: 2000 })
    expect(costs.at(-1)?.partial).toBeUndefined()
  })

  it('keeps what a failed reply is known to have cost, marked partial', async () => {
    costProvider('openrouter', [0.002, 'fail'])
    const costs = await runTurn('openrouter')
    expect(costs.at(-1)).toMatchObject({ total: 0.002, requests: 2, costedRequests: 1, partial: true })
  })
})

describe('LlmService parallel tool calls', () => {
  // Fake tools with the real policies: run alone, alongside others, alone in
  // Strict Mode, or within the search API and per-site limits.
  registerTool({
    definition: { type: 'function', function: { name: 'par_read', description: 'Reads', parameters: { type: 'object' } } },
    parallel: {},
    execute: async () => ({ ok: true })
  })
  registerTool({
    definition: { type: 'function', function: { name: 'seq_write', description: 'Writes', parameters: { type: 'object' } } },
    execute: async () => ({ ok: true })
  })
  registerTool({
    definition: { type: 'function', function: { name: 'strict_read', description: 'Asks in Strict Mode', parameters: { type: 'object' } } },
    parallel: { aloneInStrictMode: true },
    execute: async () => ({ ok: true })
  })
  registerTool({
    definition: { type: 'function', function: { name: 'par_search', description: 'Searches', parameters: { type: 'object' } } },
    parallel: SEARCH_API_PARALLEL,
    execute: async () => ({ ok: true })
  })
  registerTool({
    definition: { type: 'function', function: { name: 'par_fetch', description: 'Fetches', parameters: { type: 'object' } } },
    parallel: FETCH_URL_PARALLEL,
    execute: async () => ({ ok: true })
  })

  type Call = { id: string; name: string; arguments?: Record<string, unknown> }

  /** A model that makes `calls` in its first round and answers in its second. */
  function createTurn(calls: Call[], options: { strictMode?: boolean } = {}) {
    const roundsSeen: LLMMessage[][] = []
    class RoundProvider extends BaseLLMProvider {
      sendStreaming(send: ProviderSendOptions) {
        roundsSeen.push([...send.messages])
        const first = roundsSeen.length === 1
        queueMicrotask(() => {
          if (first) {
            for (const call of calls) {
              send.onChunk({ type: 'tool_call', toolCall: { id: call.id, name: call.name, arguments: call.arguments ?? {} } })
            }
          } else {
            send.onChunk({ type: 'text', content: 'Answer' })
          }
          send.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'Rounds', defaultBaseUrl: '', factory: () => new RoundProvider('', '') })

    const settings = { ...sanitizeSettings(undefined), strictMode: options.strictMode === true }
    const service = new LlmService({ getSettings: () => settings, getSystemPrompt: () => 'system' })

    // Each call waits until the test finishes it.
    const started: string[] = []
    const signals = new Map<string, AbortSignal>()
    const finishers = new Map<string, () => void>()
    let inFlight = 0
    let maxInFlight = 0
    const executor: ToolExecutor = (tc, signal) => new Promise((resolve) => {
      started.push(tc.id)
      signals.set(tc.id, signal)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      finishers.set(tc.id, () => {
        inFlight -= 1
        resolve({ ...tc, result: { ok: tc.id } })
      })
    })

    const chunks: StreamChunk[] = []
    const channel = `parallel-${Math.random()}`
    const turn = service.orchestrateStream(
      { conversationId: 'c1', model: 'test', provider: 'openai', messages: [{ role: 'user', content: 'go', timestamp: 't' }] },
      channel,
      { send: (chunk) => chunks.push(chunk) },
      executor
    )

    return {
      turn,
      chunks,
      roundsSeen,
      started,
      signals,
      maxInFlight: () => maxInFlight,
      finish: async (...ids: string[]) => {
        for (const id of ids) finishers.get(id)!()
        await settle()
      },
      stop: () => service.cancelStream(channel)
    }
  }

  /** Lets queued microtasks and timers run. */
  async function settle() {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  function toolMessageIds(messages: LLMMessage[]): string[] {
    return messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id ?? '')
  }

  function resultIds(chunks: StreamChunk[]): string[] {
    return chunks.filter((c) => c.type === 'tool_result').map((c) => c.toolCall?.id ?? '')
  }

  it('runs calls that may overlap together and gives the model their results in call order', async () => {
    const t = createTurn([
      { id: 'a', name: 'par_read' },
      { id: 'b', name: 'par_read' },
      { id: 'c', name: 'par_read' }
    ])
    await settle()
    expect(t.started).toEqual(['a', 'b', 'c'])

    await t.finish('c', 'b', 'a')
    await t.turn

    // The renderer hears of each as it finishes; the model reads them as asked.
    expect(resultIds(t.chunks)).toEqual(['c', 'b', 'a'])
    expect(t.roundsSeen).toHaveLength(2)
    expect(toolMessageIds(t.roundsSeen[1])).toEqual(['a', 'b', 'c'])
    expect(t.chunks[t.chunks.length - 1].type).toBe('done')
  })

  it('puts the budget notice on the last call of the round, even when it finishes first', async () => {
    const calls = Array.from({ length: 26 }, (_, i) => ({ id: `call-${i}`, name: 'par_read' }))
    const t = createTurn(calls)
    // Finish whatever is running, newest first, until every call is done:
    // the round's last call finishes before calls started with it.
    const done = new Set<string>()
    while (done.size < calls.length) {
      await settle()
      const running = t.started.filter((id) => !done.has(id)).reverse()
      for (const id of running) done.add(id)
      await t.finish(...running)
    }
    await t.turn
    const finished = resultIds(t.chunks)
    expect(finished.indexOf('call-25')).toBeLessThan(finished.indexOf('call-24'))

    const tools = t.roundsSeen[1].filter((m) => m.role === 'tool')
    expect(tools.map((m) => m.tool_call_id)).toEqual(calls.map((c) => c.id))
    const withNotice = tools
      .map((m, index) => (typeof m.content === 'string' && m.content.includes('[system: tool_call_budget') ? index : null))
      .filter((index) => index !== null)
    expect(withNotice).toEqual([25])
  })

  it('keeps a call that must run alone between the calls around it', async () => {
    const t = createTurn([
      { id: 'read-1', name: 'par_read' },
      { id: 'write', name: 'seq_write' },
      { id: 'read-2', name: 'par_read' }
    ])
    await settle()
    expect(t.started).toEqual(['read-1'])
    await t.finish('read-1')
    expect(t.started).toEqual(['read-1', 'write'])
    await t.finish('write')
    expect(t.started).toEqual(['read-1', 'write', 'read-2'])
    await t.finish('read-2')
    await t.turn
    expect(toolMessageIds(t.roundsSeen[1])).toEqual(['read-1', 'write', 'read-2'])
  })

  it(`runs at most ${MAX_PARALLEL_TOOL_CALLS} calls at once`, async () => {
    const t = createTurn(Array.from({ length: 6 }, (_, i) => ({ id: `r${i}`, name: 'par_read' })))
    await settle()
    expect(t.started).toEqual(['r0', 'r1', 'r2', 'r3'])
    await t.finish('r1')
    expect(t.started).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])
    await t.finish('r0', 'r2', 'r3', 'r4')
    await t.finish('r5')
    await t.turn
    expect(t.maxInFlight()).toBe(MAX_PARALLEL_TOOL_CALLS)
  })

  it('runs at most two search API calls at once, letting other calls go ahead', async () => {
    const t = createTurn([
      { id: 's1', name: 'par_search' },
      { id: 's2', name: 'par_search' },
      { id: 's3', name: 'par_search' },
      { id: 'read', name: 'par_read' }
    ])
    await settle()
    expect(t.started).toEqual(['s1', 's2', 'read'])
    await t.finish('s1')
    expect(t.started).toEqual(['s1', 's2', 'read', 's3'])
    await t.finish('s2', 'read', 's3')
    await t.turn
    expect(toolMessageIds(t.roundsSeen[1])).toEqual(['s1', 's2', 's3', 'read'])
  })

  it('fetches from one site one page at a time, and from different sites together', async () => {
    const t = createTurn([
      { id: 'a1', name: 'par_fetch', arguments: { url: 'https://a.example.org/one' } },
      { id: 'a2', name: 'par_fetch', arguments: { url: 'https://A.example.org/two' } },
      { id: 'b1', name: 'par_fetch', arguments: { url: 'https://b.example.org/' } },
      { id: 'bad', name: 'par_fetch', arguments: { url: 'not a url' } }
    ])
    await settle()
    expect(t.started).toEqual(['a1', 'b1', 'bad'])
    await t.finish('a1')
    expect(t.started).toEqual(['a1', 'b1', 'bad', 'a2'])
    await t.finish('b1', 'bad', 'a2')
    await t.turn
  })

  it('runs calls that ask in Strict Mode one at a time, but only with it on', async () => {
    const calls = [
      { id: 'r1', name: 'strict_read' },
      { id: 'r2', name: 'strict_read' },
      { id: 'l1', name: 'par_read' },
      { id: 'l2', name: 'par_read' }
    ]
    const strict = createTurn(calls, { strictMode: true })
    await settle()
    expect(strict.started).toEqual(['r1'])
    await strict.finish('r1')
    expect(strict.started).toEqual(['r1', 'r2'])
    await strict.finish('r2')
    expect(strict.started).toEqual(['r1', 'r2', 'l1', 'l2'])
    await strict.finish('l1', 'l2')
    await strict.turn

    const relaxed = createTurn(calls)
    await settle()
    expect(relaxed.started).toEqual(['r1', 'r2', 'l1', 'l2'])
    await relaxed.finish('r1', 'r2', 'l1', 'l2')
    await relaxed.turn
  })

  it('never runs read_file and grep_files together in Strict Mode, so their questions come one at a time', async () => {
    // Each tool next to itself and to the other, so either one running
    // alongside another call would show.
    const calls = [
      { id: 'read-1', name: 'read_file', arguments: { path: 'a.txt' } },
      { id: 'read-2', name: 'read_file', arguments: { path: 'b.txt' } },
      { id: 'grep-1', name: 'grep_files', arguments: { pattern: 'union' } },
      { id: 'grep-2', name: 'grep_files', arguments: { pattern: 'strike' } },
      { id: 'read-3', name: 'read_file', arguments: { path: 'c.txt' } }
    ]
    const ids = calls.map((c) => c.id)
    const strict = createTurn(calls, { strictMode: true })
    for (const [index, id] of ids.entries()) {
      await settle()
      expect(strict.started).toEqual(ids.slice(0, index + 1))
      await strict.finish(id)
    }
    await strict.turn
    expect(strict.maxInFlight()).toBe(1)
    expect(toolMessageIds(strict.roundsSeen[1])).toEqual(ids)

    // Without Strict Mode nothing asks, so they run together, up to the cap.
    const relaxed = createTurn(calls)
    await settle()
    expect(relaxed.started).toEqual(ids.slice(0, MAX_PARALLEL_TOOL_CALLS))
    await relaxed.finish(...ids.slice(0, MAX_PARALLEL_TOOL_CALLS))
    await relaxed.finish('read-3')
    await relaxed.turn
  })

  it('ends every running call at once when stopped mid-batch, and starts nothing after', async () => {
    const t = createTurn([
      { id: 'p1', name: 'par_read' },
      { id: 'p2', name: 'par_read' },
      { id: 'p3', name: 'par_read' },
      { id: 'write', name: 'seq_write' }
    ])
    await settle()
    expect(t.started).toEqual(['p1', 'p2', 'p3'])
    t.stop()
    await t.turn

    expect(t.roundsSeen).toHaveLength(1)
    expect(t.started).not.toContain('write')
    expect(['p1', 'p2', 'p3'].map((id) => t.signals.get(id)?.aborted)).toEqual([true, true, true])
    const results = t.chunks.filter((c) => c.type === 'tool_result')
    expect(results.map((c) => c.toolCall?.id).sort()).toEqual(['p1', 'p2', 'p3'])
    for (const result of results) expect(result.toolCall?.result).toMatchObject({ code: 'CANCELLED' })
    expect(t.chunks.some((c) => c.type === 'usage')).toBe(false)
    expect(t.chunks[t.chunks.length - 1].type).toBe('done')
  })
})

describe('runWithinLimits', () => {
  it('starts nothing more after a failure, and rejects once the started items settle', async () => {
    const started: number[] = []
    let releaseSecond: () => void = () => {}
    const run = runWithinLimits([1, 2, 3], () => [], 2, (item) => {
      started.push(item)
      if (item === 1) return Promise.reject(new Error('boom'))
      return new Promise<void>((resolve) => { releaseSecond = resolve })
    }, () => false)
    const outcome = run.then(() => 'resolved', (err: Error) => err.message)
    await new Promise((resolve) => setTimeout(resolve, 0))
    releaseSecond()
    expect(await outcome).toBe('boom')
    expect(started).toEqual([1, 2])
  })
})

describe('LlmService live tool call ids', () => {
  registerTool({
    definition: { type: 'function', function: { name: 'id_tool', description: 'Answers', parameters: { type: 'object' } } },
    execute: async () => ({ ok: true })
  })

  it('makes repeated or empty ids unique, the way the reply will be replayed', async () => {
    const roundsSeen: LLMMessage[][] = []
    class RepeatingIdsProvider extends BaseLLMProvider {
      sendStreaming(options: ProviderSendOptions) {
        roundsSeen.push([...options.messages])
        const first = roundsSeen.length === 1
        queueMicrotask(() => {
          if (first) {
            for (const id of ['dup', 'dup', '']) {
              options.onChunk({ type: 'tool_call', toolCall: { id, name: 'id_tool', arguments: {} } })
            }
          } else {
            options.onChunk({ type: 'text', content: 'Done' })
          }
          options.onChunk({ type: 'done' })
        })
        return { abort: () => {} }
      }
      async listModels() { return [] }
    }
    registerProvider({ name: 'openai', displayName: 'Ids', defaultBaseUrl: '', factory: () => new RepeatingIdsProvider('', '') })

    const service = new LlmService({ getSettings: () => sanitizeSettings(undefined), getSystemPrompt: () => 'system' })
    const earlier: ToolCall = { id: 'dup', name: 'id_tool', arguments: {}, result: { ok: true }, round: 1, contentOffset: 0 }
    const chunks: StreamChunk[] = []
    await service.orchestrateStream(
      {
        conversationId: 'c1',
        model: 'test',
        provider: 'openai',
        messages: [
          { role: 'user', content: 'first', timestamp: 't' },
          { role: 'assistant', content: 'Earlier', timestamp: 't', toolCalls: [earlier] } as never,
          { role: 'user', content: 'again', timestamp: 't' }
        ]
      },
      'stream-ids',
      { send: (chunk) => chunks.push(chunk) },
      async (tc) => ({ ...tc, result: { ok: true } })
    )

    const callIds = chunks.filter((c) => c.type === 'tool_call').map((c) => c.toolCall!.id)
    expect(new Set([...callIds, 'dup']).size).toBe(4)
    expect(callIds.every(Boolean)).toBe(true)
    // Results name the calls the renderer was told of.
    expect(chunks.filter((c) => c.type === 'tool_result').map((c) => c.toolCall!.id)).toEqual(callIds)

    // The model sees the same ids on its call and on each result.
    const next = roundsSeen[1]
    const assistant = next.filter((m) => m.role === 'assistant').pop()!
    expect(assistant.tool_calls?.map((tc) => tc.id)).toEqual(callIds)
    expect(next.filter((m) => m.role === 'tool').slice(-3).map((m) => m.tool_call_id)).toEqual(callIds)

    // Replayed next turn (after the earlier reply), the calls keep those ids.
    const stored = chunks
      .filter((c) => c.type === 'tool_result')
      .map((c) => ({ ...c.toolCall!, contentOffset: 0 }))
    const replayed = buildPastReplyMessages('', stored, new Set(['dup']))
    expect(replayed[0].tool_calls?.map((tc) => tc.id)).toEqual(callIds)
  })
})

describe('titlePromptText', () => {
  it('sends a short prompt whole, trimmed', () => {
    expect(titlePromptText('  Plan a trip to Lisbon \n')).toBe('Plan a trip to Lisbon')
  })

  it('sends at most the first 2,000 characters of a long paste', () => {
    const paste = 'Why does this fail?\n' + 'ERROR at line 42 of worker.js\n'.repeat(2_000)
    const sent = titlePromptText(paste)
    expect(TITLE_PROMPT_MAX_CHARS).toBe(2_000)
    expect(sent.length).toBeLessThanOrEqual(2_000)
    expect(sent.length).toBeGreaterThan(1_950)
    expect(paste.startsWith(sent)).toBe(true)
  })

  it('never ends on half of an emoji', () => {
    const prompt = 'a'.repeat(TITLE_PROMPT_MAX_CHARS - 1) + '\u{1F600}' + 'tail'
    const sent = titlePromptText(prompt)
    expect(sent).toBe('a'.repeat(TITLE_PROMPT_MAX_CHARS - 1))
  })
})
