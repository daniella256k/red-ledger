import axios from 'axios'
import type { ImageGenerationProvider, ImageModelInfo, Settings } from '../../src/types'
import { IMAGE_GENERATION_PROVIDER_LABELS, imageGenerationProblem, sniffImageMimeType, type AspectRatio } from '../../src/lib/toolImages'

/**
 * Makes pictures for the generate_image tool, through the image model chosen
 * in Settings, with that provider's API key and base URL from Providers.
 *
 * OpenRouter: its Images API (`POST /images`), and for models it serves only
 * as chat models with image output (Gemini's Nano Banana), chat completions
 * with `modalities`. OpenAI: the Images API (`/images/generations`, and
 * `/images/edits` when source images are given).
 */

/** Image models can take a minute or two, more for large or high quality pictures. */
const IMAGE_REQUEST_TIMEOUT_MS = 240_000
/** Largest picture accepted back. */
const MAX_IMAGE_BYTES = 25 * 1024 * 1024
/** HTTP statuses after which the Images API won't work for this request, but chat completions might. */
const IMAGES_API_FALLBACK_STATUSES = new Set([400, 404, 405, 415, 422])

export interface SourceImage {
  data: Buffer
  mimeType: string
}

export interface ImageGenerationRequest {
  prompt: string
  aspectRatio?: AspectRatio
  /** Pictures to edit, or to use as references. */
  sourceImages?: SourceImage[]
  signal?: AbortSignal
}

export interface GeneratedImageData {
  data: Buffer
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  provider: ImageGenerationProvider
  model: string
  /** Text the model wrote with the picture, when it wrote any. */
  text?: string
  /** What OpenRouter billed, in US dollars, when its response says (usage.cost). */
  cost?: number
}

/** A response's reported cost in US dollars (OpenRouter's `usage.cost`), when it has one. */
export function costFromResponse(body: unknown): number | undefined {
  const cost = (body as { usage?: { cost?: unknown } } | null)?.usage?.cost
  return typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined
}

/** Fails with a message the chat model can act on; `retryable` and `status` reach its tool result. */
export class ImageGenerationError extends Error {
  code = 'IMAGE_GENERATION_FAILED'
  status?: number
  retryable?: boolean

  constructor(message: string, options: { status?: number; retryable?: boolean } = {}) {
    super(message)
    this.name = 'ImageGenerationError'
    if (options.status !== undefined) this.status = options.status
    if (options.retryable !== undefined) this.retryable = options.retryable
  }
}

function dataUrl(image: SourceImage): string {
  return `data:${image.mimeType};base64,${image.data.toString('base64')}`
}

/** OpenAI's sizes that every GPT Image model takes, nearest to the asked shape. */
export function openAiImageSize(aspectRatio: AspectRatio | undefined): string {
  switch (aspectRatio) {
    case '1:1': return '1024x1024'
    case '16:9':
    case '4:3':
    case '3:2': return '1536x1024'
    case '9:16':
    case '3:4':
    case '2:3': return '1024x1536'
    default: return 'auto'
  }
}

/** The picture in a data: URL or bare base64; null when it isn't one. */
export function decodeImagePayload(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length === 0) return null
  const match = /^data:[^;,]+;base64,(.*)$/s.exec(value)
  const base64 = match ? match[1] : value
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64.slice(0, 200))) return null
  const data = Buffer.from(base64, 'base64')
  return data.length > 0 ? data : null
}

/** The first picture in an Images API response (`data[].b64_json`). */
export function imageFromImagesResponse(body: unknown): Buffer | null {
  const items = (body as { data?: unknown })?.data
  if (!Array.isArray(items)) return null
  for (const item of items) {
    const image = decodeImagePayload((item as { b64_json?: unknown })?.b64_json)
    if (image) return image
  }
  return null
}

/**
 * The first picture in a chat completion with image output: OpenRouter puts
 * them in `message.images[]`; some servers put image parts in `content`.
 */
export function imageFromChatResponse(body: unknown): { image: Buffer | null; text: string } {
  const message = (body as { choices?: Array<{ message?: Record<string, unknown> }> })?.choices?.[0]?.message
  if (!message) return { image: null, text: '' }
  const parts: unknown[] = [
    ...(Array.isArray(message.images) ? message.images : []),
    ...(Array.isArray(message.content) ? message.content : [])
  ]
  let image: Buffer | null = null
  for (const part of parts) {
    const url = (part as { image_url?: { url?: unknown } })?.image_url?.url
    image = decodeImagePayload(url)
    if (image) break
  }
  const text = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map((part) => (typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : '')).join('')
      : ''
  return { image, text: text.trim() }
}

/** The API's own error message, when the response body has one. */
function apiErrorText(err: unknown): string {
  if (!axios.isAxiosError(err)) return err instanceof Error ? err.message : String(err)
  const data = err.response?.data as { error?: { message?: unknown } | string; message?: unknown } | undefined
  const apiMessage = typeof data?.error === 'string'
    ? data.error
    : typeof data?.error?.message === 'string'
      ? data.error.message
      : typeof data?.message === 'string' ? data.message : null
  return apiMessage ?? err.message
}

function errorStatus(err: unknown): number | undefined {
  return axios.isAxiosError(err) ? err.response?.status : undefined
}

function toGenerationError(err: unknown, provider: ImageGenerationProvider): ImageGenerationError {
  if (err instanceof ImageGenerationError) return err
  const status = errorStatus(err)
  const label = IMAGE_GENERATION_PROVIDER_LABELS[provider]
  const timedOut = axios.isAxiosError(err) && err.code === 'ECONNABORTED'
  const message = timedOut
    ? `${label} took too long to make the image.`
    : `${label} image request failed${status ? ` (${status})` : ''}: ${apiErrorText(err)}`
  return new ImageGenerationError(message, {
    ...(status !== undefined ? { status } : {}),
    retryable: timedOut || status === 429 || (status !== undefined && status >= 500)
  })
}

/** OpenAI's image models among its /models listing. */
const OPENAI_IMAGE_MODEL = /(^|[-/])(gpt-image|chatgpt-image|dall-e)/i
/** OpenRouter's routers, which list image output but aren't image models. */
const OPENROUTER_ROUTER = /^openrouter\//

/**
 * Image models from a listing: OpenRouter's /images/models (every entry), or
 * a general /models listing (entries whose output includes images). Sorted
 * by id, each once.
 */
export function readImageModels(body: unknown, requireImageOutput: boolean): ImageModelInfo[] {
  const entries = (body as { data?: unknown })?.data
  if (!Array.isArray(entries)) return []
  const models = new Map<string, ImageModelInfo>()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (!id || OPENROUTER_ROUTER.test(id) || models.has(id)) continue
    const outputs = (record.architecture as { output_modalities?: unknown } | undefined)?.output_modalities
    if (requireImageOutput && !(Array.isArray(outputs) && outputs.includes('image'))) continue
    const references = (record.supported_parameters as Record<string, unknown> | undefined)?.input_references
    const maxReferences = references && typeof references === 'object'
      ? (references as { max?: unknown }).max
      : undefined
    models.set(id, {
      id,
      ...(typeof record.name === 'string' && record.name.trim() ? { name: record.name.trim() } : {}),
      ...(typeof maxReferences === 'number' ? { editsImages: maxReferences > 0 } : {})
    })
  }
  return [...models.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export class ImageGenerationService {
  constructor(private getSettings: () => Settings) {}

  /**
   * The image models a provider offers. OpenRouter: its Images API listing,
   * or the model listing filtered to image output if that fails. OpenAI: its
   * model listing, kept to GPT Image and DALL-E models.
   */
  async listModels(provider: ImageGenerationProvider): Promise<ImageModelInfo[]> {
    const config = this.getSettings().providers[provider]
    const baseUrl = config.baseUrl.replace(/\/+$/, '')
    const apiKey = config.apiKey.trim()
    const get = (path: string) => axios.get(`${baseUrl}${path}`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      timeout: 15_000
    })
    try {
      if (provider === 'openai') {
        return readImageModels((await get('/models')).data, false).filter((model) => OPENAI_IMAGE_MODEL.test(model.id))
      }
      try {
        const listed = readImageModels((await get('/images/models')).data, false)
        if (listed.length > 0) return listed
      } catch {
        // Older gateways have no Images API: fall back to the model listing.
      }
      return readImageModels((await get('/models?output_modalities=image')).data, true)
    } catch (err) {
      throw new Error(`Could not list ${IMAGE_GENERATION_PROVIDER_LABELS[provider]} image models: ${apiErrorText(err)}`, { cause: err })
    }
  }

  /** Why the tool can't run with the current settings; null when it can. */
  unavailableReason(settings: Settings = this.getSettings()): string | null {
    return imageGenerationProblem(settings)
  }

  async generate(request: ImageGenerationRequest): Promise<GeneratedImageData> {
    const settings = this.getSettings()
    const problem = this.unavailableReason(settings)
    if (problem) throw new ImageGenerationError(problem)

    const { provider, model } = settings.imageGeneration
    const config = settings.providers[provider]
    const baseUrl = config.baseUrl.replace(/\/+$/, '')
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey.trim()}` }
    const post = (path: string, body: Record<string, unknown>) => axios.post(`${baseUrl}${path}`, body, {
      headers,
      timeout: IMAGE_REQUEST_TIMEOUT_MS,
      maxContentLength: MAX_IMAGE_BYTES * 2,
      maxBodyLength: Infinity,
      ...(request.signal ? { signal: request.signal } : {})
    })

    let image: Buffer | null
    let text = ''
    let cost: number | undefined
    try {
      if (provider === 'openai') {
        image = await this.openAi(post, model, request)
      } else {
        ({ image, text, cost } = await this.openRouter(post, model, request))
      }
    } catch (err) {
      throw toGenerationError(err, provider)
    }

    if (!image) {
      throw new ImageGenerationError(
        `The image model returned no image${text ? `. It said: ${text.slice(0, 500)}` : '.'} Try rewording the prompt, or check that ${model} makes images.`
      )
    }
    if (image.length > MAX_IMAGE_BYTES) throw new ImageGenerationError('The image model returned an image too large to keep.')
    const mimeType = sniffImageMimeType(image)
    if (!mimeType) throw new ImageGenerationError('The image model returned data that is not a PNG, JPEG, WebP or GIF image.')
    return { data: image, mimeType, provider, model, ...(text ? { text } : {}), ...(cost !== undefined ? { cost } : {}) }
  }

  private async openAi(
    post: (path: string, body: Record<string, unknown>) => Promise<{ data: unknown }>,
    model: string,
    request: ImageGenerationRequest
  ): Promise<Buffer | null> {
    const size = openAiImageSize(request.aspectRatio)
    const sources = request.sourceImages ?? []
    const response = sources.length > 0
      ? await post('/images/edits', {
        model,
        prompt: request.prompt,
        images: sources.map((source) => ({ image_url: dataUrl(source) })),
        n: 1,
        size
      })
      : await post('/images/generations', { model, prompt: request.prompt, n: 1, size })
    return imageFromImagesResponse(response.data)
  }

  private async openRouter(
    post: (path: string, body: Record<string, unknown>) => Promise<{ data: unknown }>,
    model: string,
    request: ImageGenerationRequest
  ): Promise<{ image: Buffer | null; text: string; cost?: number }> {
    const sources = request.sourceImages ?? []
    try {
      const response = await post('/images', {
        model,
        prompt: request.prompt,
        n: 1,
        response_format: 'b64_json',
        ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
        ...(sources.length > 0
          ? { input_references: sources.map((source) => ({ type: 'image_url', image_url: { url: dataUrl(source) } })) }
          : {})
      })
      const image = imageFromImagesResponse(response.data)
      const cost = costFromResponse(response.data)
      if (image) return { image, text: '', ...(cost !== undefined ? { cost } : {}) }
    } catch (err) {
      // Models served only as chat models with image output aren't on the
      // Images API; anything else (bad key, no credit, rate limit) is final.
      const status = errorStatus(err)
      if (request.signal?.aborted || status === undefined || !IMAGES_API_FALLBACK_STATUSES.has(status)) throw err
    }

    const response = await post('/chat/completions', {
      model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: request.prompt },
          ...sources.map((source) => ({ type: 'image_url', image_url: { url: dataUrl(source) } }))
        ]
      }],
      modalities: ['image', 'text'],
      stream: false,
      ...(request.aspectRatio ? { image_config: { aspect_ratio: request.aspectRatio } } : {})
    })
    const cost = costFromResponse(response.data)
    return { ...imageFromChatResponse(response.data), ...(cost !== undefined ? { cost } : {}) }
  }
}

let service: ImageGenerationService | null = null

export function initImageGenerationService(getSettings: () => Settings): ImageGenerationService {
  service = new ImageGenerationService(getSettings)
  return service
}

export function getImageGenerationService(): ImageGenerationService {
  if (!service) throw new Error('ImageGenerationService not initialized')
  return service
}
