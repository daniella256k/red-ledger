import type { Settings, ToolCall, VideoGenerationSettings, VideoModelInfo } from '../types'
import { BLOB_ID_PATTERN } from './attachments'
import { drawingTitle } from './svgDrawing'
import type { ToolResultImage } from './toolImages'

/**
 * Clips that generate_video makes through OpenRouter's video models: settings,
 * the tool's options for the chosen model, and how the chat reads a result
 * back. Pure, so the main process, the chat and the tests share it.
 */

export const GENERATE_VIDEO_TOOL = 'generate_video'

/** FLUX 3.1 Video: prompt to clip, 5 to 20 seconds, with sound. */
export const DEFAULT_VIDEO_MODEL = 'black-forest-labs/flux-3-1-video'

/** Longest clip the chat model may ask for unless Settings says otherwise; clips are billed by the second. */
export const DEFAULT_MAX_VIDEO_SECONDS = 10
/** Bounds for that setting. */
export const MAX_VIDEO_SECONDS_LIMIT = 60

/** Aspect ratios offered when the model's own list isn't known. */
export const COMMON_VIDEO_ASPECT_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'] as const

/** Frames of a clip shown to a model that can see images. */
export const VIDEO_FRAME_COUNT = 4

/** Why generate_video can't run with these settings; null when it can. */
export function videoGenerationProblem(settings: Pick<Settings, 'videoGeneration' | 'providers'>): string | null {
  const config = settings.videoGeneration
  if (!config?.enabled) return 'Video generation is turned off in Settings.'
  if (!config.model?.trim()) return 'No video model is set in Settings.'
  if (!settings.providers?.openrouter?.apiKey?.trim()) return 'Video generation needs an OpenRouter API key in Settings.'
  return null
}

/** The listing entry for the chosen model, when it was picked from the list. */
export function chosenVideoModelInfo(config: VideoGenerationSettings): VideoModelInfo | null {
  return config.modelInfo && config.modelInfo.id === config.model ? config.modelInfo : null
}

/** Clip lengths the chat model may ask for: the model's own, up to the set longest (the shortest always stays). */
export function allowedVideoDurations(info: VideoModelInfo | null, maxDuration: number): number[] | null {
  const listed = info?.durations?.filter((seconds) => Number.isInteger(seconds) && seconds > 0)
  if (!listed || listed.length === 0) return null
  const sorted = [...new Set(listed)].sort((a, b) => a - b)
  const within = sorted.filter((seconds) => seconds <= maxDuration)
  return within.length > 0 ? within : [sorted[0]]
}

/** The allowed clip length nearest to the one asked for. */
export function nearestVideoDuration(seconds: number, allowed: number[]): number {
  return allowed.reduce((best, value) => (Math.abs(value - seconds) < Math.abs(best - seconds) ? value : best), allowed[0])
}

/**
 * generate_video's parameters for the chosen model: the clip lengths and
 * shapes it takes, and the frame options it has. A typed model id that
 * wasn't listed gets the common options and its errors say what it takes.
 */
export function videoToolParameters(config: VideoGenerationSettings): { type: 'object'; properties: Record<string, unknown>; required: string[] } {
  const info = chosenVideoModelInfo(config)
  const durations = allowedVideoDurations(info, config.maxDuration)
  const aspectRatios = info?.aspectRatios?.length ? info.aspectRatios : [...COMMON_VIDEO_ASPECT_RATIOS]
  const frames = info ? (info.frameImages ?? []) : ['first_frame', 'last_frame']

  const properties: Record<string, unknown> = {
    prompt: {
      type: 'string',
      description: 'What happens in the clip, in detail: subject, action, camera movement, setting, style, lighting, and any sound or speech'
    },
    title: {
      type: 'string',
      description: 'Short title for the clip (shown as its caption and used as the file name when saved)'
    },
    duration: durations
      ? { type: 'integer', enum: durations, description: 'Length in seconds; leave out for the shortest' }
      : { type: 'integer', minimum: 1, maximum: config.maxDuration, description: 'Length in seconds; leave out for the model default' },
    aspect_ratio: {
      type: 'string',
      enum: aspectRatios,
      description: 'Shape of the clip; leave out for the model default (usually 16:9)'
    }
  }
  if (frames.includes('first_frame')) {
    properties.first_frame = {
      type: 'string',
      description: 'image_id of a picture to start the clip from (one you generated, the user attached, or a frame of an earlier clip)'
    }
  }
  if (frames.includes('last_frame')) {
    properties.last_frame = {
      type: 'string',
      description: 'image_id of a picture the clip should end on'
    }
  }
  return { type: 'object', properties, required: ['prompt'] }
}

/** The video a tool result carries: the stored bytes' id and type. */
export interface ToolResultVideo {
  blobId: string
  mimeType: string
}

/** A frame of a generated clip kept as an image, so a model can look at it or start a new clip from it. */
export interface VideoFrame extends ToolResultImage {
  /** Where in the clip, in seconds. */
  at: number
}

export interface GeneratedVideo {
  title: string
  prompt: string
  video: ToolResultVideo
}

/** A generated clip's title, cut to one short line. */
export function videoTitle(raw: unknown): string {
  return drawingTitle(raw, 'Video')
}

/** The video a finished generate_video call made; null while it runs, or when it failed. */
export function toolResultVideo(toolCall: ToolCall): ToolResultVideo | null {
  if (toolCall.name !== GENERATE_VIDEO_TOOL) return null
  const result = toolCall.result
  if (!result || typeof result !== 'object' || 'error' in result) return null
  const video = (result as { video?: unknown }).video
  if (!video || typeof video !== 'object') return null
  const { blobId, mimeType } = video as Record<string, unknown>
  if (typeof blobId !== 'string' || !BLOB_ID_PATTERN.test(blobId)) return null
  if (typeof mimeType !== 'string' || !mimeType.startsWith('video/')) return null
  return { blobId, mimeType }
}

/** The frames a generate_video result kept, in order; empty when none. */
export function videoFramesOf(toolCall: ToolCall): VideoFrame[] {
  if (toolCall.name !== GENERATE_VIDEO_TOOL) return []
  const frames = (toolCall.result as { frames?: unknown } | null | undefined)?.frames
  if (!Array.isArray(frames)) return []
  return frames.flatMap((frame): VideoFrame[] => {
    if (!frame || typeof frame !== 'object') return []
    const { blobId, mimeType, at } = frame as Record<string, unknown>
    if (typeof blobId !== 'string' || !BLOB_ID_PATTERN.test(blobId)) return []
    if (typeof mimeType !== 'string' || !mimeType.startsWith('image/')) return []
    return [{ blobId, mimeType, at: typeof at === 'number' && Number.isFinite(at) ? at : 0 }]
  })
}

export function generatedVideoOf(toolCall: ToolCall): GeneratedVideo | null {
  const video = toolResultVideo(toolCall)
  if (!video) return null
  const prompt = typeof toolCall.arguments?.prompt === 'string' ? toolCall.arguments.prompt : ''
  return { title: videoTitle(toolCall.arguments?.title), prompt, video }
}

/** The kind of video the bytes are, from their first bytes; null for anything else. */
export function sniffVideoMimeType(data: Uint8Array): 'video/mp4' | 'video/webm' | 'video/quicktime' | null {
  if (data.length >= 12 && data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70) {
    // ISO media "ftyp" box; QuickTime brands are "qt  ".
    return data[8] === 0x71 && data[9] === 0x74 ? 'video/quicktime' : 'video/mp4'
  }
  if (data.length >= 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return 'video/webm'
  return null
}

export function isVideoMimeType(value: unknown): value is 'video/mp4' | 'video/webm' | 'video/quicktime' {
  return value === 'video/mp4' || value === 'video/webm' || value === 'video/quicktime'
}

/** File extension for a stored video's type. */
export function videoExtension(mimeType: string): string {
  switch (mimeType) {
    case 'video/webm': return 'webm'
    case 'video/quicktime': return 'mov'
    default: return 'mp4'
  }
}

/** A listed video model as the picker shows it: its own name without the "Vendor: " prefix, else the id after the vendor. */
export function videoModelLabel(model: VideoModelInfo): string {
  const slash = model.id.indexOf('/')
  return model.name?.replace(/^[^:]+:\s*/, '') || (slash >= 0 ? model.id.slice(slash + 1) : model.id)
}

/** Seconds as the chat shows them: whole seconds bare, else one decimal. */
export function formatSeconds(seconds: number): string {
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`
}

/** Listed video models grouped by vendor (the id before "/"), vendors and models in order. */
export function groupVideoModels(models: VideoModelInfo[]): Array<{ vendor: string; models: VideoModelInfo[] }> {
  const groups = new Map<string, VideoModelInfo[]>()
  for (const model of models) {
    const slash = model.id.indexOf('/')
    const vendor = slash > 0 ? model.id.slice(0, slash) : 'Models'
    groups.set(vendor, [...(groups.get(vendor) ?? []), model])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([vendor, list]) => ({ vendor, models: [...list].sort((a, b) => videoModelLabel(a).localeCompare(videoModelLabel(b))) }))
}

/** Whether two listing entries say the same (so a stored one needn't be saved again). */
export function sameVideoModelInfo(a: VideoModelInfo | null, b: VideoModelInfo | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
