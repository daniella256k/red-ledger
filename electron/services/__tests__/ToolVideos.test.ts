import { afterEach, describe, expect, it, vi } from 'vitest'
import axios, { AxiosError, AxiosHeaders } from 'axios'
import { createHash } from 'crypto'
import { LlmService, buildToolImagesMessage } from '../LlmService'
import { sanitizeSettings, sanitizeVideoGeneration } from '../SettingsService'
import { ConversationService } from '../ConversationService'
import { ChatTransferService } from '../ChatTransferService'
import { VideoGenerationService, initVideoGenerationService, readVideoModels } from '../VideoGenerationService'
import { blobResponse, parseByteRange } from '../blobResponse'
import { parseStoredToolCalls } from '../../../src/lib/storedToolCalls'
import { BaseLLMProvider, type ModelInfo, type ProviderSendOptions } from '../../lib/providers/base'
import { registerProvider } from '../../lib/providers/registry'
import '../../lib/tools/executor'
import { dispatchTool, type ToolImages } from '../../lib/tools/registry'
import { TOOL_IMAGES_NOTE, imageIdFor, resultWithoutImage } from '../../../src/lib/toolImages'
import {
  DEFAULT_VIDEO_MODEL,
  GENERATE_VIDEO_TOOL,
  allowedVideoDurations,
  generatedVideoOf,
  groupVideoModels,
  sniffVideoMimeType,
  toolResultVideo,
  videoFramesOf,
  videoGenerationProblem,
  videoModelLabel,
  videoToolParameters
} from '../../../src/lib/toolVideos'
import type { Settings, ToolCall, VideoModelInfo } from '../../../src/types'

/** The start of an MP4 file: an ftyp box. */
const MP4 = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 1, 2, 3, 4, 5, 6, 7, 8])
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
const VIDEO_ID = 'a'.repeat(64)
const FRAME_IDS = ['c'.repeat(64), 'd'.repeat(64)]

const FLUX: VideoModelInfo = {
  id: DEFAULT_VIDEO_MODEL,
  name: 'Black Forest Labs: FLUX 3.1 Video',
  durations: [5, 6, 7, 8, 9, 10, 11, 12, 15, 20],
  aspectRatios: ['21:9', '16:9', '1:1', '9:16'],
  resolutions: ['720p', '1080p', '4K'],
  qualities: ['low', 'high'],
  frameImages: ['first_frame'],
  audio: true
}

afterEach(() => {
  vi.restoreAllMocks()
})

function videoSettings(patch: Partial<Settings['videoGeneration']> = {}): Settings {
  const settings = sanitizeSettings(undefined)
  settings.videoGeneration = { ...settings.videoGeneration, enabled: true, ...patch }
  settings.providers.openrouter.apiKey = 'sk-or'
  settings.providers.openrouter.baseUrl = 'https://openrouter.ai/api/v1'
  return settings
}

const videoCall: ToolCall = {
  id: 'v1',
  name: GENERATE_VIDEO_TOOL,
  arguments: { prompt: 'a red kite over hills', title: 'Kite' },
  result: {
    success: true,
    shown_to_user: true,
    title: 'Kite',
    model: DEFAULT_VIDEO_MODEL,
    duration_seconds: 5,
    frames: [
      { image_id: imageIdFor(FRAME_IDS[0]), at: 0, blobId: FRAME_IDS[0], mimeType: 'image/jpeg' },
      { image_id: imageIdFor(FRAME_IDS[1]), at: 4.9, blobId: FRAME_IDS[1], mimeType: 'image/jpeg' }
    ],
    video: { blobId: VIDEO_ID, mimeType: 'video/mp4' }
  }
}

describe('tool video helpers', () => {
  it('reads the clip and its stills from a successful result only', () => {
    expect(toolResultVideo(videoCall)).toEqual({ blobId: VIDEO_ID, mimeType: 'video/mp4' })
    expect(generatedVideoOf(videoCall)).toEqual({ title: 'Kite', prompt: 'a red kite over hills', video: { blobId: VIDEO_ID, mimeType: 'video/mp4' } })
    expect(videoFramesOf(videoCall).map((frame) => frame.at)).toEqual([0, 4.9])
    expect(toolResultVideo({ ...videoCall, result: { error: 'failed' } })).toBeNull()
    expect(toolResultVideo({ ...videoCall, name: 'generate_image' })).toBeNull()
  })

  it('gives the model the stills by image_id, without stored ids', () => {
    expect(resultWithoutImage(videoCall.result)).toEqual({
      success: true,
      shown_to_user: true,
      title: 'Kite',
      model: DEFAULT_VIDEO_MODEL,
      duration_seconds: 5,
      frames: [
        { image_id: imageIdFor(FRAME_IDS[0]), at_seconds: 0 },
        { image_id: imageIdFor(FRAME_IDS[1]), at_seconds: 4.9 }
      ]
    })
  })

  it('shows a vision model each still, labelled with where it is in the clip', () => {
    const message = buildToolImagesMessage([videoCall], (image) => `data:${image.mimeType};base64,x`)
    expect(message).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: TOOL_IMAGES_NOTE },
        { type: 'text', text: `generate_video "Kite", frame at 0s (image_id: ${imageIdFor(FRAME_IDS[0])}):` },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,x' } },
        { type: 'text', text: `generate_video "Kite", frame at 4.9s (image_id: ${imageIdFor(FRAME_IDS[1])}):` },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,x' } }
      ]
    })
  })

  it('tells video types from their bytes', () => {
    expect(sniffVideoMimeType(MP4)).toBe('video/mp4')
    expect(sniffVideoMimeType(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0]))).toBe('video/webm')
    expect(sniffVideoMimeType(JPEG)).toBeNull()
  })

  it('offers the chosen model\'s lengths up to the set longest, and its own shapes and frames', () => {
    const parameters = videoToolParameters(videoSettings({ modelInfo: FLUX, maxDuration: 10 }).videoGeneration)
    expect(parameters.properties.duration).toMatchObject({ type: 'integer', enum: [5, 6, 7, 8, 9, 10] })
    expect(parameters.properties.aspect_ratio).toMatchObject({ enum: FLUX.aspectRatios })
    expect(parameters.properties.first_frame).toBeDefined()
    expect(parameters.properties.last_frame).toBeUndefined()
    expect(parameters.required).toEqual(['prompt'])

    // A typed id: common shapes, both frames, lengths bounded by the setting.
    const typed = videoToolParameters(videoSettings({ model: 'someone/new-video', modelInfo: null, maxDuration: 8 }).videoGeneration)
    expect(typed.properties.duration).toMatchObject({ type: 'integer', maximum: 8 })
    expect(typed.properties.last_frame).toBeDefined()

    expect(allowedVideoDurations(FLUX, 3)).toEqual([5])
  })

  it('says why generate_video cannot run', () => {
    const settings = sanitizeSettings(undefined)
    expect(videoGenerationProblem(settings)).toBe('Video generation is turned off in Settings.')
    settings.videoGeneration.enabled = true
    expect(videoGenerationProblem(settings)).toBe('Video generation needs an OpenRouter API key in Settings.')
    settings.providers.openrouter.apiKey = 'k'
    expect(videoGenerationProblem(settings)).toBeNull()
  })

  it('labels and groups models for the picker', () => {
    expect(videoModelLabel(FLUX)).toBe('FLUX 3.1 Video')
    expect(videoModelLabel({ id: 'google/veo-3.1' })).toBe('veo-3.1')
    expect(groupVideoModels([{ id: 'google/veo-3.1' }, FLUX]).map((group) => group.vendor)).toEqual(['black-forest-labs', 'google'])
  })
})

describe('video generation settings', () => {
  it('fills defaults: off, FLUX 3.1 Video, 10 second clips with sound', () => {
    expect(sanitizeVideoGeneration(undefined)).toEqual({
      enabled: false,
      model: DEFAULT_VIDEO_MODEL,
      modelInfo: null,
      resolution: '',
      quality: '',
      maxDuration: 10,
      audio: true
    })
  })

  it('keeps model details only for the chosen model, and bounds the longest clip', () => {
    const kept = sanitizeVideoGeneration({ enabled: true, model: FLUX.id, modelInfo: FLUX, maxDuration: 500, resolution: '720p' })
    expect(kept.modelInfo).toEqual(FLUX)
    expect(kept.maxDuration).toBe(60)
    expect(kept.resolution).toBe('720p')
    expect(sanitizeVideoGeneration({ model: 'google/veo-3.1', modelInfo: FLUX }).modelInfo).toBeNull()
    expect(sanitizeVideoGeneration({ modelInfo: { id: FLUX.id, durations: [-1, 5, 'x'] } }).modelInfo).toEqual({ id: FLUX.id, durations: [5] })
  })
})

describe('video model discovery', () => {
  const listing = {
    data: [
      {
        id: 'black-forest-labs/flux-3-1-video',
        name: 'Black Forest Labs: FLUX 3.1 Video',
        supported_durations: [5, 10],
        supported_frame_images: ['first_frame'],
        generate_audio: true,
        required_input_modalities: ['text'],
        output_modalities: [{
          type: 'video',
          supported_parameters: {
            resolution: { type: 'enum', values: ['720p', '1080p'] },
            quality: { type: 'enum', values: ['low', 'high'] },
            aspect_ratio: { type: 'enum', values: ['16:9', '9:16'] },
            duration: { type: 'enum', values: [5, 6, 7] }
          }
        }]
      },
      {
        id: 'google/veo-3.1',
        name: 'Google: Veo 3.1',
        supported_durations: [-1, 4, 6, 8],
        supported_frame_images: ['first_frame', 'last_frame'],
        supported_aspect_ratios: ['16:9'],
        generate_audio: true,
        required_input_modalities: [],
        output_modalities: [{ type: 'video', supported_parameters: {} }]
      },
      { id: 'heygen/avatar', required_input_modalities: ['audio'], output_modalities: [{ type: 'video' }] },
      { id: 'black-forest-labs/flux-video-edit', required_input_modalities: ['text', 'video'], output_modalities: [{ type: 'video' }] },
      { id: 'x/editor', output_modalities: [{ type: 'video', supported_parameters: { task: { type: 'enum', values: ['edit'] } } }] },
      { id: 'x/text-only', output_modalities: [{ type: 'text' }] }
    ]
  }

  it('keeps models that make a clip from a prompt, with what each takes', () => {
    expect(readVideoModels(listing)).toEqual([
      {
        id: 'black-forest-labs/flux-3-1-video',
        name: 'Black Forest Labs: FLUX 3.1 Video',
        durations: [5, 6, 7],
        aspectRatios: ['16:9', '9:16'],
        resolutions: ['720p', '1080p'],
        qualities: ['low', 'high'],
        frameImages: ['first_frame'],
        audio: true
      },
      {
        id: 'google/veo-3.1',
        name: 'Google: Veo 3.1',
        durations: [4, 6, 8],
        aspectRatios: ['16:9'],
        frameImages: ['first_frame', 'last_frame'],
        audio: true
      }
    ])
  })

  it('lists from the video listing, falling back to the model listing', async () => {
    const get = vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
      if (url.endsWith('/videos/models')) throw new Error('404')
      return { data: listing }
    })
    const models = await new VideoGenerationService(() => videoSettings()).listModels()
    expect(models.map((model) => model.id)).toEqual(['black-forest-labs/flux-3-1-video', 'google/veo-3.1'])
    expect(get.mock.calls.map((call) => call[0])).toEqual([
      'https://openrouter.ai/api/v1/videos/models',
      'https://openrouter.ai/api/v1/models?output_modalities=video'
    ])
  })
})

function axiosError(status: number, message: string): AxiosError {
  const config = { headers: new AxiosHeaders() }
  return new AxiosError(message, 'ERR_BAD_REQUEST', config, {}, {
    status, statusText: '', headers: {}, config, data: { error: { message } }
  })
}

describe('VideoGenerationService', () => {
  const noWait = async () => {}

  it('starts a job, follows it to the end and downloads the clip', async () => {
    const settings = videoSettings({ modelInfo: FLUX, resolution: '1080p', quality: 'high', audio: false })
    const post = vi.spyOn(axios, 'post').mockResolvedValue({
      data: { id: 'job 1', polling_url: 'https://openrouter.ai/api/v1/videos/job%201', status: 'pending' }
    })
    const statuses = ['in_progress', 'completed']
    const get = vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
      if (url.includes('/content')) return { data: MP4.buffer.slice(MP4.byteOffset, MP4.byteOffset + MP4.length) }
      const status = statuses.shift()
      return {
        data: {
          id: 'job 1',
          status,
          ...(status === 'completed'
            ? { unsigned_urls: ['https://openrouter.ai/api/v1/videos/job%201/content?index=0'], usage: { cost: 1.1 } }
            : {})
        }
      }
    })

    const result = await new VideoGenerationService(() => settings, noWait).generate({
      prompt: 'a kite',
      duration: 5,
      aspectRatio: '16:9',
      firstFrame: { data: JPEG, mimeType: 'image/jpeg' }
    })

    expect(post.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/videos')
    expect(post.mock.calls[0][1]).toEqual({
      model: DEFAULT_VIDEO_MODEL,
      prompt: 'a kite',
      duration: 5,
      aspect_ratio: '16:9',
      resolution: '1080p',
      quality: 'high',
      generate_audio: false,
      frame_images: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG.toString('base64')}` }, frame_type: 'first_frame' }]
    })
    expect(get.mock.calls.map((call) => call[0])).toEqual([
      'https://openrouter.ai/api/v1/videos/job%201',
      'https://openrouter.ai/api/v1/videos/job%201',
      'https://openrouter.ai/api/v1/videos/job%201/content?index=0'
    ])
    expect(get.mock.calls[0][1]).toMatchObject({ headers: { Authorization: 'Bearer sk-or' } })
    expect(result).toMatchObject({ mimeType: 'video/mp4', model: DEFAULT_VIDEO_MODEL, duration: 5, resolution: '1080p', cost: 1.1 })
    expect(Buffer.compare(result.data, MP4)).toBe(0)
  })

  it('never sends the key to a polling or content URL on another site', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { id: 'j', polling_url: 'https://evil.example/poll', status: 'pending' } })
    const get = vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
      if (url.includes('/content')) return { data: MP4 }
      return { data: { id: 'j', status: 'completed', unsigned_urls: ['https://evil.example/file.mp4'] } }
    })
    await new VideoGenerationService(() => videoSettings({ modelInfo: FLUX }), noWait).generate({ prompt: 'x' })
    expect(get.mock.calls.map((call) => call[0])).toEqual([
      'https://openrouter.ai/api/v1/videos/j',
      'https://openrouter.ai/api/v1/videos/j/content?index=0'
    ])
  })

  it('leaves out resolution, quality and sound the model does not have', async () => {
    const veo: VideoModelInfo = { id: 'google/veo-3.1', resolutions: ['720p'] }
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { id: 'j', status: 'completed' } })
    vi.spyOn(axios, 'get').mockResolvedValue({ data: MP4 })
    await new VideoGenerationService(() => videoSettings({ model: veo.id, modelInfo: veo, resolution: '4K', quality: 'high' }), noWait)
      .generate({ prompt: 'x' })
    expect(post.mock.calls[0][1]).toEqual({ model: 'google/veo-3.1', prompt: 'x' })
  })

  it('reports a failed job with its reason', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { id: 'j', status: 'pending' } })
    vi.spyOn(axios, 'get').mockResolvedValue({ data: { id: 'j', status: 'failed', error: 'Content moderated' } })
    await expect(new VideoGenerationService(() => videoSettings({ modelInfo: FLUX }), noWait).generate({ prompt: 'x' }))
      .rejects.toThrow('The video job failed: Content moderated')
  })

  it('passes on what OpenRouter says about a bad request', async () => {
    vi.spyOn(axios, 'post').mockRejectedValue(axiosError(400, 'duration must be one of 4, 6, 8'))
    await expect(new VideoGenerationService(() => videoSettings({ modelInfo: FLUX }), noWait).generate({ prompt: 'x', duration: 5 }))
      .rejects.toMatchObject({ message: 'OpenRouter video request failed (400): duration must be one of 4, 6, 8', status: 400, retryable: false })
  })

  it('stops following the job when the reply is stopped', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { id: 'j', status: 'pending' } })
    const controller = new AbortController()
    controller.abort()
    await expect(new VideoGenerationService(() => videoSettings({ modelInfo: FLUX })).generate({ prompt: 'x', signal: controller.signal }))
      .rejects.toThrow('Stopped before the clip was finished')
  })

  it('refuses an answer that is not a video', async () => {
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { id: 'j', status: 'completed' } })
    vi.spyOn(axios, 'get').mockResolvedValue({ data: JPEG })
    await expect(new VideoGenerationService(() => videoSettings({ modelInfo: FLUX }), noWait).generate({ prompt: 'x' }))
      .rejects.toThrow('not an MP4, WebM or QuickTime video')
  })
})

describe('serving stored clips in byte ranges', () => {
  it('reads Range headers', () => {
    expect(parseByteRange(null, 100)).toBeNull()
    expect(parseByteRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 })
    expect(parseByteRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 })
    expect(parseByteRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 })
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
    expect(parseByteRange('bytes=100-', 100)).toBe('invalid')
    expect(parseByteRange('bytes=0-1,5-6', 100)).toBeNull()
  })

  it('answers with the part asked for', async () => {
    const blob = { data: Buffer.from('0123456789'), mimeType: 'video/mp4' }
    const part = blobResponse(blob, 'bytes=2-4')
    expect(part.status).toBe(206)
    expect(part.headers.get('content-range')).toBe('bytes 2-4/10')
    expect(await part.text()).toBe('234')

    const whole = blobResponse(blob, null)
    expect(whole.status).toBe(200)
    expect(whole.headers.get('accept-ranges')).toBe('bytes')
    expect(await whole.text()).toBe('0123456789')

    expect(blobResponse(blob, 'bytes=20-').status).toBe(416)
  })
})

// ─── The chat loop ───────────────────────────────────────────────────────────

function createVideoTurn(settings: Settings, vision: boolean) {
  const requests: ProviderSendOptions[] = []
  class VideoProvider extends BaseLLMProvider {
    sendStreaming(options: ProviderSendOptions) {
      requests.push({ ...options, messages: [...options.messages] })
      const round = requests.length
      queueMicrotask(() => {
        if (round === 1) {
          options.onChunk({ type: 'tool_call', toolCall: { id: 'v1', name: GENERATE_VIDEO_TOOL, arguments: videoCall.arguments } })
        } else {
          options.onChunk({ type: 'text', content: 'Done.' })
        }
        options.onChunk({ type: 'done' })
      })
      return { abort: () => {} }
    }
    async listModels() { return [] }
    override async getModelInfo(): Promise<ModelInfo> {
      return { contextLength: null, capabilities: { vision } }
    }
  }
  registerProvider({ name: 'openrouter', displayName: 'Video', defaultBaseUrl: '', factory: () => new VideoProvider('', '') })
  const service = new LlmService({
    getSettings: () => settings,
    getSystemPrompt: () => 'system',
    getAttachmentBlob: (id) => (FRAME_IDS.includes(id) ? { mimeType: 'image/jpeg', data: JPEG } : null)
  })
  const run = () => service.orchestrateStream(
    {
      conversationId: 'c1',
      model: 'test',
      provider: 'openrouter',
      messages: [{ role: 'user', content: 'make a kite clip', timestamp: '2026-01-01T00:00:00.000Z' }]
    },
    'stream-video',
    { send: () => {} },
    async (tc) => ({ ...tc, result: videoCall.result })
  )
  return { run, requests }
}

describe('LlmService and generate_video', () => {
  it('offers generate_video only when set up, with the chosen model\'s options', async () => {
    const off = createVideoTurn(sanitizeSettings(undefined), true)
    await off.run()
    expect(off.requests[0].tools.map((t) => t.function.name)).not.toContain(GENERATE_VIDEO_TOOL)

    const on = createVideoTurn(videoSettings({ modelInfo: FLUX, maxDuration: 6 }), true)
    await on.run()
    const tool = on.requests[0].tools.find((t) => t.function.name === GENERATE_VIDEO_TOOL)!
    expect(tool.function.parameters.properties?.duration).toMatchObject({ enum: [5, 6] })
  })

  it('shows a vision model the clip\'s stills after the tool result', async () => {
    const { run, requests } = createVideoTurn(videoSettings({ modelInfo: FLUX }), true)
    await run()
    const second = requests[1].messages
    expect(second.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(JSON.parse(second[3].content as string)).not.toHaveProperty('video')
    const images = (second[4].content as Array<{ type: string }>).filter((part) => part.type === 'image_url')
    expect(images).toHaveLength(2)
  })

  it('shows a model without vision no stills', async () => {
    const { run, requests } = createVideoTurn(videoSettings({ modelInfo: FLUX }), false)
    await run()
    expect(requests[1].messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
  })
})

// ─── Storage and export ──────────────────────────────────────────────────────

describe('stored clips', () => {
  const opened: ConversationService[] = []
  afterEach(() => {
    for (const service of opened.splice(0)) service.close()
  })

  function chatWithClip() {
    const service = new ConversationService(':memory:')
    opened.push(service)
    const chat = service.createConversation({ title: 'Clips' })
    service.createMessage({ conversationId: chat.id, role: 'user', content: 'make a clip' })
    const reply = service.createMessage({ conversationId: chat.id, role: 'assistant', content: 'Here.' })
    const videoId = service.storeMessageImage(reply.id, MP4, 'video/mp4')
    const frameId = service.storeMessageImage(reply.id, JPEG, 'image/jpeg')
    const toolCalls: ToolCall[] = [{
      ...videoCall,
      result: {
        success: true,
        shown_to_user: true,
        title: 'Kite',
        frames: [{ image_id: imageIdFor(frameId), at: 0, blobId: frameId, mimeType: 'image/jpeg' }],
        video: { blobId: videoId, mimeType: 'video/mp4' }
      }
    }]
    service.updateMessage(reply.id, { toolCalls: JSON.stringify(toolCalls) })
    return { service, chat, videoId, frameId }
  }

  it('keeps a clip with its reply; its stills can be found by image_id, the clip itself cannot', () => {
    const { service, chat, videoId, frameId } = chatWithClip()
    expect(videoId).toBe(createHash('sha256').update(MP4).digest('hex'))
    expect(service.getAttachmentBlob(videoId)?.mimeType).toBe('video/mp4')
    expect(service.findConversationImage(chat.id, imageIdFor(frameId))?.blobId).toBe(frameId)
    expect(service.findConversationImage(chat.id, imageIdFor(videoId))).toBeNull()
    expect(service.listStoredImages().find((item) => item.blobId === videoId)).toMatchObject({ name: 'video', mimeType: 'video/mp4' })
  })

  it('carries the clip and its stills through export and import', async () => {
    const { service, chat, videoId, frameId } = chatWithClip()
    const xml = new ChatTransferService(service).exportConversation(chat.id, 'xml')
    expect(xml).toContain(`<toolImage blobId="${videoId}" mimeType="video/mp4">`)
    expect(xml).toContain(`<toolImage blobId="${frameId}" mimeType="image/jpeg">`)

    const target = new ConversationService(':memory:')
    opened.push(target)
    const { conversation } = await new ChatTransferService(target).importFromXml(xml)
    const reply = target.listMessages(conversation.id).find((m) => m.role === 'assistant')!
    expect(toolResultVideo(parseStoredToolCalls(reply.toolCalls)![0])).toEqual({ blobId: videoId, mimeType: 'video/mp4' })
    expect(target.getAttachmentBlob(videoId)?.data.equals(MP4)).toBe(true)
    expect(target.getAttachmentBlob(frameId)?.data.equals(JPEG)).toBe(true)
  })
})

describe('the generate_video tool', () => {
  function toolImages() {
    const saved: Array<{ mimeType: string; size: number }> = []
    const images: ToolImages = {
      shownToModel: true,
      save: (data, mimeType) => {
        saved.push({ mimeType, size: data.length })
        return createHash('sha256').update(data).update(String(saved.length)).digest('hex')
      },
      find: (id) => (id === 'abcdef123456' ? { blobId: 'f'.repeat(64), mimeType: 'image/png', data: JPEG } : null),
      renderSvg: async () => { throw new Error('unused') },
      videoFrames: async () => [{ data: JPEG, mimeType: 'image/jpeg', at: 0 }, { data: JPEG, mimeType: 'image/jpeg', at: 4.9 }]
    }
    return { images, saved }
  }

  it('makes the clip at the nearest offered length, keeps it and its stills', async () => {
    const service = initVideoGenerationService(() => videoSettings({ modelInfo: FLUX, maxDuration: 10 }))
    const generate = vi.spyOn(service, 'generate').mockResolvedValue({ data: MP4, mimeType: 'video/mp4', model: FLUX.id, duration: 10 })
    const { images, saved } = toolImages()
    const result = await dispatchTool(
      { id: 't', name: GENERATE_VIDEO_TOOL, arguments: { prompt: 'kite', title: 'Kite', duration: 14, first_frame: 'abcdef123456' } },
      { win: null, workspace: {} as never, images }
    ) as Record<string, unknown>

    expect(generate.mock.calls[0][0]).toMatchObject({ prompt: 'kite', duration: 10, firstFrame: { mimeType: 'image/png' } })
    expect(saved.map((item) => item.mimeType)).toEqual(['video/mp4', 'image/jpeg', 'image/jpeg'])
    expect(result).toMatchObject({ success: true, title: 'Kite', duration_seconds: 10, note: '14s is not offered here; made 10s.' })
    expect((result.frames as unknown[]).length).toBe(2)
    expect(toolResultVideo({ id: 't', name: GENERATE_VIDEO_TOOL, arguments: {}, result })).not.toBeNull()
  })

  it('refuses a frame the model cannot take, or a shape it does not make', async () => {
    initVideoGenerationService(() => videoSettings({ modelInfo: FLUX }))
    const { images } = toolImages()
    const context = { win: null, workspace: {} as never, images }
    await expect(dispatchTool({ id: 't', name: GENERATE_VIDEO_TOOL, arguments: { prompt: 'x', last_frame: 'abcdef123456' } }, context))
      .rejects.toThrow("can't end on a picture")
    await expect(dispatchTool({ id: 't', name: GENERATE_VIDEO_TOOL, arguments: { prompt: 'x', aspect_ratio: '5:4' } }, context))
      .rejects.toThrow('aspect_ratio must be one of')
  })
})
