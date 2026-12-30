import { afterEach, describe, expect, it, vi } from 'vitest'
import { Readable } from 'stream'
import axios from 'axios'
import { OpenAIProvider, ReasoningCollector, forgetRejectedFields } from '../openai'
import { OpenRouterProvider } from '../openrouter'
import type { ProviderChunk, ProviderSendOptions } from '../base'

function sse(...events: unknown[]) {
  return { data: Readable.from([events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n']) }
}

async function stream(provider: OpenAIProvider, events: unknown[], options: Partial<ProviderSendOptions> = {}) {
  const post = vi.spyOn(axios, 'post').mockResolvedValue(sse(...events))
  const chunks: ProviderChunk[] = []

  await new Promise<void>((resolve) => {
    provider.sendStreaming({
      messages: [{ role: 'user', content: 'hi' }],
      model: 'model',
      tools: [],
      ...options,
      onChunk: (chunk) => {
        chunks.push(chunk)
        if (chunk.type === 'done' || chunk.type === 'error') resolve()
      }
    })
  })

  return { chunks, body: post.mock.calls[0][1] as Record<string, unknown> }
}

const STOP = { choices: [{ delta: { content: 'Hi' }, finish_reason: 'stop' }] }

afterEach(() => {
  vi.restoreAllMocks()
  // What servers rejected is remembered per model for the session.
  forgetRejectedFields()
})

describe('OpenAI-compatible request body', () => {
  it('leaves temperature to the model unless it is set', async () => {
    const unset = await stream(new OpenAIProvider('key', 'https://api.example/v1'), [STOP])
    expect(unset.body).not.toHaveProperty('temperature')

    vi.restoreAllMocks()
    const set = await stream(new OpenAIProvider('key', 'https://api.example/v1'), [STOP], { temperature: 0.3 })
    expect(set.body.temperature).toBe(0.3)
  })

  it('sends the reasoning effort as reasoning_effort, and nothing when unset', async () => {
    const unset = await stream(new OpenAIProvider('key', 'https://api.example/v1'), [STOP])
    expect(unset.body).not.toHaveProperty('reasoning_effort')

    vi.restoreAllMocks()
    const set = await stream(new OpenAIProvider('key', 'https://api.example/v1'), [STOP], { reasoningEffort: 'xhigh' })
    expect(set.body.reasoning_effort).toBe('xhigh')
  })

  it('uses max_completion_tokens for OpenAI and max_tokens for compatible servers', async () => {
    const openai = await stream(
      new OpenAIProvider('key', 'https://api.openai.com/v1', { maxTokensField: 'max_completion_tokens' }),
      [STOP],
      { maxTokens: 500 }
    )
    expect(openai.body.max_completion_tokens).toBe(500)
    expect(openai.body).not.toHaveProperty('max_tokens')

    vi.restoreAllMocks()
    const openrouter = await stream(new OpenRouterProvider('key'), [STOP], { maxTokens: 500 })
    expect(openrouter.body.max_tokens).toBe(500)
    expect(openrouter.body).not.toHaveProperty('max_completion_tokens')
  })
})

describe('SSE parsing', () => {
  it('reads data lines written without a space after the colon', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({
      data: Readable.from([`data:${JSON.stringify(STOP)}\n\ndata:[DONE]\n\n`])
    })
    const chunks: ProviderChunk[] = []

    await new Promise<void>((resolve) => {
      new OpenAIProvider('key', 'https://api.example/v1').sendStreaming({
        messages: [{ role: 'user', content: 'hi' }],
        model: 'model',
        tools: [],
        onChunk: (chunk) => {
          chunks.push(chunk)
          if (chunk.type === 'done') resolve()
        }
      })
    })

    expect(chunks).toContainEqual({ type: 'text', content: 'Hi' })
  })

  it('keeps characters whole when their bytes are split across network chunks', async () => {
    const event = { choices: [{ delta: { content: 'Café — \u{1F600}' }, finish_reason: 'stop' }] }
    const bytes = Buffer.from(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, 'utf-8')
    // Split inside each multi-byte character (é is 2 bytes, the dash 3, the emoji 4).
    const bounds = [0, bytes.indexOf(0xc3) + 1, bytes.indexOf(0xe2) + 1, bytes.indexOf(0xf0) + 2, bytes.length]
    const pieces = bounds.slice(1).map((end, i) => bytes.subarray(bounds[i], end))
    vi.spyOn(axios, 'post').mockResolvedValue({ data: Readable.from(pieces) })
    const chunks: ProviderChunk[] = []

    await new Promise<void>((resolve) => {
      new OpenAIProvider('key', 'https://api.example/v1').sendStreaming({
        messages: [{ role: 'user', content: 'hi' }],
        model: 'model',
        tools: [],
        onChunk: (chunk) => {
          chunks.push(chunk)
          if (chunk.type === 'done') resolve()
        }
      })
    })

    expect(chunks).toContainEqual({ type: 'text', content: 'Café — \u{1F600}' })
  })

  it('gives tool calls sent without an id a different id every round', async () => {
    const idless = {
      choices: [{
        delta: { tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '{"path":"a.md"}' } }] },
        finish_reason: 'tool_calls'
      }]
    }
    const ids: string[] = []
    for (let round = 0; round < 2; round++) {
      vi.restoreAllMocks()
      const { chunks } = await stream(new OpenAIProvider('key', 'https://api.example/v1'), [idless])
      for (const chunk of chunks) if (chunk.type === 'tool_call' && chunk.toolCall) ids.push(chunk.toolCall.id)
    }

    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
    expect(ids.every((id) => id.startsWith('call_'))).toBe(true)
  })
})

describe('reasoning echo', () => {
  it('joins streamed reasoning blocks and hands them over before the reply ends', async () => {
    const { chunks } = await stream(new OpenRouterProvider('key'), [
      { choices: [{ delta: { reasoning: 'Read ', reasoning_details: [{ type: 'reasoning.text', text: 'Read ', index: 0, format: 'f1' }] } }] },
      { choices: [{ delta: { reasoning: 'notes.', reasoning_details: [{ type: 'reasoning.text', text: 'notes.', index: 0, signature: 'sig' }] } }] },
      STOP
    ])

    const echoAt = chunks.findIndex((chunk) => chunk.type === 'reasoning_echo')
    expect(chunks[echoAt]).toEqual({
      type: 'reasoning_echo',
      reasoning: { reasoning_details: [{ type: 'reasoning.text', text: 'Read notes.', index: 0, format: 'f1', signature: 'sig' }] }
    })
    expect(echoAt).toBeLessThan(chunks.findIndex((chunk) => chunk.type === 'done'))
  })

  it('sends nothing for replies without reasoning', async () => {
    const { chunks } = await stream(new OpenAIProvider('key', 'https://api.example/v1'), [STOP])
    expect(chunks.some((chunk) => chunk.type === 'reasoning_echo')).toBe(false)
  })

  it('keeps the plain field a server used when there are no structured blocks', () => {
    const kimi = new ReasoningCollector()
    kimi.add({ reasoning_content: 'Think ' })
    kimi.add({ reasoning_content: 'first.' })
    expect(kimi.echo()).toEqual({ reasoning_content: 'Think first.' })

    const vllm = new ReasoningCollector()
    vllm.add({ reasoning: 'Plan.' })
    expect(vllm.echo()).toEqual({ reasoning: 'Plan.' })

    expect(new ReasoningCollector().echo()).toBeNull()
  })
})

describe('prompt caching', () => {
  const USAGE = (usage: Record<string, unknown>) => ({ choices: [], usage })

  it('sends OpenAI a prompt_cache_key for chat requests only', async () => {
    const openai = () => new OpenAIProvider('key', 'https://api.openai.com/v1', { promptCacheKey: true })
    const chat = await stream(openai(), [STOP], { cacheKey: 'chat-1' })
    expect(chat.body.prompt_cache_key).toBe('chat-1')

    vi.restoreAllMocks()
    const title = await stream(openai(), [STOP])
    expect(title.body).not.toHaveProperty('prompt_cache_key')

    vi.restoreAllMocks()
    const compatible = await stream(new OpenAIProvider('', 'http://localhost:8080/v1'), [STOP], { cacheKey: 'chat-1' })
    expect(compatible.body).not.toHaveProperty('prompt_cache_key')
  })

  it('routes OpenRouter chats by session, and asks Anthropic models to cache', async () => {
    const claude = await stream(new OpenRouterProvider('key'), [STOP], { model: 'anthropic/claude-sonnet-5.5', cacheKey: 'chat-1' })
    expect(claude.body.session_id).toBe('chat-1')
    expect(claude.body.cache_control).toEqual({ type: 'ephemeral' })

    vi.restoreAllMocks()
    const gpt = await stream(new OpenRouterProvider('key'), [STOP], { model: 'openai/gpt-5.5', cacheKey: 'chat-1' })
    expect(gpt.body.session_id).toBe('chat-1')
    expect(gpt.body).not.toHaveProperty('cache_control')

    vi.restoreAllMocks()
    const title = await stream(new OpenRouterProvider('key'), [STOP], { model: 'anthropic/claude-sonnet-5.5' })
    expect(title.body).not.toHaveProperty('session_id')
    expect(title.body).not.toHaveProperty('cache_control')
  })

  it('retries without the caching fields when a server rejects them', async () => {
    const rejected = Object.assign(new axios.AxiosError('Request failed with status code 400'), {
      response: { status: 400, data: Readable.from([JSON.stringify({ error: { message: 'Unknown field cache_control' } })]) }
    })
    const post = vi.spyOn(axios, 'post').mockRejectedValueOnce(rejected).mockResolvedValueOnce(sse(STOP))
    const chunks: ProviderChunk[] = []

    await new Promise<void>((resolve) => {
      new OpenRouterProvider('key').sendStreaming({
        messages: [{ role: 'user', content: 'hi' }],
        model: 'anthropic/claude-sonnet-5.5',
        tools: [],
        cacheKey: 'chat-1',
        onChunk: (chunk) => {
          chunks.push(chunk)
          if (chunk.type === 'done') resolve()
        }
      })
    })

    const retryBody = post.mock.calls[1][1] as Record<string, unknown>
    expect(retryBody).not.toHaveProperty('cache_control')
    expect(retryBody).not.toHaveProperty('session_id')
    expect(chunks).toContainEqual({ type: 'text', content: 'Hi' })
  })

  describe('a server rejecting optional fields', () => {
    const badRequest = (message: string) => Object.assign(new axios.AxiosError('Request failed with status code 400'), {
      response: { status: 400, data: Readable.from([JSON.stringify({ error: { message } })]) }
    })

    function send(provider: OpenAIProvider, options: Partial<ProviderSendOptions> = {}) {
      const chunks: ProviderChunk[] = []
      return new Promise<ProviderChunk[]>((resolve) => {
        provider.sendStreaming({
          messages: [{ role: 'user', content: 'hi' }],
          model: 'anthropic/claude-sonnet-5.5',
          tools: [],
          cacheKey: 'chat-1',
          ...options,
          onChunk: (chunk) => {
            chunks.push(chunk)
            if (chunk.type === 'done' || chunk.type === 'error') resolve(chunks)
          }
        })
      })
    }

    it('keeps caching when a model rejects reasoning off, says so once, and stops asking', async () => {
      // Claude Sonnet 5.5 can't switch thinking off.
      const post = vi.spyOn(axios, 'post')
        .mockRejectedValueOnce(badRequest('thinking.type "disabled" is not supported for this model'))
        .mockResolvedValue(sse(STOP))

      const first = await send(new OpenRouterProvider('key'), { reasoningEffort: 'none' })

      expect(post.mock.calls[0][1]).toHaveProperty('reasoning', { enabled: false })
      const retried = post.mock.calls[1][1] as Record<string, unknown>
      expect(retried).not.toHaveProperty('reasoning')
      expect(retried.cache_control).toEqual({ type: 'ephemeral' })
      expect(retried.session_id).toBe('chat-1')
      expect(retried).toHaveProperty('stream_options')
      expect(first).toContainEqual({ type: 'notice', content: "anthropic/claude-sonnet-5.5 can't switch reasoning off, so it reasons anyway." })
      expect(first).toContainEqual({ type: 'text', content: 'Hi' })

      // The next round (a new provider, as each request makes) doesn't fail first, and isn't told again.
      const second = await send(new OpenRouterProvider('key'), { reasoningEffort: 'none', cacheKey: 'chat-2' })
      expect(post).toHaveBeenCalledTimes(3)
      const next = post.mock.calls[2][1] as Record<string, unknown>
      expect(next).not.toHaveProperty('reasoning')
      expect(next.session_id).toBe('chat-2')
      expect(second.some((chunk) => chunk.type === 'notice')).toBe(false)

      // An effort level is a different value, still sent.
      await send(new OpenRouterProvider('key'), { reasoningEffort: 'high' })
      expect(post.mock.calls[3][1]).toHaveProperty('reasoning', { effort: 'high' })
    })

    it('leaves groups out one at a time, caching hints last, when the message names none', async () => {
      const post = vi.spyOn(axios, 'post')
        .mockRejectedValueOnce(badRequest('Invalid request'))
        .mockRejectedValueOnce(badRequest('Invalid request'))
        .mockResolvedValue(sse(STOP))

      await send(new OpenRouterProvider('key'), { reasoningEffort: 'medium' })

      const bodies = post.mock.calls.map((call) => call[1] as Record<string, unknown>)
      expect(bodies.map((body) => ['reasoning', 'stream_options', 'cache_control'].filter((field) => field in body))).toEqual([
        ['reasoning', 'stream_options', 'cache_control'],
        ['stream_options', 'cache_control'],
        ['cache_control']
      ])
    })

    it('reports the real error once nothing optional is left to leave out', async () => {
      const post = vi.spyOn(axios, 'post').mockImplementation(async () => { throw badRequest('messages: too long') })

      const chunks = await send(new OpenAIProvider('', 'http://localhost:8080/v1'))

      // Only stream_options is optional here: one retry, then the server's own message.
      expect(post).toHaveBeenCalledTimes(2)
      expect(chunks[chunks.length - 1]).toEqual({ type: 'error', error: 'API error (400): messages: too long' })
    })
  })

  it('reads cache reads and writes from the usage report', async () => {
    const reported = await stream(new OpenRouterProvider('key'), [STOP, USAGE({
      prompt_tokens: 5000,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 4200, cache_write_tokens: 700 }
    })])
    expect(reported.chunks).toContainEqual({
      type: 'usage',
      usage: { promptTokens: 5000, completionTokens: 20, contextLength: null, estimated: false, cachedTokens: 4200, cacheWriteTokens: 700 }
    })

    vi.restoreAllMocks()
    const deepseek = await stream(new OpenAIProvider('key', 'https://api.deepseek.com/v1'), [STOP, USAGE({
      prompt_tokens: 900, completion_tokens: 5, prompt_cache_hit_tokens: 640
    })])
    expect(deepseek.chunks).toContainEqual(expect.objectContaining({ type: 'usage', usage: expect.objectContaining({ cachedTokens: 640 }) }))

    vi.restoreAllMocks()
    const silent = await stream(new OpenAIProvider('key', 'http://localhost:8080/v1'), [STOP, USAGE({ prompt_tokens: 900, completion_tokens: 5 })])
    const usage = silent.chunks.find((c) => c.type === 'usage')
    expect(usage && 'usage' in usage ? usage.usage : null).not.toHaveProperty('cachedTokens')
  })

  it('reads the request cost from the usage report, when the server sends one', async () => {
    const reported = await stream(new OpenRouterProvider('key'), [STOP, USAGE({ prompt_tokens: 5000, completion_tokens: 20, cost: 0.0123 })])
    expect(reported.chunks).toContainEqual(expect.objectContaining({ type: 'usage', usage: expect.objectContaining({ cost: 0.0123 }) }))

    // OpenAI and local servers send none; a damaged value is left out rather than shown.
    for (const cost of [undefined, 'free', -1, Number.NaN]) {
      vi.restoreAllMocks()
      const silent = await stream(new OpenAIProvider('key', 'http://localhost:8080/v1'), [STOP, USAGE({ prompt_tokens: 900, completion_tokens: 5, cost })])
      const usage = silent.chunks.find((c) => c.type === 'usage')
      expect(usage && 'usage' in usage ? usage.usage : null).not.toHaveProperty('cost')
    }
  })
})

describe('failures partway through a reply', () => {
  const provider = () => new OpenAIProvider('key', 'https://api.example/v1')
  const partial = { choices: [{ delta: { content: 'The answer is' }, finish_reason: null }] }

  it.each([
    ['OpenRouter', { error: { code: 502, message: 'Provider disconnected' }, choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }] }, 'API error (502): Provider disconnected'],
    ['an event with no choices', { error: { code: 429, message: 'Rate limit exceeded' } }, 'API error (429): Rate limit exceeded'],
    ['an error as text', { error: 'out of memory' }, 'API error: out of memory'],
    ['an error object', { object: 'error', message: 'bad template' }, 'API error: bad template'],
    ['only a finish reason', { choices: [{ delta: {}, finish_reason: 'error' }] }, 'API error: The server stopped the reply without saying why.']
  ])('reports the error (%s) and stops there', async (_name, event, message) => {
    const { chunks } = await stream(provider(), [partial, event, STOP])

    expect(chunks).toEqual([{ type: 'text', content: 'The answer is' }, { type: 'error', error: message }])
  })

  it('ignores an empty error field', async () => {
    const { chunks } = await stream(provider(), [{ ...STOP, error: null }])
    expect(chunks).toEqual([{ type: 'text', content: 'Hi' }, { type: 'done' }])
  })

  it('reads a last event that comes without a line break', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({ data: Readable.from([`data: ${JSON.stringify(partial)}\n\n`, `data: ${JSON.stringify(STOP)}`]) })
    const chunks: ProviderChunk[] = []
    await new Promise<void>((resolve) => {
      provider().sendStreaming({
        messages: [], model: 'm', tools: [],
        onChunk: (chunk) => { chunks.push(chunk); if (chunk.type === 'done') resolve() }
      })
    })
    expect(chunks.flatMap((chunk) => (chunk.type === 'text' ? [chunk.content] : []))).toEqual(['The answer is', 'Hi'])
  })
})

describe('tool calls from less careful servers', () => {
  const call = (id: string | undefined, args: string, index?: number) => ({ ...(index === undefined ? {} : { index }), ...(id ? { id } : {}), function: { name: 'list_files', arguments: args } })
  const callsFrom = async (...events: unknown[]) => {
    const { chunks } = await stream(new OpenAIProvider('key', 'https://api.example/v1'), events)
    return chunks.flatMap((chunk) => chunk.type === 'tool_call' && chunk.toolCall ? [chunk.toolCall.arguments] : [])
  }

  it('keeps parallel calls apart when they have no index', async () => {
    const both = [{ path: 'x' }, { path: 'y' }]
    expect(await callsFrom({ choices: [{ delta: { tool_calls: [call('a', '{"path":"x"}'), call('b', '{"path":"y"}')] } }] })).toEqual(both)
    vi.restoreAllMocks()
    expect(await callsFrom({ choices: [{ delta: { tool_calls: [call(undefined, '{"path":"x"}'), call(undefined, '{"path":"y"}')] } }] })).toEqual(both)
    vi.restoreAllMocks()
    expect(await callsFrom(
      { choices: [{ delta: { tool_calls: [call('a', '{"path":')] } }] },
      { choices: [{ delta: { tool_calls: [{ function: { arguments: '"x"}' } }] } }] },
      { choices: [{ delta: { tool_calls: [call('b', '{"path":"y"}')] } }] }
    )).toEqual(both)
  })

  it('reads empty arguments as none', async () => {
    expect(await callsFrom({ choices: [{ delta: { tool_calls: [call('a', '', 0)] } }] })).toEqual([{}])
  })
})

describe('rate limits', () => {
  const limited = (retryAfter: string) => Object.assign(new Error('Request failed with status code 429'), {
    isAxiosError: true,
    response: { status: 429, headers: { 'retry-after': retryAfter }, data: '{"error":{"message":"Daily limit reached"}}' }
  })
  const send = () => {
    const chunks: ProviderChunk[] = []
    const ended = new Promise<void>((resolve) => {
      new OpenAIProvider('key', 'https://api.example/v1').sendStreaming({
        messages: [], model: 'm', tools: [],
        onChunk: (chunk) => { chunks.push(chunk); if (chunk.type === 'done' || chunk.type === 'error') resolve() }
      })
    })
    return { chunks, ended }
  }

  it('fails at once when asked to wait for hours', async () => {
    const post = vi.spyOn(axios, 'post').mockRejectedValue(limited('86400'))
    const { chunks, ended } = send()
    await ended
    expect(post).toHaveBeenCalledTimes(1)
    expect(chunks).toEqual([{ type: 'error', error: 'API error (429): Daily limit reached. The server asked to wait 24 hours before trying again.' }])
  })

  it('says so while it waits', async () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(axios, 'post').mockRejectedValueOnce(limited('20')).mockResolvedValue(sse(STOP))
      const { chunks, ended } = send()
      await vi.advanceTimersByTimeAsync(20_000)
      await ended
      expect(chunks[0]).toEqual({ type: 'notice', content: 'Too many requests for now. Trying again in 20 seconds.' })
      expect(chunks).toContainEqual({ type: 'text', content: 'Hi' })
    } finally {
      vi.useRealTimers()
    }
  })
})
