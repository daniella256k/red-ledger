import type {
  Attachment,
  Conversation,
  Message,
  ProviderName,
  ReplyCost
} from '../../src/types'
import type { ConversationService } from './ConversationService'
import { DEFAULT_MODEL, DEFAULT_PROVIDER, isProviderName } from '../../src/lib/providers'
import { BLOB_ID_PATTERN, isImageMimeType } from '../../src/lib/attachments'
import { parseStoredToolCalls } from '../../src/lib/storedToolCalls'
import { parseReplyCost } from '../../src/lib/cost'
import { sniffImageMimeType, toolResultImages } from '../../src/lib/toolImages'
import { sniffVideoMimeType, toolResultVideo } from '../../src/lib/toolVideos'
import { createHash } from 'crypto'

export type ChatExportFormat = 'markdown' | 'xml'

/**
 * An image a tool call made (a generated picture, a drawing rendered for the
 * model), carried in the file by its stored id so the call's result still
 * points at it after import.
 */
export interface ExportedToolImage {
  blobId: string
  mimeType: string
  dataUrl: string
}

/** Largest tool image taken from a file. */
const MAX_IMPORTED_TOOL_IMAGE_BYTES = 25 * 1024 * 1024
/** Largest generated clip taken from a file. */
const MAX_IMPORTED_TOOL_VIDEO_BYTES = 250 * 1024 * 1024

export interface ImportedConversation {
  conversation: Conversation
  importedMessageCount: number
}

/**
 * Serializes/deserializes conversations to portable formats.
 * Markdown is human-readable: the branch on screen, images named only.
 * XML preserves all message metadata, every branch and the images, for
 * round-trip import.
 */
export class ChatTransferService {
  constructor(private readonly conversations: ConversationService) {}

  // ─── Public API ────────────────────────────────────────────────────────────

  exportConversation(conversationId: string, format: ChatExportFormat): string {
    const conversation = this.conversations.getConversation(conversationId)
    if (!conversation) {
      throw new Error(`Conversation not found: ${conversationId}`)
    }
    if (format === 'markdown') {
      return serializeMarkdown(conversation, this.conversations.listMessages(conversationId))
    }
    const { messages, activeMessageId } = this.conversations.exportMessages(conversationId)
    return serializeXml(conversation, messages, activeMessageId, (message) => this.toolImagesOf(message))
  }

  /** The stored images and clips a message's tool calls made, each once; removed ones are left out. */
  private toolImagesOf(message: Message): ExportedToolImage[] {
    const images = new Map<string, ExportedToolImage>()
    for (const toolCall of parseStoredToolCalls(message.toolCalls) ?? []) {
      const video = toolResultVideo(toolCall)
      const blobIds = [
        ...toolResultImages(toolCall).map(({ image }) => image.blobId),
        ...(video ? [video.blobId] : [])
      ]
      for (const blobId of blobIds) {
        if (images.has(blobId)) continue
        const blob = this.conversations.getAttachmentBlob(blobId)
        if (!blob) continue
        images.set(blobId, {
          blobId,
          mimeType: blob.mimeType,
          dataUrl: `data:${blob.mimeType};base64,${blob.data.toString('base64')}`
        })
      }
    }
    return [...images.values()]
  }

  /**
   * Suggested filename (without extension) derived from the conversation title.
   * Sanitized to be filesystem-safe across Windows/macOS/Linux.
   */
  buildSuggestedFilename(conversationId: string): string {
    const conversation = this.conversations.getConversation(conversationId)
    const rawTitle = conversation?.title?.trim() || 'chat'
    return sanitizeFilename(rawTitle)
  }

  /**
   * The file's workspace folder becomes the chat's (and so the assistant's
   * file access) only if `confirmWorkspace` approves it; otherwise the chat
   * is imported without one.
   */
  async importFromXml(
    xmlSource: string,
    confirmWorkspace?: (workspacePath: string) => Promise<boolean>
  ): Promise<ImportedConversation> {
    const parsed = parseChatXml(xmlSource)
    const fileWorkspace = parsed.conversation.workspacePath
    const workspacePath = fileWorkspace && confirmWorkspace && await confirmWorkspace(fileWorkspace)
      ? fileWorkspace
      : null

    const conversation = this.conversations.createConversation({
      title: parsed.conversation.title,
      model: parsed.conversation.model,
      provider: parsed.conversation.provider,
      isPinned: false,
      workspacePath
    })

    try {
      // Files with message ids (version 2) keep their branches. Older files, and
      // messages whose parent isn't in the file, continue the previous message.
      const importedIds = new Map<string, string>()
      for (const message of parsed.messages) {
        const parentId = message.parentId === undefined
          ? undefined
          : message.parentId === null ? null : importedIds.get(message.parentId)
        const created = this.conversations.createMessage({
          conversationId: conversation.id,
          role: message.role,
          content: message.content,
          attachments: message.attachments,
          thinking: message.thinking,
          toolCalls: message.toolCalls,
          ...(message.cost ? { cost: message.cost } : {}),
          parentId
        })
        if (message.id) importedIds.set(message.id, created.id)
        for (const image of message.toolImages ?? []) {
          this.conversations.storeMessageImage(created.id, image.data, image.mimeType)
        }
      }

      const activeMessageId = parsed.activeMessageId && importedIds.get(parsed.activeMessageId)
      if (activeMessageId) {
        this.conversations.selectBranch(conversation.id, activeMessageId, { exact: true })
      }
    } catch (err) {
      // All or nothing: no half a chat left in the list.
      this.conversations.deleteConversation(conversation.id)
      throw err
    }

    return {
      conversation,
      importedMessageCount: parsed.messages.length
    }
  }
}

// ─── Filename sanitization ───────────────────────────────────────────────────

// eslint-disable-next-line no-control-regex
const INVALID_FILENAME_CHARS = /[\\/:*?"<>|\x00-\x1f]/g
const TRAILING_DOT_OR_SPACE = /[. ]+$/g

function sanitizeFilename(input: string): string {
  let cleaned = input.replace(INVALID_FILENAME_CHARS, '_').trim()
  cleaned = cleaned.replace(TRAILING_DOT_OR_SPACE, '')
  if (cleaned.length === 0) return 'chat'
  if (cleaned.length > 80) cleaned = cleaned.slice(0, 80).trim()
  return cleaned
}

// ─── Markdown serialization ──────────────────────────────────────────────────

function serializeMarkdown(conversation: Conversation, messages: Message[]): string {
  const lines: string[] = []

  lines.push(`# ${conversation.title}`)
  lines.push('')
  lines.push('| Field | Value |')
  lines.push('| --- | --- |')
  lines.push(`| Model | ${escapeMarkdownTableCell(conversation.model)} |`)
  lines.push(`| Provider | ${escapeMarkdownTableCell(conversation.provider)} |`)
  lines.push(`| Created | ${new Date(conversation.createdAt).toISOString()} |`)
  lines.push(`| Updated | ${new Date(conversation.updatedAt).toISOString()} |`)
  if (conversation.workspacePath) {
    lines.push(`| Workspace | ${escapeMarkdownTableCell(conversation.workspacePath)} |`)
  }
  lines.push(`| Messages | ${messages.length} |`)
  lines.push('')

  for (const message of messages) {
    lines.push('---')
    lines.push('')
    lines.push(`## ${roleHeading(message.role)} — ${message.timestamp}`)
    lines.push('')

    if (message.thinking && message.thinking.trim().length > 0) {
      lines.push('<details><summary>Thinking</summary>')
      lines.push('')
      lines.push('```')
      lines.push(message.thinking)
      lines.push('```')
      lines.push('')
      lines.push('</details>')
      lines.push('')
    }

    lines.push(message.content || '_(empty message)_')
    lines.push('')

    if (message.attachments && message.attachments.length > 0) {
      lines.push('### Attachments')
      lines.push('')
      for (const attachment of message.attachments) {
        if (attachment.kind === 'image') {
          lines.push(`- **Image:** ${attachment.name} (${attachment.mimeType})${attachment.removed ? ' — removed to free space' : ''}`)
        } else {
          const content = attachment.content ?? ''
          lines.push(`- **File:** ${attachment.name}`)
          lines.push('')
          lines.push('  ```')
          lines.push(indent(content, '  '))
          lines.push('  ```')
        }
      }
      lines.push('')
    }

    if (message.toolCalls && message.toolCalls.trim().length > 0) {
      lines.push('<details><summary>Tool Calls</summary>')
      lines.push('')
      lines.push('```json')
      lines.push(prettifyJson(message.toolCalls))
      lines.push('```')
      lines.push('')
      lines.push('</details>')
      lines.push('')
    }
  }

  return lines.join('\n')
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function roleHeading(role: Message['role']): string {
  switch (role) {
    case 'user': return 'User'
    case 'assistant': return 'Assistant'
    // A chat's only system messages are compaction summaries.
    case 'system': return 'Summary of earlier messages'
  }
}

function indent(text: string, prefix: string): string {
  return text.split('\n').map((line) => prefix + line).join('\n')
}

function prettifyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

// ─── XML serialization ───────────────────────────────────────────────────────

/** 2 added message ids, parent ids and the active message, so branches survive. */
const XML_VERSION = '2'

function serializeXml(
  conversation: Conversation,
  messages: Message[],
  activeMessageId: string | null,
  toolImagesOf: (message: Message) => ExportedToolImage[] = () => []
): string {
  const lines: string[] = []
  lines.push('<?xml version="1.0" encoding="UTF-8"?>')
  lines.push(`<redLedgerChat version="${XML_VERSION}">`)
  lines.push('  <conversation>')
  lines.push(`    <title>${cdata(conversation.title)}</title>`)
  lines.push(`    <model>${cdata(conversation.model)}</model>`)
  lines.push(`    <provider>${cdata(conversation.provider)}</provider>`)
  lines.push(`    <createdAt>${conversation.createdAt}</createdAt>`)
  lines.push(`    <updatedAt>${conversation.updatedAt}</updatedAt>`)
  if (conversation.workspacePath) {
    lines.push(`    <workspacePath>${cdata(conversation.workspacePath)}</workspacePath>`)
  }
  if (activeMessageId) {
    lines.push(`    <activeMessageId>${cdata(activeMessageId)}</activeMessageId>`)
  }
  lines.push('  </conversation>')
  lines.push('  <messages>')
  for (const message of messages) {
    // A chat's first message (and every edit of it) has no parentId.
    const parentAttr = message.parentId ? ` parentId="${escapeAttr(message.parentId)}"` : ''
    lines.push(`    <message id="${escapeAttr(message.id)}"${parentAttr} role="${escapeAttr(message.role)}" timestamp="${escapeAttr(message.timestamp)}" createdAt="${message.createdAt}">`)
    lines.push(`      <content>${cdata(message.content ?? '')}</content>`)
    if (message.thinking) {
      lines.push(`      <thinking>${cdata(message.thinking)}</thinking>`)
    }
    if (message.toolCalls) {
      lines.push(`      <toolCalls>${cdata(message.toolCalls)}</toolCalls>`)
    }
    if (message.cost) {
      lines.push(`      <cost>${cdata(JSON.stringify(message.cost))}</cost>`)
    }
    if (message.attachments && message.attachments.length > 0) {
      lines.push('      <attachments>')
      for (const attachment of message.attachments) {
        if (attachment.kind === 'image') {
          // A removed image has no bytes left to export.
          if (!attachment.dataUrl) continue
          lines.push(`        <attachment kind="image" name="${escapeAttr(attachment.name)}" mimeType="${escapeAttr(attachment.mimeType)}">`)
          lines.push(`          <dataUrl>${cdata(attachment.dataUrl)}</dataUrl>`)
          lines.push('        </attachment>')
        } else {
          lines.push(`        <attachment kind="text" name="${escapeAttr(attachment.name)}">`)
          lines.push(`          <content>${cdata(attachment.content)}</content>`)
          lines.push('        </attachment>')
        }
      }
      lines.push('      </attachments>')
    }
    // Images its tool calls made; their results name them by blobId.
    const toolImages = message.toolCalls ? toolImagesOf(message) : []
    if (toolImages.length > 0) {
      lines.push('      <toolImages>')
      for (const image of toolImages) {
        lines.push(`        <toolImage blobId="${escapeAttr(image.blobId)}" mimeType="${escapeAttr(image.mimeType)}">${cdata(image.dataUrl)}</toolImage>`)
      }
      lines.push('      </toolImages>')
    }
    lines.push('    </message>')
  }
  lines.push('  </messages>')
  lines.push('</redLedgerChat>')
  return lines.join('\n')
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function cdata(value: string): string {
  // CDATA blocks cannot contain ']]>'. Split + rejoin to keep payload intact.
  const safe = value.replace(/]]>/g, ']]]]><![CDATA[>')
  return `<![CDATA[${safe}]]>`
}

// ─── XML parsing ─────────────────────────────────────────────────────────────

interface ParsedChat {
  conversation: {
    title: string
    model: string
    provider: ProviderName
    workspacePath: string | null
  }
  /** The exported chat's id of the message it was showing (version 2). */
  activeMessageId: string | null
  messages: Array<{
    /** The exported chat's id for the message (version 2). */
    id?: string
    /** Version 2: the exported id of the parent, or null for a first message. Version 1: left out. */
    parentId?: string | null
    role: Message['role']
    content: string
    thinking?: string
    toolCalls?: string
    /** What the reply cost (version 2 files from 1.11 on). */
    cost?: ReplyCost
    attachments?: Attachment[]
    /** Images its tool calls made, checked against their blobId. */
    toolImages?: Array<{ data: Buffer; mimeType: string }>
  }>
}

interface XmlNode {
  tag: string
  attrs: Record<string, string>
  /** Text content. CDATA contents are preserved verbatim (no trimming). */
  text: string
  children: XmlNode[]
}

function parseChatXml(source: string): ParsedChat {
  const root = parseXml(source)
  if (root.tag !== 'redLedgerChat') {
    throw new Error(`Unexpected root element: <${root.tag}>. Expected <redLedgerChat>.`)
  }

  const conversationNode = findChild(root, 'conversation')
  if (!conversationNode) {
    throw new Error('Missing <conversation> element')
  }

  const title = textOf(findChild(conversationNode, 'title'))?.trim() || 'Imported Chat'
  const model = textOf(findChild(conversationNode, 'model'))?.trim() || DEFAULT_MODEL
  const providerRaw = textOf(findChild(conversationNode, 'provider'))?.trim() || DEFAULT_PROVIDER
  const provider: ProviderName = isProviderName(providerRaw)
    ? providerRaw
    : DEFAULT_PROVIDER
  const workspacePathRaw = textOf(findChild(conversationNode, 'workspacePath'))
  const workspacePath = workspacePathRaw && workspacePathRaw.trim().length > 0
    ? workspacePathRaw.trim()
    : null

  const messagesNode = findChild(root, 'messages')
  const messageNodes = messagesNode ? findChildren(messagesNode, 'message') : []

  const messages = messageNodes.map((node) => parseMessageNode(node))
  const activeMessageId = textOf(findChild(conversationNode, 'activeMessageId'))?.trim() || null

  return {
    conversation: { title, model, provider, workspacePath },
    activeMessageId,
    messages
  }
}

function parseMessageNode(node: XmlNode): ParsedChat['messages'][number] {
  // Version 2 files give every message an id; only those carry a tree.
  const id = node.attrs.id?.trim() || undefined
  const tree = id ? { id, parentId: node.attrs.parentId?.trim() || null } : {}
  const roleRaw = node.attrs.role
  if (roleRaw !== 'user' && roleRaw !== 'assistant' && roleRaw !== 'system') {
    throw new Error(`Invalid message role: ${roleRaw}`)
  }

  const content = textOf(findChild(node, 'content')) ?? ''
  const thinking = textOf(findChild(node, 'thinking'))
  const toolCalls = textOf(findChild(node, 'toolCalls'))
  const cost = parseReplyCost(textOf(findChild(node, 'cost')))

  const attachmentsNode = findChild(node, 'attachments')
  const attachments = attachmentsNode
    ? findChildren(attachmentsNode, 'attachment')
        .map(parseAttachmentNode)
        .filter((a): a is Attachment => a !== null)
    : undefined

  const toolImagesNode = toolCalls ? findChild(node, 'toolImages') : undefined
  const toolImages = toolImagesNode
    ? findChildren(toolImagesNode, 'toolImage')
        .map(parseToolImageNode)
        .filter((image): image is { data: Buffer; mimeType: string } => image !== null)
    : []

  return {
    ...tree,
    role: roleRaw,
    content,
    ...(toolImages.length > 0 ? { toolImages } : {}),
    thinking: thinking && thinking.length > 0 ? thinking : undefined,
    toolCalls: toolCalls && toolCalls.length > 0 ? toolCalls : undefined,
    ...(cost ? { cost } : {}),
    attachments: attachments && attachments.length > 0 ? attachments : undefined
  }
}

function parseAttachmentNode(node: XmlNode): Attachment | null {
  const name = node.attrs.name?.trim()
  if (!name) return null

  const kind = node.attrs.kind === 'image' ? 'image' : 'text'

  if (kind === 'image') {
    const mimeRaw = node.attrs.mimeType
    if (!isImageMimeType(mimeRaw)) return null
    const dataUrl = textOf(findChild(node, 'dataUrl'))
    if (!dataUrl) return null
    return {
      kind: 'image',
      name,
      mimeType: mimeRaw,
      dataUrl
    }
  }

  const content = textOf(findChild(node, 'content')) ?? ''
  return {
    kind: 'text',
    name,
    content
  }
}

/**
 * A tool image (or generated clip) from the file, kept only when its bytes
 * are an image or video and hash to the id the tool results use (so they
 * point at exactly this picture).
 */
function parseToolImageNode(node: XmlNode): { data: Buffer; mimeType: string } | null {
  const blobId = node.attrs.blobId?.trim() ?? ''
  if (!BLOB_ID_PATTERN.test(blobId)) return null
  const match = /^data:[^;,]+;base64,(.*)$/s.exec(node.text.trim())
  if (!match) return null
  const data = Buffer.from(match[1], 'base64')
  if (data.length === 0) return null
  const imageType = sniffImageMimeType(data)
  const mimeType = imageType ?? sniffVideoMimeType(data)
  if (!mimeType) return null
  if (data.length > (imageType ? MAX_IMPORTED_TOOL_IMAGE_BYTES : MAX_IMPORTED_TOOL_VIDEO_BYTES)) return null
  if (createHash('sha256').update(data).digest('hex') !== blobId) return null
  return { data, mimeType }
}

function findChild(node: XmlNode, tag: string): XmlNode | undefined {
  return node.children.find((c) => c.tag === tag)
}

function findChildren(node: XmlNode, tag: string): XmlNode[] {
  return node.children.filter((c) => c.tag === tag)
}

function textOf(node: XmlNode | undefined): string | undefined {
  if (!node) return undefined
  return node.text
}

// ─── Tiny XML parser ─────────────────────────────────────────────────────────
// Tailored to the format we emit above. Handles: XML declaration, comments,
// CDATA sections, self-closing tags, attributes, nested elements, basic entity
// decoding. Not a general-purpose XML parser.

function parseXml(source: string): XmlNode {
  let i = skipWhitespace(source, 0)

  if (source.startsWith('<?xml', i)) {
    const end = source.indexOf('?>', i)
    if (end === -1) throw new Error('Unterminated XML declaration')
    i = skipWhitespace(source, end + 2)
  }

  i = skipCommentsAndWhitespace(source, i)
  const result = parseElement(source, i)
  return result.node
}

function parseElement(source: string, start: number): { node: XmlNode; next: number } {
  if (source[start] !== '<') {
    throw new Error(`Expected '<' at position ${start}`)
  }

  let i = start + 1
  const tagEnd = findTagEnd(source, i)
  const headerRaw = source.slice(i, tagEnd)

  let header = headerRaw
  let selfClosing = false
  if (header.endsWith('/')) {
    selfClosing = true
    header = header.slice(0, -1).trimEnd()
  }

  const { tag, attrs } = parseTagHeader(header)
  i = tagEnd + 1

  if (selfClosing) {
    return { node: { tag, attrs, text: '', children: [] }, next: i }
  }

  const children: XmlNode[] = []
  let cdataBuf = ''
  let plainBuf = ''
  let sawCdata = false

  while (i < source.length) {
    const lt = source.indexOf('<', i)
    if (lt === -1) {
      throw new Error(`Unterminated element <${tag}>`)
    }

    if (lt > i) {
      plainBuf += decodeEntities(source.slice(i, lt))
    }

    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9)
      if (end === -1) throw new Error('Unterminated CDATA section')
      cdataBuf += source.slice(lt + 9, end)
      sawCdata = true
      i = end + 3
      continue
    }

    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4)
      if (end === -1) throw new Error('Unterminated comment')
      i = end + 3
      continue
    }

    if (source[lt + 1] === '/') {
      const closeEnd = source.indexOf('>', lt + 2)
      if (closeEnd === -1) throw new Error(`Unterminated closing tag for <${tag}>`)
      const closingTag = source.slice(lt + 2, closeEnd).trim()
      if (closingTag !== tag) {
        throw new Error(`Mismatched closing tag: expected </${tag}>, got </${closingTag}>`)
      }
      // Prefer CDATA content (preserved verbatim) over loose text between tags,
      // which is usually just pretty-printing whitespace.
      const text = sawCdata ? cdataBuf : plainBuf.trim()
      return {
        node: { tag, attrs, text, children },
        next: closeEnd + 1
      }
    }

    const child = parseElement(source, lt)
    children.push(child.node)
    i = child.next
  }

  throw new Error(`Unterminated element <${tag}>`)
}

function findTagEnd(source: string, from: number): number {
  let inQuote: '"' | "'" | null = null
  for (let i = from; i < source.length; i++) {
    const ch = source[i]
    if (inQuote) {
      if (ch === inQuote) inQuote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch
      continue
    }
    if (ch === '>') return i
  }
  throw new Error('Unterminated tag')
}

function parseTagHeader(header: string): { tag: string; attrs: Record<string, string> } {
  const trimmed = header.trim()
  let i = 0
  while (i < trimmed.length && !/\s/.test(trimmed[i])) i++
  const tag = trimmed.slice(0, i)
  const rest = trimmed.slice(i).trim()
  const attrs = parseAttributes(rest)
  return { tag, attrs }
}

function parseAttributes(input: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  let i = 0
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++
    if (i >= input.length) break

    const nameStart = i
    while (i < input.length && input[i] !== '=' && !/\s/.test(input[i])) i++
    const name = input.slice(nameStart, i)
    if (!name) break

    while (i < input.length && /\s/.test(input[i])) i++
    if (input[i] !== '=') {
      attrs[name] = ''
      continue
    }
    i++
    while (i < input.length && /\s/.test(input[i])) i++

    const quote = input[i]
    if (quote !== '"' && quote !== "'") {
      throw new Error(`Expected quoted attribute value for '${name}'`)
    }
    i++
    const valueStart = i
    while (i < input.length && input[i] !== quote) i++
    if (i >= input.length) throw new Error(`Unterminated attribute value for '${name}'`)
    attrs[name] = decodeEntities(input.slice(valueStart, i))
    i++
  }
  return attrs
}

function decodeEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function skipWhitespace(source: string, from: number): number {
  let i = from
  while (i < source.length && /\s/.test(source[i])) i++
  return i
}

function skipCommentsAndWhitespace(source: string, from: number): number {
  let i = skipWhitespace(source, from)
  while (source.startsWith('<!--', i)) {
    const end = source.indexOf('-->', i + 4)
    if (end === -1) throw new Error('Unterminated comment')
    i = skipWhitespace(source, end + 3)
  }
  return i
}
