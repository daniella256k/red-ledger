import { MAX_SVG_CHARS } from './svgDrawing'

/**
 * The draw_mermaid tool's shared, pure parts: checking the Mermaid source the
 * model sent, checking the SVG Mermaid made from it, and what the model reads
 * back. The rendering itself runs in a hidden window in the main process
 * (electron/services/MermaidRenderer.ts); the chat shows the SVG the result
 * carries as a draw_svg drawing (svgDrawingOf in svgDrawing.ts).
 */

/** Longest Mermaid source one call may send: the same cap as draw_svg's SVG. */
export const MAX_MERMAID_CHARS = MAX_SVG_CHARS
/** Longest SVG a diagram may render to, so one huge diagram can't bloat the chat's storage. */
export const MAX_MERMAID_SVG_CHARS = 2_000_000

/**
 * Why this Mermaid source can't be rendered, as a sentence the model can act
 * on; null when it is worth handing to Mermaid (which checks the syntax).
 */
export function checkMermaidSource(source: string): string | null {
  if (source.length > MAX_MERMAID_CHARS) {
    return `The Mermaid source is ${source.length.toLocaleString('en-US')} characters; the limit is ${MAX_MERMAID_CHARS.toLocaleString('en-US')}. Simplify the diagram or split it into several.`
  }
  const text = source.trim()
  if (!text) return 'The "mermaid" argument is empty: send the diagram\'s Mermaid source.'
  if (text.startsWith('```')) {
    return 'Send the Mermaid source itself in the "mermaid" argument, without a Markdown code fence around it.'
  }
  if (/^<svg[\s>/]/i.test(text)) {
    return 'The "mermaid" argument holds SVG markup. Send Mermaid source here, or use draw_svg for an SVG drawing.'
  }
  return null
}

/** What Mermaid's parser said about a diagram it could not read. */
export interface MermaidSyntaxError {
  message: string
  /** 1-based line of the source the parser stopped at, when it says. */
  line?: number
}

/** A parse error as the model reads it: Mermaid's own message, with the line when the message doesn't already say it. */
export function mermaidSyntaxMessage(error: MermaidSyntaxError): string {
  const message = error.message.trim() || 'Mermaid could not read the diagram.'
  const saysLine = /\bline\s+\d+/i.test(message)
  const where = error.line && !saysLine ? ` (line ${error.line})` : ''
  return `The Mermaid source has a syntax error${where}: ${message}`
}

/**
 * Why the SVG Mermaid rendered can't be shown as it is; null when it can.
 * Labels Mermaid writes as HTML (<foreignObject>) would be stripped by the
 * chat's sanitizer and leave blank boxes, so that is an error naming the
 * diagram type rather than a drawing with its text silently gone.
 */
export function checkRenderedMermaid(svg: string, diagramType: string): string | null {
  const type = diagramType.trim() || 'unknown'
  if (!/^\s*<svg[\s>]/i.test(svg)) return `Mermaid gave no SVG for this ${type} diagram.`
  if (/<foreignObject[\s>/]/i.test(svg)) {
    return `Mermaid drew this ${type} diagram with HTML labels, which can't be shown here. Draw it as a different Mermaid diagram type, or with draw_svg.`
  }
  if (svg.length > MAX_MERMAID_SVG_CHARS) {
    return `This ${type} diagram renders to ${svg.length.toLocaleString('en-US')} characters of SVG; the limit is ${MAX_MERMAID_SVG_CHARS.toLocaleString('en-US')}. Simplify the diagram or split it into several.`
  }
  return null
}

/**
 * A draw_mermaid result as the model reads it: everything but the rendered
 * SVG (the chat's copy, which the model doesn't need: it wrote the source)
 * and the stored image's id. Key order is kept, so replays match.
 */
export function mermaidResultForModel(result: unknown): unknown {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  if (!('svg' in result) && !('image' in result)) return result
  const rest: Record<string, unknown> = { ...result as Record<string, unknown> }
  delete rest.svg
  delete rest.image
  return rest
}
