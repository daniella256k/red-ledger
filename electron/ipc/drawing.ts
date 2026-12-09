import { dialog, BrowserWindow, ClipboardItem, clipboard, nativeImage } from 'electron'
import { writeFile } from 'fs/promises'
import { handleIpc } from './typedIpc'
import { assertString } from './validate'
import { drawingFileName } from '../../src/lib/svgDrawing'
import { BLOB_ID_PATTERN } from '../../src/lib/attachments'
import { imageExtension } from '../../src/lib/toolImages'
import { getConversationService } from './db'
import { getImageGenerationService } from '../services/ImageGenerationService'
import { isImageGenerationProvider } from '../../src/lib/toolImages'
import { getVideoGenerationService } from '../services/VideoGenerationService'
import { videoExtension } from '../../src/lib/toolVideos'

/** Largest drawing file the page may ask to save. */
const MAX_DRAWING_BYTES = 64 * 1024 * 1024
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

/**
 * Saving a draw_svg drawing from the chat. The page sends the content (the
 * sanitized SVG source, or a PNG it rendered); the user picks where it goes
 * in a save dialog, so the page never names a path itself.
 */
export function registerDrawingHandlers(): void {
  handleIpc('images:listModels', (_event, provider) => {
    if (!isImageGenerationProvider(provider)) throw new Error('provider must be "openrouter" or "openai"')
    return getImageGenerationService().listModels(provider)
  })

  handleIpc('videos:listModels', () => getVideoGenerationService().listModels())

  // Copied here: the page can't read the bytes of an rl-blob: image back off a canvas.
  handleIpc('drawing:copyImage', async (_event, blobIdRaw) => {
    const blobId = assertString(blobIdRaw, 'blobId')
    if (!BLOB_ID_PATTERN.test(blobId)) throw new Error('Invalid image id')
    const blob = getConversationService().getAttachmentBlob(blobId)
    if (!blob) throw new Error('This image is no longer stored.')
    const image = nativeImage.createFromBuffer(blob.data)
    if (image.isEmpty()) throw new Error('This kind of image can not be copied. Save it instead.')
    const png = new Uint8Array(image.toPNG())
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })])
  })

  // A generated image or clip: the page names it by its stored id, never sends bytes or a path.
  handleIpc('drawing:saveImage', async (event, blobIdRaw, nameRaw) => {
    const blobId = assertString(blobIdRaw, 'blobId')
    assertString(nameRaw, 'name')
    if (!BLOB_ID_PATTERN.test(blobId)) throw new Error('Invalid image id')
    const blob = getConversationService().getAttachmentBlob(blobId)
    if (!blob) return { ok: false, canceled: false, error: 'This image is no longer stored.' } as const

    const isVideo = blob.mimeType.startsWith('video/')
    const extension = isVideo ? videoExtension(blob.mimeType) : imageExtension(blob.mimeType)
    const win = BrowserWindow.fromWebContents(event.sender) || null
    const dialogOptions = {
      title: isVideo ? 'Save Video' : 'Save Image',
      defaultPath: `${drawingFileName(nameRaw)}.${extension}`,
      filters: [
        { name: `${extension.toUpperCase()} ${isVideo ? 'Video' : 'Image'}`, extensions: [extension] },
        { name: 'All Files', extensions: ['*'] }
      ]
    }
    const result = win
      ? await dialog.showSaveDialog(win, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)
    if (result.canceled || !result.filePath) return { ok: false, canceled: true } as const

    try {
      await writeFile(result.filePath, blob.data)
      return { ok: true, path: result.filePath } as const
    } catch (err) {
      return { ok: false, canceled: false, error: err instanceof Error ? err.message : String(err) } as const
    }
  })

  handleIpc('drawing:save', async (event, nameRaw, formatRaw, data) => {
    assertString(nameRaw, 'name')
    if (formatRaw !== 'svg' && formatRaw !== 'png') throw new Error('format must be "svg" or "png"')

    let content: string | Uint8Array
    if (formatRaw === 'svg') {
      content = assertString(data, 'data')
      if (!/<svg[\s>]/i.test(content.slice(0, 2000))) throw new Error('data is not an SVG document')
    } else {
      if (!(data instanceof Uint8Array)) throw new Error('data must be PNG bytes')
      if (!PNG_SIGNATURE.every((byte, index) => data[index] === byte)) throw new Error('data is not a PNG image')
      content = data
    }
    if (content.length > MAX_DRAWING_BYTES) throw new Error('The drawing is too large to save')

    const win = BrowserWindow.fromWebContents(event.sender) || null
    const dialogOptions = {
      title: 'Save Drawing',
      defaultPath: `${drawingFileName(nameRaw)}.${formatRaw}`,
      filters: [
        formatRaw === 'svg'
          ? { name: 'SVG Image', extensions: ['svg'] }
          : { name: 'PNG Image', extensions: ['png'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    }

    const result = win
      ? await dialog.showSaveDialog(win, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)

    if (result.canceled || !result.filePath) {
      return { ok: false, canceled: true } as const
    }

    try {
      await writeFile(result.filePath, content, typeof content === 'string' ? 'utf-8' : undefined)
      return { ok: true, path: result.filePath } as const
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { ok: false, canceled: false, error: message } as const
    }
  })
}
