import type { ImageGenerationProvider, ImageModelInfo, Settings, ToolCall } from '../types'
import { BLOB_ID_PATTERN } from './attachments'
import { DRAW_MERMAID_TOOL, DRAW_SVG_TOOL, diagramTitle, drawingTitle } from './svgDrawing'
import { GENERATE_VIDEO_TOOL, formatSeconds, videoFramesOf, videoTitle } from './toolVideos'

/**
 * Images that tool calls produce (generate_image's pictures, and draw_svg's
 * and draw_mermaid's drawings rendered as PNG): how a result carries one, how the model refers
 * to one, and how the chat reads one back. Pure, so the main process, the
 * chat and the tests share it.
 */

export const GENERATE_IMAGE_TOOL = 'generate_image'

/** Tools whose results can carry images (or a clip's frames) for the model to look at. */
export const IMAGE_RESULT_TOOLS = new Set([GENERATE_IMAGE_TOOL, DRAW_SVG_TOOL, DRAW_MERMAID_TOOL, GENERATE_VIDEO_TOOL])

export const IMAGE_GENERATION_PROVIDERS: readonly ImageGenerationProvider[] = ['openrouter', 'openai']

export const IMAGE_GENERATION_PROVIDER_LABELS: Record<ImageGenerationProvider, string> = {
  openrouter: 'OpenRouter',
  openai: 'OpenAI'
}

/** Nano Banana on OpenRouter; GPT Image on OpenAI. */
export const DEFAULT_IMAGE_MODELS: Record<ImageGenerationProvider, string> = {
  openrouter: 'google/gemini-2.5-flash-image',
  openai: 'gpt-image-2'
}

/** Suggestions for the model field; any id the provider serves works. */
export const SUGGESTED_IMAGE_MODELS: Record<ImageGenerationProvider, string[]> = {
  openrouter: [
    'google/gemini-2.5-flash-image',
    'google/gemini-3-pro-image-preview',
    'openai/gpt-5-image',
    'openai/gpt-5-image-mini'
  ],
  openai: ['gpt-image-2', 'gpt-image-1.5', 'gpt-image-1-mini']
}

/**
 * A listed image model as the picker shows it: the provider's own name for
 * it (without the "Vendor: " prefix the group already says), else the id
 * after the vendor, marked when it takes no source images.
 */
export function imageModelLabel(model: ImageModelInfo): string {
  const slash = model.id.indexOf('/')
  const base = model.name?.replace(/^[^:]+:\s*/, '') || (slash >= 0 ? model.id.slice(slash + 1) : model.id)
  return model.editsImages === false ? `${base} (no edits)` : base
}

/** Listed image models grouped by vendor (the id before "/"), vendors and models in order. */
export function groupImageModels(models: ImageModelInfo[]): Array<{ vendor: string; models: ImageModelInfo[] }> {
  const groups = new Map<string, ImageModelInfo[]>()
  for (const model of models) {
    const slash = model.id.indexOf('/')
    const vendor = slash > 0 ? model.id.slice(0, slash) : 'Models'
    groups.set(vendor, [...(groups.get(vendor) ?? []), model])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([vendor, list]) => ({ vendor, models: [...list].sort((a, b) => imageModelLabel(a).localeCompare(imageModelLabel(b))) }))
}

/** Why generate_image can't run with these settings; null when it can. */
export function imageGenerationProblem(settings: Pick<Settings, 'imageGeneration' | 'providers'>): string | null {
  const config = settings.imageGeneration
  if (!config?.enabled) return 'Image generation is turned off in Settings.'
  if (!config.model?.trim()) return 'No image model is set in Settings.'
  if (!settings.providers?.[config.provider]?.apiKey?.trim()) {
    return `Image generation needs a ${IMAGE_GENERATION_PROVIDER_LABELS[config.provider]} API key in Settings.`
  }
  return null
}

export function isImageGenerationProvider(value: unknown): value is ImageGenerationProvider {
  return value === 'openrouter' || value === 'openai'
}

export const ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'] as const
export type AspectRatio = typeof ASPECT_RATIOS[number]

export function isAspectRatio(value: unknown): value is AspectRatio {
  return typeof value === 'string' && (ASPECT_RATIOS as readonly string[]).includes(value)
}

/** Most source images one generate_image call may pass. */
export const MAX_SOURCE_IMAGES = 4

/** How many characters of an image's stored id the model uses to name it. */
export const IMAGE_ID_LENGTH = 12
const IMAGE_ID_PATTERN = /^[0-9a-f]{8,64}$/

/** The short id the model sees for a stored image. */
export function imageIdFor(blobId: string): string {
  return blobId.slice(0, IMAGE_ID_LENGTH)
}

/** A model-written image id, lower-cased and checked; null when it can't be one. */
export function normalizeImageId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const id = value.trim().toLowerCase()
  return IMAGE_ID_PATTERN.test(id) ? id : null
}

/** The image a tool result carries: the stored bytes' id and type. */
export interface ToolResultImage {
  blobId: string
  mimeType: string
}

/** The image a tool call's result carries, when it has one. */
export function toolResultImage(toolCall: ToolCall): ToolResultImage | null {
  if (!IMAGE_RESULT_TOOLS.has(toolCall.name)) return null
  const result = toolCall.result
  if (!result || typeof result !== 'object' || 'error' in result) return null
  const image = (result as { image?: unknown }).image
  if (!image || typeof image !== 'object') return null
  const { blobId, mimeType } = image as Record<string, unknown>
  if (typeof blobId !== 'string' || !BLOB_ID_PATTERN.test(blobId)) return null
  if (typeof mimeType !== 'string' || !mimeType.startsWith('image/')) return null
  return { blobId, mimeType }
}

/**
 * A tool result as the model reads it: everything but the stored media's
 * full ids (the model has the short image_id, and sees the images themselves).
 */
export function resultWithoutImage(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  if (!('image' in result) && !('video' in result) && !('frames' in result)) return result
  const rest: Record<string, unknown> = { ...result as Record<string, unknown> }
  delete rest.image
  delete rest.video
  if (Array.isArray(rest.frames)) {
    rest.frames = rest.frames.map((frame) => {
      if (!frame || typeof frame !== 'object') return frame
      const { image_id: imageId, at } = frame as Record<string, unknown>
      return { image_id: imageId, at_seconds: at }
    })
  }
  return rest
}

/** The images a tool call's result shows the model, each with how the tool images message names it. */
export function toolResultImages(toolCall: ToolCall): Array<{ image: ToolResultImage; label: string }> {
  if (toolCall.name === GENERATE_VIDEO_TOOL) {
    const title = videoTitle(toolCall.arguments?.title)
    return videoFramesOf(toolCall).map(({ at, ...image }) => ({
      image,
      label: `generate_video "${title}", frame at ${formatSeconds(at)} (image_id: ${imageIdFor(image.blobId)}):`
    }))
  }
  const image = toolResultImage(toolCall)
  return image ? [{ image, label: toolImageLabel(toolCall) }] : []
}

/** How the tool images message names one image. */
export function toolImageLabel(toolCall: ToolCall): string {
  if (toolCall.name === DRAW_SVG_TOOL) return `draw_svg "${drawingTitle(toolCall.arguments?.title)}", rendered as PNG:`
  if (toolCall.name === DRAW_MERMAID_TOOL) return `draw_mermaid "${diagramTitle(toolCall.arguments?.title)}", rendered as PNG:`
  const title = imageTitle(toolCall.arguments?.title)
  const image = toolResultImage(toolCall)
  const id = image ? ` (image_id: ${imageIdFor(image.blobId)})` : ''
  return `${toolCall.name} "${title}"${id}:`
}

/** Opens the message that carries tool images, so the model doesn't take them for the user's. */
export const TOOL_IMAGES_NOTE =
  'Images from the tool calls above, attached here because tool results can only hold text. The user did not send these.'

export interface GeneratedImage {
  title: string
  prompt: string
  image: ToolResultImage
}

/** A generated image's title, cut to one short line. */
export function imageTitle(raw: unknown): string {
  return drawingTitle(raw, 'Image')
}

/** The picture a finished generate_image call made; null while it runs, or when it failed. */
export function generatedImageOf(toolCall: ToolCall): GeneratedImage | null {
  if (toolCall.name !== GENERATE_IMAGE_TOOL) return null
  const image = toolResultImage(toolCall)
  if (!image) return null
  const prompt = typeof toolCall.arguments?.prompt === 'string' ? toolCall.arguments.prompt : ''
  return { title: imageTitle(toolCall.arguments?.title), prompt, image }
}

/** The kind of image the bytes are, from their first bytes; null for anything else. */
export function sniffImageMimeType(data: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | null {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 12 && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50) return 'image/webp'
  if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38) return 'image/gif'
  return null
}

/** File extension for a stored image's type. */
export function imageExtension(mimeType: string): string {
  switch (mimeType) {
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/gif': return 'gif'
    default: return 'png'
  }
}
