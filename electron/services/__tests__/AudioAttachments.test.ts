import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import axios from 'axios'
import { parseAttachmentPaths } from '../AttachmentService'
import { ConversationService } from '../ConversationService'
import { ChatTransferService } from '../ChatTransferService'
import { LlmService, estimateUsage } from '../LlmService'
import { TurnService, type TurnServiceDeps } from '../TurnService'
import { sanitizeSettings } from '../SettingsService'
import { BaseLLMProvider, type LLMContentPart, type ModelCapabilities, type ProviderSendOptions } from '../../lib/providers/base'
import { OpenAIProvider } from '../../lib/providers/openai'
import { toOllamaMessages } from '../../lib/providers/ollama'
import { registerProvider } from '../../lib/providers/registry'
import { MAX_AUDIO_BYTES } from '../../../src/lib/attachments'
import type { AudioAttachment, ProviderName, StreamChunk } from '../../../src/types'

const MP3 = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 1, 2])
const talk: AudioAttachment = { kind: 'audio', name: 'talk.mp3', mimeType: 'audio/mpeg', dataUrl: `data:audio/mpeg;base64,${MP3.toString('base64')}` }

const services: ConversationService[] = []
const dirs: string[] = []

function open(): ConversationService {
  const service = new ConversationService(':memory:')
  services.push(service)
  return service
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const service of services.splice(0)) service.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('attaching audio files', () => {
  it('takes recordings by extension, and refuses empty and oversized ones by name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-audio-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'talk.MP3'), MP3)
    writeFileSync(join(dir, 'memo.m4a'), MP3)
    writeFileSync(join(dir, 'empty.wav'), '')
    writeFileSync(join(dir, 'long.wav'), Buffer.alloc(MAX_AUDIO_BYTES + 1))

    const result = await parseAttachmentPaths(['talk.MP3', 'memo.m4a', 'empty.wav', 'long.wav'].map((name) => join(dir, name)))

    expect(result.attachments).toEqual([
      { ...talk, name: 'talk.MP3' },
      { kind: 'audio', name: 'memo.m4a', mimeType: 'audio/mp4', dataUrl: `data:audio/mp4;base64,${MP3.toString('base64')}` }
    ])
    expect(result.failed).toEqual(['empty.wav (empty file)', 'long.wav (too large, the limit is 14 MB)'])
  })
})

describe('stored audio', () => {
  it('is kept once as bytes, listed, and removed like an image', () => {
    const service = open()
    const chat = service.createConversation({ title: 'Talk' })
    const saved = service.createMessage({ conversationId: chat.id, role: 'user', content: 'q', attachments: [talk] }).attachments![0]

    expect(saved).toEqual({ kind: 'audio', name: 'talk.mp3', mimeType: 'audio/mpeg', blobId: expect.any(String), size: MP3.length })
    const blobId = (saved as AudioAttachment).blobId!
    expect(service.getAttachmentBlob(blobId)).toEqual({ mimeType: 'audio/mpeg', data: MP3 })
    expect(service.listStoredImages()).toMatchObject([{ blobId, name: 'talk.mp3', mimeType: 'audio/mpeg', bytes: MP3.length }])

    expect(service.removeStoredImage(blobId).freedBytes).toBe(MP3.length)
    expect(service.listMessages(chat.id)[0].attachments).toEqual([
      { kind: 'audio', name: 'talk.mp3', mimeType: 'audio/mpeg', size: MP3.length, removed: true }
    ])
  })

  it('survives an export and import, and refuses a type that is not audio', async () => {
    const service = open()
    const chat = service.createConversation({ title: 'Talk' })
    service.createMessage({ conversationId: chat.id, role: 'user', content: 'q', attachments: [talk] })
    const transfer = new ChatTransferService(service)

    expect(transfer.exportConversation(chat.id, 'markdown')).toContain('- **Audio:** talk.mp3 (audio/mpeg)')
    const xml = transfer.exportConversation(chat.id, 'xml')
    const copy = await transfer.importFromXml(xml)
    expect(service.exportMessages(copy.conversation.id).messages[0].attachments).toEqual([talk])

    const altered = await transfer.importFromXml(xml.replace('mimeType="audio/mpeg"', 'mimeType="text/html"'))
    expect(service.listMessages(altered.conversation.id)[0].attachments ?? []).toEqual([])
  })
})

describe('sending audio to a model', () => {
  let sent: ProviderSendOptions | null = null
  let capabilities: ModelCapabilities = {}

  class Recorder extends BaseLLMProvider {
    sendStreaming(options: ProviderSendOptions) {
      sent = { ...options, messages: structuredClone(options.messages) }
      queueMicrotask(() => {
        options.onChunk({ type: 'text', content: 'ok' })
        options.onChunk({ type: 'done' })
      })
      return { abort: () => {} }
    }
    override async getModelInfo() { return { contextLength: null, capabilities } }
    async listModels() { return [] }
  }

  async function ask(provider: ProviderName, reported: ModelCapabilities, attachment: AudioAttachment = talk) {
    registerProvider({ name: provider, displayName: 'Recorder', defaultBaseUrl: '', factory: () => new Recorder('', '') })
    capabilities = reported
    const settings = sanitizeSettings(undefined)
    const service = new LlmService({ getSettings: () => settings, getSystemPrompt: () => 'system', timeZone: 'UTC' })
    const chunks: StreamChunk[] = []
    await service.orchestrateStream(
      { conversationId: 'c', provider, model: 'm', messages: [{ role: 'user', content: 'What is said?', timestamp: '2026-01-01T00:00:00.000Z', attachments: [attachment] }] },
      `ch-${Math.random()}`,
      { send: (chunk) => chunks.push(chunk) },
      async (toolCall) => toolCall
    )
    return { chunks, content: sent!.messages.find((m) => m.role === 'user')!.content }
  }

  const heard = [
    { type: 'text', text: expect.stringMatching(/Audio 1: talk\.mp3$/) },
    { type: 'input_audio', input_audio: { data: MP3.toString('base64'), format: 'mp3' } },
    { type: 'text', text: 'What is said?' }
  ]

  it('sends it as input_audio after its name, before the question', async () => {
    expect((await ask('openrouter', { audio: true })).content).toEqual(heard)
  })

  it('follows the rule for images when the server does not say: cloud models get it, local ones do not', async () => {
    expect((await ask('custom', {})).content).toEqual(heard)
    expect((await ask('ollama', {})).content).toContain('Audio 1: talk.mp3 [not sent:')
  })

  it('leaves a note naming the file, with no error, for a model that takes no audio', async () => {
    const { chunks, content } = await ask('openrouter', { audio: false, vision: true })
    expect(content).toContain("Audio 1: talk.mp3 [not sent: this model didn't report audio support]")
    expect(content).toContain('What is said?')
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    expect(chunks).toContainEqual({ type: 'text', content: 'ok' })
  })

  it('says so when the recording was removed to free space', async () => {
    const { dataUrl: _dataUrl, ...rest } = talk
    expect((await ask('openrouter', { audio: true }, { ...rest, removed: true })).content)
      .toContain('Audio 1: talk.mp3 [removed by the user to free space]')
  })

  it('reads audio support from the OpenRouter listing', async () => {
    vi.spyOn(axios, 'get').mockResolvedValue({ data: { data: [
      { id: 'hears', architecture: { input_modalities: ['text', 'audio'] } },
      { id: 'reads', architecture: { input_modalities: ['text', 'image'] } }
    ] } })
    const provider = new OpenAIProvider('', 'http://listing')
    expect((await provider.getModelInfo('hears')).capabilities).toEqual({ audio: true, vision: false })
    expect((await provider.getModelInfo('reads')).capabilities).toEqual({ audio: false, vision: true })
  })

  it('gives Ollama WAV beside the images, and a note for other formats', () => {
    const part = (format: string): LLMContentPart[] => [{ type: 'text', text: `Audio 1: a.${format}` }, { type: 'input_audio', input_audio: { data: 'AAEC', format } }]
    expect(toOllamaMessages([{ role: 'user', content: part('wav') }])).toEqual([{ role: 'user', content: 'Audio 1: a.wav', images: ['AAEC'] }])
    expect(toOllamaMessages([{ role: 'user', content: part('mp3') }])).toEqual([
      { role: 'user', content: 'Audio 1: a.mp3\n\n[not sent: Ollama takes audio as WAV files only, and this is mp3]' }
    ])
  })

  it('counts audio toward the context by length, not as text', () => {
    // A minute of 128 kbps MP3 is about 1,920 Gemini tokens; as text it would be over 300,000.
    const minute = Buffer.alloc(960_000).toString('base64')
    const { promptTokens } = estimateUsage([{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: minute, format: 'mp3' } }] }], [], '')
    expect(promptTokens).toBeGreaterThan(1500)
    expect(promptTokens).toBeLessThan(2500)
  })
})

describe('the audio limit', () => {
  const recording = (name: string, bytes: number): AudioAttachment =>
    ({ kind: 'audio', name, mimeType: 'audio/mpeg', dataUrl: `data:audio/mpeg;base64,${Buffer.alloc(bytes, name).toString('base64')}` })

  function setup() {
    const conversations = open()
    const turns = new TurnService({
      conversations,
      llm: { orchestrateStream: async () => {}, generateTitle: async () => ({ title: null, cutOff: false }), cancelStream: () => {} } as unknown as TurnServiceDeps['llm'],
      getSettings: () => sanitizeSettings(undefined),
      getOpenWorkspace: () => null,
      createToolRunner: () => async (toolCall) => toolCall,
      getProfileName: () => null,
      emit: () => {},
      timing: { updateMs: 1, persistMs: 1, titleDelayMs: 0 }
    })
    return { conversations, turns, chat: conversations.createConversation({}) }
  }

  it('refuses a message over it before anything is saved, so the chat is not stuck', () => {
    const { conversations, turns, chat } = setup()
    const attachments = [recording('a.mp3', MAX_AUDIO_BYTES / 2), recording('b.mp3', MAX_AUDIO_BYTES / 2 + 3)]
    expect(() => turns.start({ conversationId: chat.id, kind: 'send', content: 'q', attachments })).toThrow(/over the 14 MB limit/)
    expect(conversations.listMessages(chat.id)).toEqual([])
    expect(turns.isRunning(chat.id)).toBe(false)
  })

  it('counts what the chat already sends, up to its last summary', async () => {
    const { conversations, turns, chat } = setup()
    const half = MAX_AUDIO_BYTES / 2 + 3
    turns.start({ conversationId: chat.id, kind: 'send', content: 'q', attachments: [recording('a.mp3', half)] })
    await turns.whenIdle(chat.id)
    const second = { conversationId: chat.id, kind: 'send' as const, content: 'q', attachments: [recording('b.mp3', half)] }

    expect(() => turns.start(second)).toThrow(/already has 7\.0 MB of audio/)
    turns.start({ conversationId: chat.id, kind: 'send', content: 'text still works' })
    await turns.whenIdle(chat.id)

    conversations.createMessage({ conversationId: chat.id, role: 'system', content: 'Summary' })
    expect(() => turns.start(second)).not.toThrow()
    await turns.whenIdle(chat.id)
  })
})
