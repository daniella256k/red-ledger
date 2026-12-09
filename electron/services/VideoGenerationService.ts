import axios from 'axios'
import type { Settings, VideoGenerationSettings, VideoModelInfo } from '../../src/types'
import { chosenVideoModelInfo, sniffVideoMimeType, videoGenerationProblem } from '../../src/lib/toolVideos'

/**
 * Makes clips for the generate_video tool through OpenRouter's video API,
 * with the OpenRouter key and base URL from Providers. Video jobs run
 * asynchronously: `POST /videos` starts one, `GET /videos/{id}` reports on
 * it, and once it's done its content URL serves the clip.
 */

/** How long a clip may take, start to finish; long, high resolution clips take several minutes. */
const VIDEO_JOB_TIMEOUT_MS = 20 * 60_000
const REQUEST_TIMEOUT_MS = 60_000
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
/** Waits between status checks: quick at first, then steady. */
const POLL_DELAYS_MS = [3_000, 3_000, 5_000]
const POLL_DELAY_MS = 6_000
/** Status checks that may fail in a row (network blips) before giving up. */
const MAX_POLL_FAILURES = 5
/** Largest clip accepted back. */
export const MAX_VIDEO_BYTES = 250 * 1024 * 1024
/** How long a model listing is reused when checking what the chosen model takes. */
const LISTING_TTL_MS = 60 * 60_000

export interface FrameImage {
  data: Buffer
  mimeType: string
}

export interface VideoGenerationRequest {
  prompt: string
  duration?: number
  aspectRatio?: string
  firstFrame?: FrameImage
  lastFrame?: FrameImage
  signal?: AbortSignal
}

export interface GeneratedVideoData {
  data: Buffer
  mimeType: 'video/mp4' | 'video/webm' | 'video/quicktime'
  model: string
  /** What was asked for, as sent. */
  duration?: number
  aspectRatio?: string
  resolution?: string
  /** What OpenRouter billed, in US dollars, when it says. */
  cost?: number
}

/** Fails with a message the chat model can act on; `retryable` and `status` reach its tool result. */
export class VideoGenerationError extends Error {
  code = 'VIDEO_GENERATION_FAILED'
  status?: number
  retryable?: boolean

  constructor(message: string, options: { status?: number; retryable?: boolean } = {}) {
    super(message)
    this.name = 'VideoGenerationError'
    if (options.status !== undefined) this.status = options.status
    if (options.retryable !== undefined) this.retryable = options.retryable
  }
}

function enumValues(parameter: unknown): unknown[] | undefined {
  const values = (parameter as { type?: unknown; values?: unknown } | undefined)?.values
  return Array.isArray(values) ? values : undefined
}

function strings(values: unknown[] | undefined, fallback: unknown): string[] | undefined {
  const source = values ?? (Array.isArray(fallback) ? fallback : undefined)
  const list = source?.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
  return list && list.length > 0 ? [...new Set(list)] : undefined
}

/**
 * Video models from OpenRouter's /videos/models (or /models filtered to video
 * output): those that make a clip from a prompt alone, with what each takes.
 * Models that need a video, audio or picture to start from (editors,
 * upscalers, talking avatars) are left out. Sorted by id, each once.
 */
export function readVideoModels(body: unknown): VideoModelInfo[] {
  const entries = (body as { data?: unknown })?.data
  if (!Array.isArray(entries)) return []
  const models = new Map<string, VideoModelInfo>()
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (!id || models.has(id)) continue

    const required = record.required_input_modalities
    if (Array.isArray(required) && required.some((modality) => modality !== 'text')) continue
    const outputs = Array.isArray(record.output_modalities) ? record.output_modalities : []
    const video = outputs.find((output) => (output as { type?: unknown })?.type === 'video') as
      { supported_parameters?: Record<string, unknown> } | undefined
    const legacyOutputs = (record.architecture as { output_modalities?: unknown } | undefined)?.output_modalities
    if (!video && !(Array.isArray(legacyOutputs) && legacyOutputs.includes('video'))) continue
    const parameters = video?.supported_parameters ?? {}
    const tasks = enumValues(parameters.task) ?? (Array.isArray(record.supported_tasks) ? record.supported_tasks : undefined)
    if (tasks && !tasks.includes('generate')) continue

    const durations = (enumValues(parameters.duration) ?? (Array.isArray(record.supported_durations) ? record.supported_durations : []))
      .filter((item): item is number => Number.isInteger(item) && (item as number) > 0)
    const frames = (Array.isArray(record.supported_frame_images) ? record.supported_frame_images : [])
      .filter((item): item is 'first_frame' | 'last_frame' => item === 'first_frame' || item === 'last_frame')
    const aspectRatios = strings(enumValues(parameters.aspect_ratio), record.supported_aspect_ratios)
    const resolutions = strings(enumValues(parameters.resolution), record.supported_resolutions)
    const qualities = strings(enumValues(parameters.quality), record.supported_qualities)
    const audio = record.generate_audio === true || 'generate_audio' in parameters

    models.set(id, {
      id,
      ...(typeof record.name === 'string' && record.name.trim() ? { name: record.name.trim() } : {}),
      ...(durations.length > 0 ? { durations: [...new Set(durations)].sort((a, b) => a - b) } : {}),
      ...(aspectRatios ? { aspectRatios } : {}),
      ...(resolutions ? { resolutions } : {}),
      ...(qualities ? { qualities } : {}),
      ...(frames.length > 0 ? { frameImages: [...new Set(frames)] } : {}),
      audio
    })
  }
  return [...models.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** The API's own error message, when the response body has one. */
function apiErrorText(err: unknown): string {
  if (!axios.isAxiosError(err)) return err instanceof Error ? err.message : String(err)
  let data = err.response?.data as unknown
  if (data instanceof ArrayBuffer || Buffer.isBuffer(data)) {
    try { data = JSON.parse(Buffer.from(data as ArrayBuffer).toString('utf8')) } catch { data = undefined }
  }
  const body = data as { error?: { message?: unknown } | string; message?: unknown } | undefined
  const apiMessage = typeof body?.error === 'string'
    ? body.error
    : typeof body?.error?.message === 'string'
      ? body.error.message
      : typeof body?.message === 'string' ? body.message : null
  return apiMessage ?? err.message
}

function toGenerationError(err: unknown): VideoGenerationError {
  if (err instanceof VideoGenerationError) return err
  const status = axios.isAxiosError(err) ? err.response?.status : undefined
  const timedOut = axios.isAxiosError(err) && err.code === 'ECONNABORTED'
  const message = timedOut
    ? 'OpenRouter took too long to answer the video request.'
    : `OpenRouter video request failed${status ? ` (${status})` : ''}: ${apiErrorText(err)}`
  return new VideoGenerationError(message, {
    ...(status !== undefined ? { status } : {}),
    retryable: timedOut || status === 429 || (status !== undefined && status >= 500)
  })
}

/** The error text a failed job reports. */
function jobErrorText(job: Record<string, unknown>): string {
  const error = job.error
  if (typeof error === 'string' && error.trim()) return error.trim()
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return 'no reason given'
}

/** A URL from a response, used only if it's on the API's own origin (it gets the API key). */
function sameOriginUrl(value: unknown, baseUrl: string): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.origin === new URL(baseUrl).origin ? url.toString() : null
  } catch {
    return null
  }
}

function abortError(): VideoGenerationError {
  return new VideoGenerationError('Stopped before the clip was finished. The video job may still finish and be billed by OpenRouter.')
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(timer); reject(abortError()) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function dataUrl(image: FrameImage): string {
  return `data:${image.mimeType};base64,${image.data.toString('base64')}`
}

export class VideoGenerationService {
  private listing: { key: string; at: number; models: VideoModelInfo[] } | null = null

  constructor(
    private getSettings: () => Settings,
    private wait: (ms: number, signal?: AbortSignal) => Promise<void> = sleep
  ) {}

  private connection(settings: Settings = this.getSettings()) {
    const config = settings.providers.openrouter
    const baseUrl = config.baseUrl.replace(/\/+$/, '')
    const apiKey = config.apiKey.trim()
    return { baseUrl, headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} as Record<string, string> }
  }

  /** The video models OpenRouter lists that can make a clip from a prompt. */
  async listModels(): Promise<VideoModelInfo[]> {
    const { baseUrl, headers } = this.connection()
    const get = (path: string) => axios.get(`${baseUrl}${path}`, { headers, timeout: 15_000 })
    try {
      let models: VideoModelInfo[] = []
      try {
        models = readVideoModels((await get('/videos/models')).data)
      } catch {
        // Gateways without the video listing: fall back to the model listing.
      }
      if (models.length === 0) models = readVideoModels((await get('/models?output_modalities=video')).data)
      this.listing = { key: baseUrl, at: Date.now(), models }
      return models
    } catch (err) {
      throw new Error(`Could not list OpenRouter video models: ${apiErrorText(err)}`, { cause: err })
    }
  }

  /** The video settings the tool runs with now. */
  settings(): VideoGenerationSettings {
    return this.getSettings().videoGeneration
  }

  /** Why the tool can't run with the current settings; null when it can. */
  unavailableReason(settings: Settings = this.getSettings()): string | null {
    return videoGenerationProblem(settings)
  }

  /** What the chosen model takes: as picked in Settings, else from a (recent) listing; null when unknown. */
  private async modelInfo(settings: Settings): Promise<VideoModelInfo | null> {
    const config = settings.videoGeneration
    const chosen = chosenVideoModelInfo(config)
    if (chosen) return chosen
    const { baseUrl } = this.connection(settings)
    const fresh = this.listing && this.listing.key === baseUrl && Date.now() - this.listing.at < LISTING_TTL_MS
    try {
      const models = fresh ? this.listing!.models : await this.listModels()
      return models.find((model) => model.id === config.model) ?? null
    } catch {
      return null
    }
  }

  async generate(request: VideoGenerationRequest): Promise<GeneratedVideoData> {
    const settings = this.getSettings()
    const problem = this.unavailableReason(settings)
    if (problem) throw new VideoGenerationError(problem)

    const config = settings.videoGeneration
    const model = config.model
    const info = await this.modelInfo(settings)
    const { baseUrl, headers } = this.connection(settings)
    const signal = request.signal

    // Resolution and quality are the user's choice; sent only when the model has them.
    const resolution = config.resolution && (!info?.resolutions || info.resolutions.includes(config.resolution))
      ? config.resolution
      : undefined
    const quality = config.quality && info?.qualities?.includes(config.quality) ? config.quality : undefined
    const frames = [
      ...(request.firstFrame ? [{ type: 'image_url', image_url: { url: dataUrl(request.firstFrame) }, frame_type: 'first_frame' }] : []),
      ...(request.lastFrame ? [{ type: 'image_url', image_url: { url: dataUrl(request.lastFrame) }, frame_type: 'last_frame' }] : [])
    ]
    const body: Record<string, unknown> = {
      model,
      prompt: request.prompt,
      ...(request.duration !== undefined ? { duration: request.duration } : {}),
      ...(request.aspectRatio ? { aspect_ratio: request.aspectRatio } : {}),
      ...(resolution ? { resolution } : {}),
      ...(quality ? { quality } : {}),
      ...(info?.audio ? { generate_audio: config.audio } : {}),
      ...(frames.length > 0 ? { frame_images: frames } : {})
    }

    let job: Record<string, unknown>
    try {
      const response = await axios.post(`${baseUrl}/videos`, body, {
        headers: { ...headers, 'Content-Type': 'application/json' },
        timeout: REQUEST_TIMEOUT_MS,
        maxBodyLength: Infinity,
        ...(signal ? { signal } : {})
      })
      job = (response.data ?? {}) as Record<string, unknown>
    } catch (err) {
      if (signal?.aborted) throw abortError()
      throw toGenerationError(err)
    }
    const id = typeof job.id === 'string' ? job.id : ''
    if (!id) throw new VideoGenerationError('OpenRouter did not start a video job (no job id in its answer).')
    const pollUrl = sameOriginUrl(job.polling_url, baseUrl) ?? `${baseUrl}/videos/${encodeURIComponent(id)}`

    const deadline = Date.now() + VIDEO_JOB_TIMEOUT_MS
    let failures = 0
    for (let check = 0; ; check++) {
      const status = typeof job.status === 'string' ? job.status : ''
      if (status === 'completed') break
      if (status === 'failed' || status === 'cancelled' || status === 'expired') {
        throw new VideoGenerationError(`The video job ${status}: ${jobErrorText(job)}`, { retryable: status !== 'failed' })
      }
      if (Date.now() > deadline) {
        throw new VideoGenerationError('The video job was still not finished after 20 minutes. It may still finish and be billed by OpenRouter.')
      }
      await this.wait(POLL_DELAYS_MS[check] ?? POLL_DELAY_MS, signal)
      try {
        const response = await axios.get(pollUrl, { headers, timeout: REQUEST_TIMEOUT_MS, ...(signal ? { signal } : {}) })
        job = (response.data ?? {}) as Record<string, unknown>
        failures = 0
      } catch (err) {
        if (signal?.aborted) throw abortError()
        const httpStatus = axios.isAxiosError(err) ? err.response?.status : undefined
        if (httpStatus !== undefined && httpStatus < 500 && httpStatus !== 429) throw toGenerationError(err)
        if (++failures >= MAX_POLL_FAILURES) throw toGenerationError(err)
      }
    }

    const urls = Array.isArray(job.unsigned_urls) ? job.unsigned_urls : []
    const contentUrl = sameOriginUrl(urls[0], baseUrl) ?? `${baseUrl}/videos/${encodeURIComponent(id)}/content?index=0`
    let data: Buffer
    try {
      const response = await axios.get(contentUrl, {
        headers,
        responseType: 'arraybuffer',
        timeout: DOWNLOAD_TIMEOUT_MS,
        maxContentLength: MAX_VIDEO_BYTES,
        ...(signal ? { signal } : {})
      })
      data = Buffer.from(response.data as ArrayBuffer)
    } catch (err) {
      if (signal?.aborted) throw abortError()
      throw toGenerationError(err)
    }

    const mimeType = sniffVideoMimeType(data)
    if (!mimeType) throw new VideoGenerationError('OpenRouter returned data that is not an MP4, WebM or QuickTime video.')
    const cost = (job.usage as { cost?: unknown } | undefined)?.cost
    return {
      data,
      mimeType,
      model,
      ...(request.duration !== undefined ? { duration: request.duration } : {}),
      ...(request.aspectRatio ? { aspectRatio: request.aspectRatio } : {}),
      ...(resolution ? { resolution } : {}),
      ...(typeof cost === 'number' && Number.isFinite(cost) ? { cost } : {})
    }
  }
}

let service: VideoGenerationService | null = null

export function initVideoGenerationService(getSettings: () => Settings): VideoGenerationService {
  service = new VideoGenerationService(getSettings)
  return service
}

export function getVideoGenerationService(): VideoGenerationService {
  if (!service) throw new Error('VideoGenerationService not initialized')
  return service
}
