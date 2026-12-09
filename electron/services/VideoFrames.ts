import { BrowserWindow } from 'electron'
import { ATTACHMENT_URL_SCHEME } from '../../src/lib/attachments'

/**
 * Takes stills from a stored clip, for a model that can look at images but
 * not video: the first frame, the last, and evenly between. Opens the clip
 * from the chat's own store (rl-blob://) in a hidden, muted, sandboxed
 * window, so Chromium decodes it the way the chat plays it, and closes the
 * window after.
 */

/** Longest side of a frame a model gets. */
export const FRAME_MAX_SIDE = 768
const EXTRACT_TIMEOUT_MS = 60_000

export interface ExtractedFrame {
  data: Buffer
  mimeType: 'image/jpeg'
  /** Where in the clip, in seconds. */
  at: number
}

/**
 * Runs inside the hidden window, which shows the clip as Chromium's own
 * video page. Seeks to each time and draws the frame onto a canvas.
 */
async function grabInPage(count: number, maxSide: number): Promise<Array<{ url: string; at: number }>> {
  // Chromium's video page puts in its <video> as it opens.
  let found = document.querySelector('video')
  for (let tries = 0; !found && tries < 50; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    found = document.querySelector('video')
  }
  if (!found) throw new Error('The clip could not be opened')
  const video = found
  video.muted = true
  video.autoplay = false
  video.pause()

  const once = (event: string, ms: number) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    const done = () => { cleanup(); resolve() }
    const fail = () => { cleanup(); reject(new Error('The clip could not be read')) }
    const cleanup = () => {
      clearTimeout(timer)
      video.removeEventListener(event, done)
      video.removeEventListener('error', fail)
    }
    video.addEventListener(event, done)
    video.addEventListener('error', fail)
  })

  if (video.readyState < 1) await once('loadedmetadata', 15_000)
  if (video.readyState < 1 || !video.videoWidth) throw new Error('The clip could not be read')
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
  const end = Math.max(0, duration - 0.1)
  const times = duration > 0 && count > 1
    ? Array.from({ length: count }, (_, index) => Math.round(((end * index) / (count - 1)) * 100) / 100)
    : [0]

  const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('No canvas')

  const frames: Array<{ url: string; at: number }> = []
  for (const at of times) {
    // Seek even to where it already is: until a seek, the first frame may not be decoded yet.
    const seeked = once('seeked', 10_000)
    video.currentTime = at
    await seeked
    if (video.readyState < 2) await once('loadeddata', 10_000)
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    frames.push({ url: canvas.toDataURL('image/jpeg', 0.85), at })
  }
  return frames
}

export async function extractVideoFrames(blobId: string, count: number, maxSide = FRAME_MAX_SIDE): Promise<ExtractedFrame[]> {
  if (!/^[0-9a-f]{64}$/.test(blobId)) throw new Error('Invalid video id')
  const win = new BrowserWindow({
    show: false,
    width: 64,
    height: 64,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false,
      autoplayPolicy: 'user-gesture-required'
    }
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    win.webContents.setAudioMuted(true)
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    // Chromium shows a clip opened on its own as its video page, and hands
    // the load to the page's <video>, so the load itself can report failing
    // (ERR_FAILED) while the page is fine; the page says for itself below.
    await win.loadURL(`${ATTACHMENT_URL_SCHEME}://${blobId}`).catch(() => undefined)

    const script = `(${grabInPage.toString()})(${Math.max(1, Math.round(count))}, ${Math.round(maxSide)})`
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Taking frames from the clip took too long')), EXTRACT_TIMEOUT_MS)
    })
    const grabbed = await Promise.race([
      win.webContents.executeJavaScript(script, true) as Promise<Array<{ url: string; at: number }>>,
      timeout
    ])
    return grabbed.flatMap(({ url, at }) => {
      const match = /^data:image\/jpeg;base64,(.+)$/s.exec(url)
      return match ? [{ data: Buffer.from(match[1], 'base64'), mimeType: 'image/jpeg' as const, at }] : []
    })
  } finally {
    clearTimeout(timer)
    if (!win.isDestroyed()) win.destroy()
  }
}
