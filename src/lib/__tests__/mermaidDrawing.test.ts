import { describe, it, expect } from 'vitest'
import {
  MAX_MERMAID_CHARS,
  MAX_MERMAID_SVG_CHARS,
  checkMermaidSource,
  checkRenderedMermaid,
  mermaidResultForModel,
  mermaidSyntaxMessage
} from '../mermaidDrawing'
import { svgDrawingOf } from '../svgDrawing'
import { toolImageLabel, toolResultImage } from '../toolImages'
import { describeToolCall, modelTextFor, summarizeToolResult } from '../toolDisplay'
import type { ToolCall } from '../../types'

const SOURCE = 'flowchart TD\n  A[Start] --> B[Done]'
const SVG = '<svg id="diagram" width="100%" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><g><text x="5" y="20">Start</text></g></svg>'
const BLOB_ID = 'c'.repeat(64)

describe('checkMermaidSource', () => {
  it('accepts diagram source', () => {
    expect(checkMermaidSource(SOURCE)).toBeNull()
    expect(checkMermaidSource('%% a comment\nsequenceDiagram\n  A->>B: hi')).toBeNull()
  })

  it('rejects source over the size limit, the same as draw_svg', () => {
    const big = `flowchart TD\n${'  A --> B\n'.repeat(MAX_MERMAID_CHARS / 10)}`
    expect(big.length).toBeGreaterThan(MAX_MERMAID_CHARS)
    expect(checkMermaidSource(big)).toMatch(/the limit is 200,000/)
  })

  it('asks for the source without a code fence, and not for SVG', () => {
    expect(checkMermaidSource('   ')).toContain('empty')
    expect(checkMermaidSource('```mermaid\nflowchart TD\n  A --> B\n```')).toContain('code fence')
    expect(checkMermaidSource('<svg viewBox="0 0 1 1"></svg>')).toContain('draw_svg')
  })
})

describe('Mermaid results', () => {
  it('passes on Mermaid\'s parse message, adding the line only when missing', () => {
    expect(mermaidSyntaxMessage({ message: 'Parse error on line 3:\n...B -->> C[[\nExpecting \'NODE_STRING\', got \'TAGEND\'', line: 3 }))
      .toBe('The Mermaid source has a syntax error: Parse error on line 3:\n...B -->> C[[\nExpecting \'NODE_STRING\', got \'TAGEND\'')
    expect(mermaidSyntaxMessage({ message: 'Expecting token of type \'EOF\'', line: 2 }))
      .toBe('The Mermaid source has a syntax error (line 2): Expecting token of type \'EOF\'')
    expect(mermaidSyntaxMessage({ message: '' })).toBe('The Mermaid source has a syntax error: Mermaid could not read the diagram.')
  })

  it('refuses HTML labels, naming the diagram type, rather than let the sanitizer blank them', () => {
    const html = '<svg xmlns="http://www.w3.org/2000/svg"><g><foreignObject width="10" height="10"><div>Start</div></foreignObject></g></svg>'
    expect(checkRenderedMermaid(html, 'architecture')).toMatch(/^Mermaid drew this architecture diagram with HTML labels/)
    expect(checkRenderedMermaid(SVG, 'flowchart-v2')).toBeNull()
  })

  it('refuses an empty or oversized render', () => {
    expect(checkRenderedMermaid('', 'pie')).toBe('Mermaid gave no SVG for this pie diagram.')
    const huge = `<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(MAX_MERMAID_SVG_CHARS)}</svg>`
    expect(checkRenderedMermaid(huge, 'gantt')).toMatch(/This gantt diagram renders to .* the limit is 2,000,000/)
  })

  it('keeps the rendered SVG and stored id out of what the model reads, in order', () => {
    const result = { success: true, shown_to_user: true, title: 'Flow', diagram_type: 'flowchart-v2', svg: SVG, image: { blobId: BLOB_ID, mimeType: 'image/png' } }
    expect(JSON.stringify(mermaidResultForModel(result))).toBe('{"success":true,"shown_to_user":true,"title":"Flow","diagram_type":"flowchart-v2"}')
    expect(mermaidResultForModel({ error: 'bad', code: 'INVALID_INPUT' })).toEqual({ error: 'bad', code: 'INVALID_INPUT' })
  })
})

describe('draw_mermaid in the chat', () => {
  const call = (extra: Partial<ToolCall>): ToolCall => ({
    id: 'm1',
    name: 'draw_mermaid',
    arguments: { title: 'Flow', mermaid: SOURCE },
    ...extra
  })
  const done = { success: true, shown_to_user: true, title: 'Flow', diagram_type: 'flowchart-v2', svg: SVG, image: { blobId: BLOB_ID, mimeType: 'image/png' } }

  it('shows the SVG its result carries as a drawing, once the call has finished', () => {
    expect(svgDrawingOf(call({ result: done }))).toEqual({ title: 'Flow', svg: SVG })
    expect(svgDrawingOf(call({ arguments: { mermaid: SOURCE }, result: done }))).toEqual({ title: 'Diagram', svg: SVG })
    // Still rendering: nothing to show yet.
    expect(svgDrawingOf(call({}))).toBeNull()
  })

  it('has no drawing for a failed call', () => {
    expect(svgDrawingOf(call({ result: { error: 'The Mermaid source has a syntax error', code: 'INVALID_INPUT' } }))).toBeNull()
    expect(svgDrawingOf(call({ result: { success: true } }))).toBeNull()
  })

  it('carries its rendered PNG for the model, labeled like a drawing', () => {
    expect(toolResultImage(call({ result: done }))).toEqual({ blobId: BLOB_ID, mimeType: 'image/png' })
    expect(toolImageLabel(call({ result: done }))).toBe('draw_mermaid "Flow", rendered as PNG:')
  })

  it('describes the call and shows the text the model was sent', () => {
    expect(describeToolCall(call({}))).toEqual({ subject: 'Flow' })
    expect(summarizeToolResult(call({ result: done }))).toBe('drawn')
    expect(modelTextFor(call({ result: done }))).toBe('{"success":true,"shown_to_user":true,"title":"Flow","diagram_type":"flowchart-v2"}')
  })
})
