import { useCallback, useState } from 'react'
import type { ToolCall } from '@/types'
import type { GeneratedImage } from '@/lib/toolImages'
import { ATTACHMENT_URL_SCHEME } from '@/lib/attachments'
import { formatError } from '@/lib/errors'
import { notify } from '@/lib/notify'
import { ToolCallDetails, ToolCallRow } from './ToolCallRow'
import { SvgViewer } from './SvgViewer'

/** Tallest a picture is shown in the chat, in pixels. */
const MAX_DISPLAY_HEIGHT = 520
/** Widest, so a large picture doesn't fill the whole column. */
const MAX_DISPLAY_WIDTH = 640

type Action = 'copy' | 'save'

interface ImageFigureProps {
  image: GeneratedImage
  /** The generate_image call the picture came from; shown as a plain tool line if it can't be loaded. */
  toolCall: ToolCall
}

/**
 * A picture the model made with generate_image: shown from the chat's image
 * store, with its title, the prompt on hover, and copy and save underneath.
 */
export function ImageFigure({ image, toolCall }: ImageFigureProps) {
  const src = `${ATTACHMENT_URL_SCHEME}://${image.image.blobId}`
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const [done, setDone] = useState<Action | null>(null)
  const [busy, setBusy] = useState<Action | null>(null)
  const [isEnlarged, setIsEnlarged] = useState(false)
  const [showDetails, setShowDetails] = useState(false)
  const closeViewer = useCallback(() => setIsEnlarged(false), [])

  const run = useCallback(async (action: Action, work: () => Promise<boolean>) => {
    if (busy) return
    setBusy(action)
    try {
      if (await work()) {
        setDone(action)
        setTimeout(() => setDone((current) => (current === action ? null : current)), 1500)
      }
    } catch (err) {
      notify({ type: 'error', message: formatError(err) })
    } finally {
      setBusy(null)
    }
  }, [busy])

  if (failed) {
    return (
      <div className="tool-burst">
        <ToolCallRow toolCall={toolCall} />
        <p className="svg-figure-note">This image is no longer stored.</p>
      </div>
    )
  }

  const scale = size ? Math.min(1, MAX_DISPLAY_WIDTH / size.width, MAX_DISPLAY_HEIGHT / size.height) : 1

  const actions: Array<{ id: Action; label: string; doneLabel: string; work: () => Promise<boolean> }> = [
    {
      id: 'copy',
      label: 'Copy image',
      doneLabel: 'Copied',
      work: async () => {
        await window.redLedger.copyStoredImage(image.image.blobId)
        return true
      }
    },
    {
      id: 'save',
      label: 'Save image',
      doneLabel: 'Saved',
      work: async () => {
        const result = await window.redLedger.saveStoredImage(image.image.blobId, image.title)
        if (result.ok) return true
        if (!result.canceled) notify({ type: 'error', message: `Could not save the image: ${result.error}` })
        return false
      }
    }
  ]

  return (
    <figure className="svg-figure">
      <div className="svg-figure-canvas">
        <button
          type="button"
          className="svg-figure-open"
          onClick={() => setIsEnlarged(true)}
          disabled={!size}
          title={image.prompt ? `${image.prompt}\n\nClick to enlarge` : 'Click to enlarge'}
          aria-label={`Enlarge ${image.title}`}
        >
          <img
            src={src}
            alt={image.title}
            draggable={false}
            onLoad={(e) => setSize({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
            onError={() => setFailed(true)}
            style={size
              ? { width: `${Math.round(size.width * scale)}px`, aspectRatio: `${size.width} / ${size.height}` }
              : { maxWidth: `${MAX_DISPLAY_WIDTH}px`, maxHeight: `${MAX_DISPLAY_HEIGHT}px` }}
          />
        </button>
      </div>
      {isEnlarged && size && (
        <SvgViewer prepared={{ svg: '', dataUrl: src, ...size }} title={image.title} onClose={closeViewer} />
      )}
      <figcaption className="svg-figure-bar">
        <span className="svg-figure-title" title={image.title}>{image.title}</span>
        {actions.map(({ id, label, doneLabel, work }) => (
          <button
            key={id}
            type="button"
            className="svg-figure-action"
            disabled={busy !== null}
            onClick={() => { void run(id, work) }}
          >
            {done === id ? doneLabel : label}
          </button>
        ))}
        <button
          type="button"
          className="svg-figure-action"
          aria-expanded={showDetails}
          onClick={() => setShowDetails((open) => !open)}
        >
          {showDetails ? 'Hide details' : 'Details'}
        </button>
      </figcaption>
      {showDetails && <ToolCallDetails toolCall={toolCall} initialTab="arguments" />}
    </figure>
  )
}
