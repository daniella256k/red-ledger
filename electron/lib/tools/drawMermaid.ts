import { registerTool } from './registry'
import { PathJailError } from '../../services/pathJail'
import { optionalStringArg, requireObjectArgs, requireStringArg } from './args'
import { DRAW_MERMAID_TOOL, diagramTitle } from '../../../src/lib/svgDrawing'
import {
  MAX_MERMAID_CHARS,
  checkMermaidSource,
  checkRenderedMermaid,
  mermaidResultForModel,
  mermaidSyntaxMessage
} from '../../../src/lib/mermaidDrawing'
import { describeError, log } from '../log'

/**
 * Shows a Mermaid diagram in the chat. The Mermaid source stays in the call's
 * arguments, which later turns replay, so the model can revise it. The SVG
 * Mermaid renders it to (in a hidden window, see MermaidRenderer.ts) goes in
 * the result, which the chat shows exactly like a draw_svg drawing; the model
 * doesn't read it back. A model that can see images also gets the diagram as
 * a PNG, kept with the reply so later turns show it the same picture.
 */
registerTool({
  definition: {
    type: 'function',
    function: {
      name: DRAW_MERMAID_TOOL,
      description: 'Draw a diagram for the user from Mermaid source: flowcharts, sequence, class, state and ER diagrams, gantt charts, pie charts, mindmaps, timelines and other structured diagrams. Mermaid lays it out, so prefer this over draw_svg for boxes-and-arrows diagrams; use draw_svg for free-form pictures, illustrations and custom layouts. '
        + 'The diagram appears in the chat at the point of the call, where the user can copy or save it as SVG or PNG. '
        + 'If you can see images, the rendered diagram is shown to you after the tool results, so check it and fix anything that is cut off or reads badly. '
        + 'It is shown as a static image on a light background: labels are plain text (no HTML, Markdown formatting or math in labels), and click handlers and links are ignored. '
        + 'Do not repeat the Mermaid source in your reply. To change a diagram, call this again with the complete updated source. '
        + 'If the result is a syntax error, fix the source at the line it names and call again.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short title for the diagram (shown as its caption and used as the file name when saved)'
          },
          mermaid: {
            type: 'string',
            description: `Mermaid source for one diagram, starting with its type (e.g. "flowchart TD", "sequenceDiagram", "erDiagram"), without a Markdown code fence, at most ${MAX_MERMAID_CHARS.toLocaleString('en-US')} characters`
          }
        },
        required: ['mermaid']
      }
    }
  },
  formatForModel: (result) => JSON.stringify(mermaidResultForModel(result)),
  execute: async (args, context) => {
    const input = requireObjectArgs(args, DRAW_MERMAID_TOOL)
    const source = requireStringArg(input, 'mermaid', DRAW_MERMAID_TOOL)
    const title = optionalStringArg(input, 'title', DRAW_MERMAID_TOOL, { allowEmpty: true })

    const problem = checkMermaidSource(source)
    if (problem) throw new PathJailError('INVALID_INPUT', problem)
    if (!context.diagrams) throw new PathJailError('UNAVAILABLE', 'Diagrams can not be rendered here.')

    let rendered: Awaited<ReturnType<typeof context.diagrams.renderMermaid>>
    try {
      rendered = await context.diagrams.renderMermaid(source)
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      throw new PathJailError('RENDER_FAILED', `The diagram could not be rendered: ${reason}`)
    }
    if (!rendered.ok) throw new PathJailError('INVALID_INPUT', mermaidSyntaxMessage(rendered.syntaxError))

    const unusable = checkRenderedMermaid(rendered.svg, rendered.diagramType)
    if (unusable) throw new PathJailError('INVALID_INPUT', unusable)

    const result = {
      success: true,
      shown_to_user: true,
      title: diagramTitle(title),
      diagram_type: rendered.diagramType,
      svg: rendered.svg
    }
    const images = context.images
    if (!images?.shownToModel) return result

    // The diagram still shows when rendering it for the model fails; the
    // model just doesn't get to look at it.
    try {
      const png = await images.renderSvg(rendered.svg)
      const blobId = images.save(png.data, 'image/png')
      return { ...result, image: { blobId, mimeType: 'image/png' } }
    } catch (err) {
      log.warn('draw_mermaid', 'Could not render the diagram for the model', describeError(err))
      return result
    }
  }
})
