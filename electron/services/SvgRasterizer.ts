import { BrowserWindow } from 'electron'

/**
 * Renders a draw_svg drawing to a PNG for a model that can look at images,
 * the way the chat shows it: the SVG as an <img> (where it can't run scripts
 * or load anything) drawn onto a white canvas. Runs in a hidden, sandboxed
 * window made for the one drawing and closed after.
 */

/** Longest side of the PNG a model gets: big enough to read text, small enough to keep image tokens down. */
export const MODEL_PNG_MAX_SIDE = 1024
const RENDER_TIMEOUT_MS = 15_000

export interface RasterizedSvg {
  data: Buffer
  width: number
  height: number
}

/**
 * Runs inside the hidden window. Gives the SVG a definite size (an <img>
 * needs one) from its width/height or viewBox, scales it so its longest side
 * is `maxSide`, and returns a PNG data URL.
 */
async function renderInPage(source: string, maxSide: number): Promise<{ url: string; width: number; height: number }> {
  const UNIT: Record<string, number> = { '': 1, px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, em: 16, rem: 16 }
  const length = (value: string | null): number | null => {
    const match = /^\s*(\d*\.?\d+)\s*([a-z]*)\s*$/i.exec(value ?? '')
    const factor = match ? UNIT[match[2].toLowerCase()] : undefined
    if (!match || factor === undefined) return null
    const px = Number.parseFloat(match[1]) * factor
    return Number.isFinite(px) && px > 0 ? px : null
  }

  const doc = new DOMParser().parseFromString(source, 'image/svg+xml')
  const root = doc.documentElement
  if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('The SVG could not be read')
  }
  const box = (root.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number)
  const viewBox = box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0
    ? { width: box[2], height: box[3] }
    : null
  let width = length(root.getAttribute('width'))
  let height = length(root.getAttribute('height'))
  if (!width && !height) {
    width = viewBox?.width ?? 300
    height = viewBox?.height ?? 150
  } else if (!height) {
    height = viewBox ? (width! * viewBox.height) / viewBox.width : 150
  } else if (!width) {
    width = viewBox ? (height * viewBox.width) / viewBox.height : 300
  }
  if (!viewBox) root.setAttribute('viewBox', `0 0 ${width} ${height}`)

  const scale = maxSide / Math.max(width!, height)
  const outWidth = Math.max(1, Math.round(width! * scale))
  const outHeight = Math.max(1, Math.round(height * scale))
  root.setAttribute('width', String(outWidth))
  root.setAttribute('height', String(outHeight))

  const image = new Image()
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(root))}`
  await image.decode()

  const canvas = document.createElement('canvas')
  canvas.width = outWidth
  canvas.height = outHeight
  const context = canvas.getContext('2d')
  if (!context) throw new Error('No canvas')
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, outWidth, outHeight)
  context.drawImage(image, 0, 0, outWidth, outHeight)
  return { url: canvas.toDataURL('image/png'), width: outWidth, height: outHeight }
}

export async function rasterizeSvg(svg: string, maxSide = MODEL_PNG_MAX_SIDE): Promise<RasterizedSvg> {
  const win = new BrowserWindow({
    show: false,
    width: 64,
    height: 64,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: false
    }
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    // Nothing in the page may load or navigate anywhere.
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (event) => event.preventDefault())
    await win.loadURL('data:text/html;charset=utf-8,<!doctype html><title>render</title>')

    const script = `(${renderInPage.toString()})(${JSON.stringify(svg)}, ${Math.round(maxSide)})`
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Rendering the drawing took too long')), RENDER_TIMEOUT_MS)
    })
    const rendered = await Promise.race([
      win.webContents.executeJavaScript(script, true) as Promise<{ url: string; width: number; height: number }>,
      timeout
    ])
    const match = /^data:image\/png;base64,(.+)$/s.exec(rendered?.url ?? '')
    if (!match) throw new Error('Rendering the drawing gave no image')
    return { data: Buffer.from(match[1], 'base64'), width: rendered.width, height: rendered.height }
  } finally {
    clearTimeout(timer)
    if (!win.isDestroyed()) win.destroy()
  }
}
