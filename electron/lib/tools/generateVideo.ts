import { registerTool } from './registry'
import { PathJailError } from '../../services/pathJail'
import { getVideoGenerationService, type FrameImage } from '../../services/VideoGenerationService'
import { optionalStringArg, requireObjectArgs, requireStringArg } from './args'
import { imageIdFor, normalizeImageId, resultWithoutImage } from '../../../src/lib/toolImages'
import {
  GENERATE_VIDEO_TOOL,
  VIDEO_FRAME_COUNT,
  allowedVideoDurations,
  chosenVideoModelInfo,
  formatSeconds,
  nearestVideoDuration,
  videoTitle
} from '../../../src/lib/toolVideos'
import type { ToolImages } from './registry'

/** Longest prompt passed on. */
const MAX_PROMPT_CHARS = 8_000

function frameImage(images: ToolImages, raw: unknown, name: string): FrameImage | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  const id = normalizeImageId(raw)
  if (!id) throw new PathJailError('INVALID_INPUT', `${name} "${String(raw)}" is not an image_id`)
  const found = images.find(id)
  if (!found) throw new PathJailError('NOT_FOUND', `No single image in this chat has image_id ${id}`)
  return { data: found.data, mimeType: found.mimeType }
}

/**
 * Makes a short clip with the OpenRouter video model chosen in Settings
 * (FLUX 3.1 Video, Veo, Seedance, ...) and shows it in the chat. The clip is
 * kept with the reply, with stills of it as images: a model that can see
 * images is shown them, and any model can start a new clip from one.
 * The parameters shown here are replaced per request by the chosen model's
 * own (see videoToolParameters).
 */
registerTool({
  definition: {
    type: 'function',
    function: {
      name: GENERATE_VIDEO_TOOL,
      description: 'Generate a short video clip with a video model and show it to the user in the chat. '
        + 'Write a full, specific prompt: subject, action, camera movement, setting, style, lighting, and any sound or dialogue. '
        + 'To animate a picture, pass its image_id as first_frame (and last_frame, where offered, to end on one). '
        + 'The result lists stills of the clip by image_id (first frame, last frame and between); if you can see images they are shown to you after the tool results. '
        + 'To continue a clip, start the next one from its last frame. '
        + 'A clip takes one to several minutes and costs the user money by the second, so keep clips short unless asked and do not make variations nobody asked for. '
        + 'Do not describe the clip back to the user in detail; they can watch it.',
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'What happens in the clip, in detail' },
          title: { type: 'string', description: 'Short title for the clip' },
          duration: { type: 'integer', description: 'Length in seconds' },
          aspect_ratio: { type: 'string', description: 'Shape of the clip, e.g. 16:9' },
          first_frame: { type: 'string', description: 'image_id of a picture to start the clip from' },
          last_frame: { type: 'string', description: 'image_id of a picture the clip should end on' }
        },
        required: ['prompt']
      }
    }
  },
  formatForModel: (result) => JSON.stringify(resultWithoutImage(result)),
  execute: async (args, context) => {
    const input = requireObjectArgs(args, GENERATE_VIDEO_TOOL)
    const prompt = requireStringArg(input, 'prompt', GENERATE_VIDEO_TOOL).trim()
    if (!prompt) throw new PathJailError('INVALID_INPUT', 'prompt must not be empty')
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new PathJailError('INVALID_INPUT', `prompt is too long (${prompt.length} characters, at most ${MAX_PROMPT_CHARS})`)
    }
    const title = videoTitle(optionalStringArg(input, 'title', GENERATE_VIDEO_TOOL, { allowEmpty: true }))

    const images = context.images
    if (!images) throw new PathJailError('PERMISSION_DENIED', 'Videos can only be generated in a chat.')

    const service = getVideoGenerationService()
    const config = service.settings()
    const info = chosenVideoModelInfo(config)

    let duration: number | undefined
    let durationNote: string | undefined
    if (input.duration !== undefined && input.duration !== null) {
      const asked = typeof input.duration === 'string' ? Number(input.duration) : input.duration
      if (typeof asked !== 'number' || !Number.isFinite(asked) || asked <= 0) {
        throw new PathJailError('INVALID_INPUT', 'duration must be a number of seconds')
      }
      const allowed = allowedVideoDurations(info, config.maxDuration)
      if (allowed) {
        duration = nearestVideoDuration(asked, allowed)
        if (duration !== asked) durationNote = `${formatSeconds(asked)} is not offered here; made ${formatSeconds(duration)}.`
      } else {
        duration = Math.round(asked)
        if (duration > config.maxDuration) {
          throw new PathJailError('INVALID_INPUT', `duration may be at most ${config.maxDuration} seconds (set in Settings)`)
        }
      }
    }

    const aspectRatio = optionalStringArg(input, 'aspect_ratio', GENERATE_VIDEO_TOOL, { allowEmpty: true })?.trim() || undefined
    if (aspectRatio && info?.aspectRatios && !info.aspectRatios.includes(aspectRatio)) {
      throw new PathJailError('INVALID_INPUT', `aspect_ratio must be one of ${info.aspectRatios.join(', ')}`)
    }

    const firstFrame = frameImage(images, input.first_frame, 'first_frame')
    const lastFrame = frameImage(images, input.last_frame, 'last_frame')
    if (info) {
      const frames = info.frameImages ?? []
      if (firstFrame && !frames.includes('first_frame')) throw new PathJailError('INVALID_INPUT', `${info.id} can't start from a picture`)
      if (lastFrame && !frames.includes('last_frame')) throw new PathJailError('INVALID_INPUT', `${info.id} can't end on a picture`)
    }

    const generated = await service.generate({
      prompt,
      ...(duration !== undefined ? { duration } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(firstFrame ? { firstFrame } : {}),
      ...(lastFrame ? { lastFrame } : {}),
      ...(context.signal ? { signal: context.signal } : {})
    })
    const blobId = images.save(generated.data, generated.mimeType)

    // Stills, kept as images: shown to a model that can see, and usable as first_frame by any.
    let frames: Array<{ image_id: string; at: number; blobId: string; mimeType: string }> = []
    let framesNote: string | undefined
    try {
      frames = (await images.videoFrames(blobId, VIDEO_FRAME_COUNT)).map((frame) => {
        const frameId = images.save(frame.data, frame.mimeType)
        return { image_id: imageIdFor(frameId), at: frame.at, blobId: frameId, mimeType: frame.mimeType }
      })
    } catch (err) {
      framesNote = `Stills could not be taken from the clip: ${err instanceof Error ? err.message : String(err)}`
    }

    return {
      success: true,
      shown_to_user: true,
      title,
      model: generated.model,
      ...(generated.duration !== undefined ? { duration_seconds: generated.duration } : {}),
      ...(generated.aspectRatio ? { aspect_ratio: generated.aspectRatio } : {}),
      ...(generated.resolution ? { resolution: generated.resolution } : {}),
      ...(generated.cost !== undefined ? { cost_usd: generated.cost } : {}),
      ...(durationNote ? { note: durationNote } : {}),
      frames,
      ...(framesNote ? { frames_note: framesNote } : {}),
      video: { blobId, mimeType: generated.mimeType }
    }
  }
})
