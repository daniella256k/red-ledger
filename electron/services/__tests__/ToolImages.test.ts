import { afterEach, describe, expect, it, vi } from 'vitest'
import axios, { AxiosError, AxiosHeaders } from 'axios'
import { createHash } from 'crypto'
import { LlmService, buildPastReplyMessages, buildToolImagesMessage } from '../LlmService'
import { sanitizeImageGeneration, sanitizeModelOptions, sanitizeSettings } from '../SettingsService'
import { ConversationService } from '../ConversationService'
import { ChatTransferService } from '../ChatTransferService'
import { parseStoredToolCalls } from '../../../src/lib/storedToolCalls'
import {
  ImageGenerationService,
  decodeImagePayload,
  imageFromChatResponse,
  imageFromImagesResponse,
  openAiImageSize,
  readImageModels
} from '../ImageGenerationService'
import { BaseLLMProvider, type LLMMessage, type ModelInfo, type ProviderSendOptions } from '../../lib/providers/base'
import { OpenAIProvider } from '../../lib/providers/openai'
import { registerProvider } from '../../lib/providers/registry'
import { formatToolResultForModel, type ToolContext, type ToolDiagrams, type ToolImages, type ToolRunOptions } from '../../lib/tools/registry'
import { executeTool } from '../../lib/tools/executor'
import type { WorkspaceService } from '../WorkspaceService'
import {
  GENERATE_IMAGE_TOOL,
  TOOL_IMAGES_NOTE,
  groupImageModels,
  imageModelLabel,
  imageGenerationProblem,
  imageIdFor,
  normalizeImageId,
  resultWithoutImage,
  sniffImageMimeType,
  toolResultImage
} from '../../../src/lib/toolImages'
import type { Settings, StreamChunk, ToolCall, VisionMode } from '../../../src/types'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const BLOB_ID = 'b'.repeat(64)
const PNG_URL = `data:image/png;base64,${PNG.toString('base64')}`

afterEach(() => {
  vi.restoreAllMocks()
})

describe('tool image helpers', () => {
  const drawCall: ToolCall = {
    id: 'd1',
    name: 'draw_svg',
    arguments: { title: 'Plan', svg: '<svg/>' },
    result: { success: true, shown_to_user: true, title: 'Plan', image: { blobId: BLOB_ID, mimeType: 'image/png' } }
  }

  it('reads an image only from a successful image tool result', () => {
    expect(toolResultImage(drawCall)).toEqual({ blobId: BLOB_ID, mimeType: 'image/png' })
    expect(toolResultImage({ ...drawCall, name: 'fetch_url' })).toBeNull()
    expect(toolResultImage({ ...drawCall, result: { error: 'bad', image: { blobId: BLOB_ID, mimeType: 'image/png' } } })).toBeNull()
    expect(toolResultImage({ ...drawCall, result: { image: { blobId: 'short', mimeType: 'image/png' } } })).toBeNull()
  })

  it('leaves the stored id out of what the model reads, keeping the key order', () => {
    expect(JSON.stringify(resultWithoutImage(drawCall.result))).toBe('{"success":true,"shown_to_user":true,"title":"Plan"}')
    expect(resultWithoutImage({ a: 1 })).toEqual({ a: 1 })
  })

  it('names images by a short id and reads ids back', () => {
    expect(imageIdFor(BLOB_ID)).toBe('bbbbbbbbbbbb')
    expect(normalizeImageId(' BBBBBBBBBBBB ')).toBe('bbbbbbbbbbbb')
    expect(normalizeImageId('xyz')).toBeNull()
    expect(normalizeImageId('abc')).toBeNull()
  })

  it('tells image types from their bytes', () => {
    expect(sniffImageMimeType(PNG)).toBe('image/png')
    expect(sniffImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0]))).toBe('image/jpeg')
    expect(sniffImageMimeType(Buffer.from('RIFF0000WEBPVP8 '))).toBe('image/webp')
    expect(sniffImageMimeType(Buffer.from('GIF89a'))).toBe('image/gif')
    expect(sniffImageMimeType(Buffer.from('<html>'))).toBeNull()
  })

  it('builds one message per round: a note, then each image after its label', () => {
    const message = buildToolImagesMessage([drawCall, { id: 'x', name: 'list_files', arguments: {}, result: [] }], () => PNG_URL)
    expect(message).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: TOOL_IMAGES_NOTE },
        { type: 'text', text: 'draw_svg "Plan", rendered as PNG:' },
        { type: 'image_url', image_url: { url: PNG_URL } }
      ]
    })
    // Removed images (no bytes) send nothing.
    expect(buildToolImagesMessage([drawCall], () => null)).toBeNull()
  })

  it('follows a replayed round with its images when asked', () => {
    const replay = buildPastReplyMessages('Done.', [{ ...drawCall, round: 1 }], new Set(), undefined,
      (round) => buildToolImagesMessage(round, () => PNG_URL))
    expect(replay.map((m) => m.role)).toEqual(['assistant', 'tool', 'user', 'assistant'])
    expect(buildPastReplyMessages('Done.', [{ ...drawCall, round: 1 }]).map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant'])
  })
})

describe('image generation settings', () => {
  it('fills defaults and keeps valid choices', () => {
    expect(sanitizeImageGeneration(undefined)).toEqual({ enabled: false, provider: 'openrouter', model: 'google/gemini-2.5-flash-image' })
    expect(sanitizeImageGeneration({ enabled: true, provider: 'openai', model: '  ' })).toEqual({ enabled: true, provider: 'openai', model: 'gpt-image-2' })
    expect(sanitizeImageGeneration({ provider: 'midjourney', model: 'x' }).provider).toBe('openrouter')
  })

  it('keeps a per-model vision switch', () => {
    expect(sanitizeModelOptions({ vision: 'on' })).toEqual({ vision: 'on' })
    expect(sanitizeModelOptions({ vision: 'auto' })).toBeNull()
    expect(sanitizeModelOptions({ vision: 'maybe' })).toBeNull()
  })

  it('says why generate_image cannot run', () => {
    const settings = sanitizeSettings(undefined)
    expect(imageGenerationProblem(settings)).toContain('turned off')
    settings.imageGeneration.enabled = true
    expect(imageGenerationProblem(settings)).toContain('OpenRouter API key')
    settings.providers.openrouter.apiKey = 'sk-or'
    expect(imageGenerationProblem(settings)).toBeNull()
  })
})

// ─── The chat loop ───────────────────────────────────────────────────────────

interface LoopSetup {
  vision?: boolean
  visionMode?: VisionMode
  imageGeneration?: boolean
  /** Call draw_mermaid (run by the real tool, with a stand-in renderer) instead of draw_svg. */
  mermaid?: boolean
}

const MERMAID_SOURCE = 'flowchart TD\n  A[Start] --> B[Done]'
const MERMAID_SVG = '<svg id="diagram" width="100%" xmlns="http://www.w3.org/2000/svg" class="flowchart" viewBox="4 4 120 200"><style>#diagram{font-family:sans-serif}</style><g><text>Start</text></g></svg>'

/** A turn's tool context with a stand-in Mermaid renderer and image store. */
function mermaidContext(options: {
  shownToModel?: boolean
  render?: ToolDiagrams['renderMermaid']
} = {}) {
  const saved: Array<{ data: Buffer; mimeType: string }> = []
  const renderMermaid = vi.fn(options.render ?? (async () => ({ ok: true as const, svg: MERMAID_SVG, diagramType: 'flowchart-v2' })))
  const renderSvg = vi.fn(async () => ({ data: PNG, width: 120, height: 200 }))
  const images: ToolImages = {
    shownToModel: options.shownToModel ?? true,
    save: (data, mimeType) => {
      saved.push({ data, mimeType })
      return BLOB_ID
    },
    find: () => null,
    renderSvg,
    videoFrames: async () => []
  }
  const context: ToolContext = { win: null, workspace: {} as WorkspaceService, images, diagrams: { renderMermaid } }
  return { context, renderMermaid, renderSvg, saved }
}

/** Round 1 calls draw_svg (or draw_mermaid); round 2 answers. Records each request and the options each tool run got. */
function createDrawingTurn({ vision, visionMode, imageGeneration, mermaid }: LoopSetup) {
  const requests: ProviderSendOptions[] = []
  const toolOptions: Array<ToolRunOptions | undefined> = []

  class DrawingProvider extends BaseLLMProvider {
    sendStreaming(options: ProviderSendOptions) {
      requests.push({ ...options, messages: [...options.messages] })
      const round = requests.length
      queueMicrotask(() => {
        if (round === 1) {
          const toolCall = mermaid
            ? { id: 'call-1', name: 'draw_mermaid', arguments: { title: 'Plan', mermaid: MERMAID_SOURCE } }
            : { id: 'call-1', name: 'draw_svg', arguments: { title: 'Plan', svg: '<svg/>' } }
          options.onChunk({ type: 'tool_call', toolCall })
        } else {
          options.onChunk({ type: 'text', content: 'Looks right.' })
        }
        options.onChunk({ type: 'done' })
      })
      return { abort: () => {} }
    }
    async listModels() { return [] }
    override async getModelInfo(): Promise<ModelInfo> {
      return { contextLength: null, capabilities: vision === undefined ? {} : { vision } }
    }
  }
  registerProvider({ name: 'openrouter', displayName: 'Drawing', defaultBaseUrl: '', factory: () => new DrawingProvider('', '') })

  const settings: Settings = sanitizeSettings(undefined)
  if (visionMode) settings.providers.openrouter.modelOptions = { test: { vision: visionMode } }
  if (imageGeneration) {
    settings.imageGeneration.enabled = true
    settings.providers.openrouter.apiKey = 'sk-or'
  }

  const service = new LlmService({
    getSettings: () => settings,
    getSystemPrompt: () => 'system',
    getAttachmentBlob: (id) => (id === BLOB_ID ? { mimeType: 'image/png', data: PNG } : null)
  })
  const chunks: StreamChunk[] = []
  const run = () => service.orchestrateStream(
    {
      conversationId: 'c1',
      model: 'test',
      provider: 'openrouter',
      messages: [{ role: 'user', content: 'draw a plan', timestamp: '2026-01-01T00:00:00.000Z' }]
    },
    'stream-draw',
    { send: (chunk) => chunks.push(chunk) },
    async (tc, _signal, options) => {
      toolOptions.push(options)
      if (mermaid) return executeTool(tc, mermaidContext({ shownToModel: options?.imagesShownToModel === true }).context)
      const image = options?.imagesShownToModel ? { image: { blobId: BLOB_ID, mimeType: 'image/png' } } : {}
      return { ...tc, result: { success: true, shown_to_user: true, title: 'Plan', ...image } }
    }
  )
  return { run, requests, toolOptions, chunks, service }
}

function imageParts(messages: LLMMessage[]): number {
  return messages.reduce((total, m) => total + (Array.isArray(m.content) ? m.content.filter((p) => p.type === 'image_url').length : 0), 0)
}

describe('LlmService tool images', () => {
  it('shows a vision model what its tool drew, after the tool result', async () => {
    const { run, requests, toolOptions } = createDrawingTurn({ vision: true })
    await run()

    expect(toolOptions).toEqual([{ imagesShownToModel: true }])
    const second = requests[1].messages
    expect(second.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    // The tool result text holds no stored id.
    expect(second[3].content).toBe('{"success":true,"shown_to_user":true,"title":"Plan"}')
    expect(second[4]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: TOOL_IMAGES_NOTE },
        { type: 'text', text: 'draw_svg "Plan", rendered as PNG:' },
        { type: 'image_url', image_url: { url: PNG_URL } }
      ]
    })
  })

  it('replays the images the next turn exactly as they were sent', async () => {
    const { run, requests, chunks, service } = createDrawingTurn({ vision: true })
    await run()
    const live = requests[1].messages.slice(2)

    const result = chunks.find((c) => c.type === 'tool_result')!.toolCall!
    requests.length = 0
    await service.orchestrateStream(
      {
        conversationId: 'c1',
        model: 'test',
        provider: 'openrouter',
        messages: [
          { role: 'user', content: 'draw a plan', timestamp: '2026-01-01T00:00:00.000Z' },
          { role: 'assistant', content: 'Looks right.', timestamp: 't', toolCalls: [{ ...result, contentOffset: 0 }] },
          { role: 'user', content: 'thanks', timestamp: '2026-01-01T00:01:00.000Z' }
        ]
      },
      'stream-draw-2',
      { send: () => {} },
      async (tc) => tc
    )
    const replayed = requests[0].messages.slice(2, 2 + live.length)
    expect(replayed).toEqual(live.map((m) => (m.role === 'assistant' ? { ...m, tool_calls: m.tool_calls } : m)))
    // The closing text follows.
    expect(requests[0].messages[2 + live.length]).toMatchObject({ role: 'assistant', content: 'Looks right.' })
  })

  it('keeps images from a model that does not say it takes them', async () => {
    for (const vision of [undefined, false]) {
      const { run, requests, toolOptions } = createDrawingTurn({ vision })
      await run()
      expect(toolOptions).toEqual([{ imagesShownToModel: false }])
      expect(requests[1].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
      expect(imageParts(requests[1].messages)).toBe(0)
    }
  })

  it('follows the per-model Vision switch over what the server says', async () => {
    const on = createDrawingTurn({ visionMode: 'on' })
    await on.run()
    expect(on.toolOptions).toEqual([{ imagesShownToModel: true }])
    expect(imageParts(on.requests[1].messages)).toBe(1)

    const off = createDrawingTurn({ vision: true, visionMode: 'off' })
    await off.run()
    expect(off.toolOptions).toEqual([{ imagesShownToModel: false }])
    expect(imageParts(off.requests[1].messages)).toBe(0)
  })

  it('offers generate_image only when it is set up', async () => {
    const hidden = createDrawingTurn({ vision: true })
    await hidden.run()
    expect(hidden.requests[0].tools.map((t) => t.function.name)).not.toContain(GENERATE_IMAGE_TOOL)

    const shown = createDrawingTurn({ vision: true, imageGeneration: true })
    await shown.run()
    expect(shown.requests[0].tools.map((t) => t.function.name)).toContain(GENERATE_IMAGE_TOOL)
  })
})

// ─── Image models ────────────────────────────────────────────────────────────

function axiosError(status: number, message: string): AxiosError {
  const config = { headers: new AxiosHeaders() }
  return new AxiosError(message, 'ERR_BAD_REQUEST', config, {}, {
    status, statusText: '', headers: {}, config, data: { error: { message } }
  })
}

function imageSettings(provider: 'openrouter' | 'openai', model: string): Settings {
  const settings = sanitizeSettings(undefined)
  settings.imageGeneration = { enabled: true, provider, model }
  settings.providers[provider].apiKey = 'key'
  return settings
}

describe('draw_mermaid', () => {
  const call = (mermaid: unknown, title: unknown = 'Flow'): ToolCall => ({ id: 'm1', name: 'draw_mermaid', arguments: { title, mermaid } })

  it('renders a valid diagram: the SVG for the chat, a PNG for a model that can see', async () => {
    const { context, renderMermaid, renderSvg, saved } = mermaidContext()
    const { result } = await executeTool(call(MERMAID_SOURCE), context)

    expect(renderMermaid).toHaveBeenCalledWith(MERMAID_SOURCE)
    expect(renderSvg).toHaveBeenCalledWith(MERMAID_SVG)
    expect(saved).toEqual([{ data: PNG, mimeType: 'image/png' }])
    expect(result).toEqual({
      success: true,
      shown_to_user: true,
      title: 'Flow',
      diagram_type: 'flowchart-v2',
      svg: MERMAID_SVG,
      image: { blobId: BLOB_ID, mimeType: 'image/png' }
    })
    // The model reads neither the SVG nor the stored id.
    expect(formatToolResultForModel('draw_mermaid', result))
      .toBe('{"success":true,"shown_to_user":true,"title":"Flow","diagram_type":"flowchart-v2"}')
  })

  it('makes no PNG for a model that can not see, and still shows a diagram the PNG fails for', async () => {
    const blind = mermaidContext({ shownToModel: false })
    const { result } = await executeTool(call(MERMAID_SOURCE, ''), blind.context)
    expect(blind.renderSvg).not.toHaveBeenCalled()
    expect(result).toMatchObject({ title: 'Diagram', svg: MERMAID_SVG })
    expect(result).not.toHaveProperty('image')

    const failing = mermaidContext()
    failing.renderSvg.mockRejectedValueOnce(new Error('no canvas'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await executeTool(call(MERMAID_SOURCE), failing.context)).result).toMatchObject({ success: true, svg: MERMAID_SVG })
  })

  it('returns a syntax error as an error result, with Mermaid\'s message and line', async () => {
    const message = 'Parse error on line 3:\n...TD  A --> B  B -->> C[[\n---------------------^\nExpecting \'NODE_STRING\', got \'TAGEND\''
    const { context } = mermaidContext({ render: async () => ({ ok: false, syntaxError: { message, line: 3 } }) })
    const { result } = await executeTool(call('flowchart TD\n  A --> B\n  B -->> C[['), context)
    expect(result).toEqual({ error: `The Mermaid source has a syntax error: ${message}`, code: 'INVALID_INPUT' })
  })

  it('refuses oversized source without rendering it', async () => {
    const { context, renderMermaid } = mermaidContext()
    const { result } = await executeTool(call(`flowchart TD\n${'A'.repeat(200_001)}`), context)
    expect(renderMermaid).not.toHaveBeenCalled()
    expect(result).toMatchObject({ code: 'INVALID_INPUT', error: expect.stringContaining('the limit is 200,000') })
  })

  it('refuses a render with HTML labels, naming the diagram type', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>'
    const { context } = mermaidContext({ render: async () => ({ ok: true, svg, diagramType: 'architecture-beta' }) })
    const { result } = await executeTool(call('architecture-beta\n  service db(database)[DB]'), context)
    expect(result).toMatchObject({ code: 'INVALID_INPUT', error: expect.stringContaining('this architecture-beta diagram with HTML labels') })
  })

  it('turns a render that times out or crashes into an error result, not a failed turn', async () => {
    const { context } = mermaidContext({ render: async () => { throw new Error('Rendering the diagram took too long') } })
    const { result } = await executeTool(call(MERMAID_SOURCE), context)
    expect(result).toEqual({ error: 'The diagram could not be rendered: Rendering the diagram took too long', code: 'RENDER_FAILED' })

    const { result: noWindow } = await executeTool(call(MERMAID_SOURCE), { win: null, workspace: {} as WorkspaceService })
    expect(noWindow).toMatchObject({ code: 'UNAVAILABLE' })
  })

  it('shows the model its diagram, then replays the call the next turn exactly as sent', async () => {
    const { run, requests, chunks, service } = createDrawingTurn({ vision: true, mermaid: true })
    await run()
    const live = requests[1].messages.slice(2)
    expect(live.map((m) => m.role)).toEqual(['assistant', 'tool', 'user'])
    // The source stays in the call's arguments; the result holds no SVG.
    expect(JSON.parse(live[0].tool_calls![0].function.arguments)).toEqual({ title: 'Plan', mermaid: MERMAID_SOURCE })
    expect(live[1].content).toBe('{"success":true,"shown_to_user":true,"title":"Plan","diagram_type":"flowchart-v2"}')
    expect(live[2].content).toEqual([
      { type: 'text', text: TOOL_IMAGES_NOTE },
      { type: 'text', text: 'draw_mermaid "Plan", rendered as PNG:' },
      { type: 'image_url', image_url: { url: PNG_URL } }
    ])

    // The stored call keeps the SVG for the chat.
    const result = chunks.find((c) => c.type === 'tool_result')!.toolCall!
    expect(result.result).toMatchObject({ svg: MERMAID_SVG })

    requests.length = 0
    await service.orchestrateStream(
      {
        conversationId: 'c1',
        model: 'test',
        provider: 'openrouter',
        messages: [
          { role: 'user', content: 'draw a plan', timestamp: '2026-01-01T00:00:00.000Z' },
          { role: 'assistant', content: 'Looks right.', timestamp: 't', toolCalls: [{ ...result, contentOffset: 0 }] },
          { role: 'user', content: 'thanks', timestamp: '2026-01-01T00:01:00.000Z' }
        ]
      },
      'stream-mermaid-2',
      { send: () => {} },
      async (tc) => tc
    )
    expect(requests[0].messages.slice(2, 2 + live.length)).toEqual(live)
    expect(JSON.stringify(requests[0].messages)).not.toContain('<svg')
  })
})

describe('ImageGenerationService', () => {
  it('reads pictures from Images API and chat responses', () => {
    const b64 = PNG.toString('base64')
    expect(imageFromImagesResponse({ data: [{ b64_json: b64 }] })).toEqual(PNG)
    expect(imageFromImagesResponse({ data: [] })).toBeNull()
    expect(imageFromChatResponse({ choices: [{ message: { content: 'Here.', images: [{ type: 'image_url', image_url: { url: PNG_URL } }] } }] }))
      .toEqual({ image: PNG, text: 'Here.' })
    expect(imageFromChatResponse({ choices: [{ message: { content: 'I cannot draw that.' } }] }))
      .toEqual({ image: null, text: 'I cannot draw that.' })
    expect(decodeImagePayload('not base64!')).toBeNull()
  })

  it('maps shapes to sizes every GPT Image model takes', () => {
    expect(openAiImageSize('16:9')).toBe('1536x1024')
    expect(openAiImageSize('2:3')).toBe('1024x1536')
    expect(openAiImageSize('1:1')).toBe('1024x1024')
    expect(openAiImageSize(undefined)).toBe('auto')
  })

  it('uses OpenRouter\'s Images API, with source images as references', async () => {
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { data: [{ b64_json: PNG.toString('base64') }] } })
    const service = new ImageGenerationService(() => imageSettings('openrouter', 'some/image-model'))
    const image = await service.generate({ prompt: 'a cat', aspectRatio: '16:9', sourceImages: [{ data: PNG, mimeType: 'image/png' }] })

    expect(image).toMatchObject({ mimeType: 'image/png', provider: 'openrouter', model: 'some/image-model' })
    expect(post).toHaveBeenCalledTimes(1)
    const [url, body, config] = post.mock.calls[0] as [string, Record<string, unknown>, { headers: Record<string, string> }]
    expect(url).toBe('https://openrouter.ai/api/v1/images')
    expect(body).toMatchObject({ model: 'some/image-model', prompt: 'a cat', aspect_ratio: '16:9', response_format: 'b64_json' })
    expect(body.input_references).toEqual([{ type: 'image_url', image_url: { url: PNG_URL } }])
    expect(config.headers.Authorization).toBe('Bearer key')
  })

  it('falls back to chat completions for chat image models (Nano Banana)', async () => {
    const post = vi.spyOn(axios, 'post')
      .mockRejectedValueOnce(axiosError(400, 'model not available on the Images API'))
      .mockResolvedValueOnce({ data: { choices: [{ message: { content: '', images: [{ image_url: { url: PNG_URL } }] } }] } })
    const service = new ImageGenerationService(() => imageSettings('openrouter', 'google/gemini-2.5-flash-image'))
    const image = await service.generate({ prompt: 'a cat', aspectRatio: '1:1' })

    expect(image.data).toEqual(PNG)
    const [url, body] = post.mock.calls[1] as [string, Record<string, unknown>]
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(body).toMatchObject({ modalities: ['image', 'text'], image_config: { aspect_ratio: '1:1' }, stream: false })
  })

  it('reads what OpenRouter billed for the picture, from either API, and nothing when it says nothing', async () => {
    vi.spyOn(axios, 'post').mockResolvedValueOnce({ data: { data: [{ b64_json: PNG.toString('base64') }], usage: { cost: 0.04 } } })
    const service = new ImageGenerationService(() => imageSettings('openrouter', 'some/image-model'))
    expect((await service.generate({ prompt: 'a cat' })).cost).toBe(0.04)

    vi.restoreAllMocks()
    vi.spyOn(axios, 'post')
      .mockRejectedValueOnce(axiosError(400, 'model not available on the Images API'))
      .mockResolvedValueOnce({ data: { choices: [{ message: { content: '', images: [{ image_url: { url: PNG_URL } }] } }], usage: { cost: 0.039 } } })
    const chat = new ImageGenerationService(() => imageSettings('openrouter', 'google/gemini-2.5-flash-image'))
    expect((await chat.generate({ prompt: 'a cat' })).cost).toBe(0.039)

    vi.restoreAllMocks()
    vi.spyOn(axios, 'post').mockResolvedValueOnce({ data: { data: [{ b64_json: PNG.toString('base64') }] } })
    const openAi = new ImageGenerationService(() => imageSettings('openai', 'gpt-image-2'))
    expect(await openAi.generate({ prompt: 'a cat' })).not.toHaveProperty('cost')
  })

  it('does not fall back after an auth or billing failure', async () => {
    const post = vi.spyOn(axios, 'post').mockRejectedValueOnce(axiosError(402, 'Insufficient credits'))
    const service = new ImageGenerationService(() => imageSettings('openrouter', 'google/gemini-2.5-flash-image'))
    await expect(service.generate({ prompt: 'a cat' })).rejects.toMatchObject({
      message: 'OpenRouter image request failed (402): Insufficient credits',
      status: 402,
      retryable: false
    })
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('calls OpenAI generations, or edits when given source images', async () => {
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { data: [{ b64_json: PNG.toString('base64') }] } })
    const service = new ImageGenerationService(() => imageSettings('openai', 'gpt-image-2'))
    await service.generate({ prompt: 'a cat', aspectRatio: '9:16' })
    await service.generate({ prompt: 'make it blue', sourceImages: [{ data: PNG, mimeType: 'image/png' }] })

    expect(post.mock.calls[0][0]).toBe('https://api.openai.com/v1/images/generations')
    expect(post.mock.calls[0][1]).toEqual({ model: 'gpt-image-2', prompt: 'a cat', n: 1, size: '1024x1536' })
    expect(post.mock.calls[1][0]).toBe('https://api.openai.com/v1/images/edits')
    expect(post.mock.calls[1][1]).toMatchObject({ images: [{ image_url: PNG_URL }], size: 'auto' })
  })

  it('refuses an answer that is not an image', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { data: [{ b64_json: Buffer.from('<html>nope</html>').toString('base64') }] } })
    const service = new ImageGenerationService(() => imageSettings('openai', 'gpt-image-2'))
    await expect(service.generate({ prompt: 'a cat' })).rejects.toThrow('not a PNG, JPEG, WebP or GIF')
  })
})

describe('OpenRouter model vision', () => {
  it('reads image input from the model listing', async () => {
    vi.spyOn(axios, 'get').mockResolvedValue({
      data: {
        data: [
          { id: 'deepseek/flash', architecture: { input_modalities: ['text', 'image'] } },
          { id: 'text/only', architecture: { input_modalities: ['text'] } },
          { id: 'unknown/model' }
        ]
      }
    })
    const provider = new OpenAIProvider('', 'https://openrouter.ai/api/v1')
    expect((await provider.getModelInfo('deepseek/flash')).capabilities).toEqual({ vision: true, audio: false })
    expect((await provider.getModelInfo('text/only')).capabilities).toEqual({ vision: false, audio: false })
    expect((await provider.getModelInfo('unknown/model')).capabilities).toEqual({})
  })
})

// ─── Storage ─────────────────────────────────────────────────────────────────

describe('ConversationService tool images', () => {
  const opened: ConversationService[] = []
  afterEach(() => {
    for (const service of opened.splice(0)) service.close()
  })

  it('keeps an image with its reply and finds it by image_id within the chat only', () => {
    const service = new ConversationService(':memory:')
    opened.push(service)
    const chat = service.createConversation({ title: 'Pictures' })
    const other = service.createConversation({ title: 'Other' })
    service.createMessage({ conversationId: chat.id, role: 'user', content: 'draw' })
    const reply = service.createMessage({ conversationId: chat.id, role: 'assistant', content: '' })

    const blobId = service.storeMessageImage(reply.id, PNG, 'image/png')
    expect(blobId).toBe(createHash('sha256').update(PNG).digest('hex'))
    expect(service.findConversationImage(chat.id, imageIdFor(blobId))).toMatchObject({ blobId, mimeType: 'image/png', data: PNG })
    expect(service.findConversationImage(other.id, imageIdFor(blobId))).toBeNull()
    expect(service.findConversationImage(chat.id, 'zzzz')).toBeNull()
    expect(() => service.storeMessageImage(reply.id, PNG, 'image/svg+xml')).toThrow('Unsupported image type')

    // Deleting the reply deletes the image.
    service.deleteMessageBranch(chat.id, reply.id)
    expect(service.getAttachmentBlob(blobId)).toBeNull()
  })
})

describe('chat export with tool images', () => {
  const opened: ConversationService[] = []
  afterEach(() => {
    for (const service of opened.splice(0)) service.close()
  })

  function chatWithGeneratedImage() {
    const service = new ConversationService(':memory:')
    opened.push(service)
    const chat = service.createConversation({ title: 'Pictures' })
    service.createMessage({ conversationId: chat.id, role: 'user', content: 'make a flag' })
    const reply = service.createMessage({ conversationId: chat.id, role: 'assistant', content: 'Here it is.' })
    const blobId = service.storeMessageImage(reply.id, PNG, 'image/png')
    const toolCalls: ToolCall[] = [{
      id: 'call-1',
      name: GENERATE_IMAGE_TOOL,
      arguments: { prompt: 'a flag', title: 'Flag' },
      result: { success: true, shown_to_user: true, image_id: imageIdFor(blobId), title: 'Flag', image: { blobId, mimeType: 'image/png' } }
    }]
    service.updateMessage(reply.id, { toolCalls: JSON.stringify(toolCalls) })
    return { service, chat, blobId }
  }

  it('carries generated images through export and import, under the same id', async () => {
    const { service, chat, blobId } = chatWithGeneratedImage()
    const transfer = new ChatTransferService(service)
    const xml = transfer.exportConversation(chat.id, 'xml')
    expect(xml).toContain(`<toolImage blobId="${blobId}" mimeType="image/png">`)

    // Into a fresh database, as on another computer.
    const target = new ConversationService(':memory:')
    opened.push(target)
    const { conversation } = await new ChatTransferService(target).importFromXml(xml)
    const reply = target.listMessages(conversation.id).find((m) => m.role === 'assistant')!
    const imported = parseStoredToolCalls(reply.toolCalls)!
    expect(toolResultImage(imported[0])).toEqual({ blobId, mimeType: 'image/png' })
    expect(target.getAttachmentBlob(blobId)).toEqual({ mimeType: 'image/png', data: PNG })
    expect(target.findConversationImage(conversation.id, imageIdFor(blobId))?.blobId).toBe(blobId)
  })

  it('skips a tool image whose bytes do not match its id', async () => {
    const { service, chat, blobId } = chatWithGeneratedImage()
    const xml = new ChatTransferService(service).exportConversation(chat.id, 'xml')
    const other = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9])
    const tampered = xml.replace(PNG.toString('base64'), other.toString('base64'))

    const target = new ConversationService(':memory:')
    opened.push(target)
    await new ChatTransferService(target).importFromXml(tampered)
    expect(target.getAttachmentBlob(blobId)).toBeNull()
    expect(target.getStoredImageBytes()).toBe(0)
  })

  it('exports nothing for an image the user removed', () => {
    const { service, chat, blobId } = chatWithGeneratedImage()
    service.removeStoredImage(blobId)
    expect(new ChatTransferService(service).exportConversation(chat.id, 'xml')).not.toContain('<toolImages>')
  })
})

describe('image model discovery', () => {
  const imagesListing = {
    data: [
      { id: 'openai/gpt-image-2', name: 'OpenAI: GPT Image 2', architecture: { output_modalities: ['image'] }, supported_parameters: { input_references: { type: 'range', min: 0, max: 16 } } },
      { id: 'google/gemini-nano-banana-2.1', name: 'Google: Nano Banana 2.1', architecture: { output_modalities: ['image', 'text'] }, supported_parameters: { input_references: { type: 'range', min: 0, max: 14 } } },
      { id: 'black-forest-labs/flux-3-image', name: 'Black Forest Labs: FLUX.3', supported_parameters: { input_references: { type: 'range', min: 0, max: 0 } } },
      { id: 'google/gemini-nano-banana-2.1', name: 'duplicate' }
    ]
  }

  it('reads image models with names and whether they edit', () => {
    expect(readImageModels(imagesListing, false)).toEqual([
      { id: 'black-forest-labs/flux-3-image', name: 'Black Forest Labs: FLUX.3', editsImages: false },
      { id: 'google/gemini-nano-banana-2.1', name: 'Google: Nano Banana 2.1', editsImages: true },
      { id: 'openai/gpt-image-2', name: 'OpenAI: GPT Image 2', editsImages: true }
    ])
  })

  it('keeps only image output from a general listing, without the routers', () => {
    const listing = {
      data: [
        { id: 'openrouter/auto', architecture: { output_modalities: ['text', 'image'] } },
        { id: 'deepseek/flash', architecture: { output_modalities: ['text'] } },
        { id: 'google/gemini-2.5-flash-image', architecture: { output_modalities: ['image', 'text'] } }
      ]
    }
    expect(readImageModels(listing, true).map((m) => m.id)).toEqual(['google/gemini-2.5-flash-image'])
  })

  it('labels and groups models for the picker', () => {
    const groups = groupImageModels(readImageModels(imagesListing, false))
    expect(groups.map((g) => g.vendor)).toEqual(['black-forest-labs', 'google', 'openai'])
    expect(groups.map((g) => g.models.map(imageModelLabel))).toEqual([['FLUX.3 (no edits)'], ['Nano Banana 2.1'], ['GPT Image 2']])
    expect(imageModelLabel({ id: 'gpt-image-2' })).toBe('gpt-image-2')
  })

  it('lists OpenRouter models from the Images API, falling back to the model listing', async () => {
    const get = vi.spyOn(axios, 'get').mockResolvedValueOnce({ data: imagesListing })
    const service = new ImageGenerationService(() => imageSettings('openrouter', 'x'))
    expect(await service.listModels('openrouter')).toHaveLength(3)
    expect(get.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/images/models')

    get.mockRejectedValueOnce(axiosError(404, 'no such route'))
      .mockResolvedValueOnce({ data: { data: [{ id: 'google/gemini-2.5-flash-image', architecture: { output_modalities: ['image'] } }] } })
    expect((await service.listModels('openrouter')).map((m) => m.id)).toEqual(['google/gemini-2.5-flash-image'])
    expect(get.mock.calls[2][0]).toBe('https://openrouter.ai/api/v1/models?output_modalities=image')
  })

  it('lists only OpenAI\'s image models', async () => {
    vi.spyOn(axios, 'get').mockResolvedValue({ data: { data: [{ id: 'gpt-5' }, { id: 'gpt-image-2' }, { id: 'dall-e-3' }, { id: 'chatgpt-image-latest' }, { id: 'text-embedding-3' }] } })
    const service = new ImageGenerationService(() => imageSettings('openai', 'gpt-image-2'))
    expect((await service.listModels('openai')).map((m) => m.id)).toEqual(['chatgpt-image-latest', 'dall-e-3', 'gpt-image-2'])
  })

  it('says which provider failed to list', async () => {
    vi.spyOn(axios, 'get').mockRejectedValue(axiosError(401, 'bad key'))
    const service = new ImageGenerationService(() => imageSettings('openai', 'gpt-image-2'))
    await expect(service.listModels('openai')).rejects.toThrow('Could not list OpenAI image models: bad key')
  })
})
