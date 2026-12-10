import { registerTool } from './registry'
import { PathJailError } from '../../services/pathJail'
import { getImageGenerationService, type SourceImage } from '../../services/ImageGenerationService'
import { optionalStringArg, requireObjectArgs, requireStringArg } from './args'
import {
  ASPECT_RATIOS,
  GENERATE_IMAGE_TOOL,
  MAX_SOURCE_IMAGES,
  imageIdFor,
  imageTitle,
  isAspectRatio,
  normalizeImageId,
  resultWithoutImage
} from '../../../src/lib/toolImages'

/** Longest prompt passed on; image models read far less than this. */
const MAX_PROMPT_CHARS = 8_000

/**
 * Makes a picture with the image model chosen in Settings (Nano Banana, GPT
 * Image, ...) and shows it in the chat. The picture is kept with the reply;
 * the result names it by image_id, and a model that can see images is shown
 * it after the tool results.
 */
registerTool({
  definition: {
    type: 'function',
    function: {
      name: GENERATE_IMAGE_TOOL,
      description: 'Generate a picture with an image model and show it to the user in the chat. '
        + 'Write a full, specific prompt: subject, composition, style, lighting, colors, and any text to render (in quotes). '
        + 'To edit or build on existing pictures (ones you generated, or the user attached), pass their image_id values in source_images and say in the prompt what to change. '
        + 'If you can see images, the result is shown to you after the tool results so you can check it and try again if needed. '
        + 'Each call costs the user money, so do not make variations nobody asked for. Do not describe the picture back to the user in detail; they can see it. '
        + 'For diagrams, charts and exact layouts, draw_svg is usually better.',
      parameters: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            description: 'What the picture should show, in detail'
          },
          title: {
            type: 'string',
            description: 'Short title for the picture (shown as its caption and used as the file name when saved)'
          },
          aspect_ratio: {
            type: 'string',
            enum: [...ASPECT_RATIOS],
            description: 'Shape of the picture; leave out to let the model choose (usually square)'
          },
          source_images: {
            type: 'array',
            items: { type: 'string' },
            description: `image_id values of pictures to edit or use as references (at most ${MAX_SOURCE_IMAGES})`
          }
        },
        required: ['prompt']
      }
    }
  },
  formatForModel: (result) => JSON.stringify(resultWithoutImage(result)),
  execute: async (args, context) => {
    const input = requireObjectArgs(args, GENERATE_IMAGE_TOOL)
    const prompt = requireStringArg(input, 'prompt', GENERATE_IMAGE_TOOL).trim()
    if (!prompt) throw new PathJailError('INVALID_INPUT', 'prompt must not be empty')
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new PathJailError('INVALID_INPUT', `prompt is too long (${prompt.length} characters, at most ${MAX_PROMPT_CHARS})`)
    }
    const title = imageTitle(optionalStringArg(input, 'title', GENERATE_IMAGE_TOOL, { allowEmpty: true }))

    const aspectRatio = input.aspect_ratio
    if (aspectRatio !== undefined && aspectRatio !== null && !isAspectRatio(aspectRatio)) {
      throw new PathJailError('INVALID_INPUT', `aspect_ratio must be one of ${ASPECT_RATIOS.join(', ')}`)
    }

    const images = context.images
    if (!images) throw new PathJailError('PERMISSION_DENIED', 'Images can only be generated in a chat.')

    const rawSources = input.source_images ?? []
    if (!Array.isArray(rawSources)) throw new PathJailError('INVALID_INPUT', 'source_images must be an array of image_id strings')
    if (rawSources.length > MAX_SOURCE_IMAGES) {
      throw new PathJailError('INVALID_INPUT', `source_images takes at most ${MAX_SOURCE_IMAGES} images`)
    }
    const sourceImages: SourceImage[] = []
    for (const raw of rawSources) {
      const id = normalizeImageId(raw)
      if (!id) throw new PathJailError('INVALID_INPUT', `"${String(raw)}" is not an image_id`)
      const found = images.find(id)
      if (!found) throw new PathJailError('NOT_FOUND', `No single image in this chat has image_id ${id}`)
      sourceImages.push({ data: found.data, mimeType: found.mimeType })
    }

    const service = getImageGenerationService()
    const generated = await service.generate({
      prompt,
      ...(isAspectRatio(aspectRatio) ? { aspectRatio } : {}),
      sourceImages,
      ...(context.signal ? { signal: context.signal } : {})
    })
    const blobId = images.save(generated.data, generated.mimeType)

    return {
      success: true,
      shown_to_user: true,
      image_id: imageIdFor(blobId),
      title,
      model: generated.model,
      ...(generated.text ? { model_note: generated.text.slice(0, 1000) } : {}),
      ...(generated.cost !== undefined ? { cost_usd: generated.cost } : {}),
      image: { blobId, mimeType: generated.mimeType }
    }
  }
})
