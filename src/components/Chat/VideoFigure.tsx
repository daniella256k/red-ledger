import { useCallback, useState } from 'react'
import type { ToolCall } from '@/types'
import type { GeneratedVideo } from '@/lib/toolVideos'
import { ATTACHMENT_URL_SCHEME } from '@/lib/attachments'
import { formatError } from '@/lib/errors'
import { notify } from '@/lib/notify'
import { ToolCallDetails, ToolCallRow } from './ToolCallRow'

/** Tallest a clip is shown in the chat, in pixels. */
const MAX_DISPLAY_HEIGHT = 520
/** Widest, so a large clip doesn't fill the whole column. */
const MAX_DISPLAY_WIDTH = 640

interface VideoFigureProps {
  video: GeneratedVideo
  /** The generate_video call the clip came from; shown as a plain tool line if it can't be loaded. */
  toolCall: ToolCall
}

/**
 * A clip the model made with generate_video: played from the chat's store
 * (paused until the user plays it), with its title, the prompt on hover, and
 * save and details underneath.
 */
export function VideoFigure({ video, toolCall }: VideoFigureProps) {
  const src = `${ATTACHMENT_URL_SCHEME}://${video.video.blobId}`
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [showDetails, setShowDetails] = useState(false)

  const save = useCallback(async () => {
    if (saving) return
    setSaving(true)
    try {
      const result = await window.redLedger.saveStoredImage(video.video.blobId, video.title)
      if (result.ok) {
        setSaved(true)
        setTimeout(() => setSaved(false), 1500)
      } else if (!result.canceled) {
        notify({ type: 'error', message: `Could not save the video: ${result.error}` })
      }
    } catch (err) {
      notify({ type: 'error', message: formatError(err) })
    } finally {
      setSaving(false)
    }
  }, [saving, video])

  if (failed) {
    return (
      <div className="tool-burst">
        <ToolCallRow toolCall={toolCall} />
        <p className="svg-figure-note">This video is no longer stored.</p>
      </div>
    )
  }

  return (
    <figure className="svg-figure">
      <div className="svg-figure-canvas">
        <video
          src={src}
          controls
          preload="metadata"
          playsInline
          title={video.prompt || video.title}
          onError={() => setFailed(true)}
          style={{ display: 'block', maxWidth: `min(100%, ${MAX_DISPLAY_WIDTH}px)`, maxHeight: `${MAX_DISPLAY_HEIGHT}px` }}
        />
      </div>
      <figcaption className="svg-figure-bar">
        <span className="svg-figure-title" title={video.title}>{video.title}</span>
        <button type="button" className="svg-figure-action" disabled={saving} onClick={() => { void save() }}>
          {saved ? 'Saved' : 'Save video'}
        </button>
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
