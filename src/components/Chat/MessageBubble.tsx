import { useMemo, useState, useRef, useEffect, useCallback, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronRight, ChevronUp, FoldVertical, Paperclip } from 'lucide-react'
import type { Attachment, ImageAttachment, MediaAttachment, Message, ToolCall } from '@/types'
import { ToolCallBurst } from './ToolCallBurst'
import { SvgFigure } from './SvgFigure'
import { ImageFigure } from './ImageFigure'
import { isMediaAttachment, mediaSrc } from '@/lib/attachments'
import { svgDrawingOf, type SvgDrawing } from '@/lib/svgDrawing'
import { generatedImageOf, type GeneratedImage } from '@/lib/toolImages'
import { generatedVideoOf, type GeneratedVideo } from '@/lib/toolVideos'
import { VideoFigure } from './VideoFigure'
import { burstSummaryText, groupToolRuns } from '@/lib/toolDisplay'
import { copyCodeOnClick, renderCodeBlock, renderMarkdown, splitFencedCode } from '@/lib/markdown'
import { grammarLoadVersion, subscribeGrammarLoads } from '@/lib/codeHighlight'
import {
  MessageActionsBar,
  useCopyAction,
  deleteVersionAction,
  editAction,
  forkAction,
  retryAction,
  undoFilesAction,
  type BranchPagerProps,
  type MessageAction
} from './MessageActions'

interface MessageBubbleProps {
  message: Message
  isStreaming?: boolean
  isReceivingThinking?: boolean
  /** If provided, a retry button is shown in the action bar. */
  onRetry?: () => void
  /** If provided on a user message, shows an edit button. */
  onEdit?: (content: string) => Promise<void> | void
  /** If provided on assistant messages, shows a fork button. */
  onFork?: () => void
  /** If provided, the message has other versions: shows the version switcher. */
  branch?: BranchPagerProps
  /** If provided, shows a button that deletes this version. */
  onDeleteVersion?: () => void
  /** If provided on an assistant message, shows a button that undoes its workspace file changes. */
  onUndoFiles?: () => void
}

/** A renderable segment: either a block of text or a tool call. */
type Segment =
  | { kind: 'text'; text: string; html: string }
  | { kind: 'tool'; toolCall: ToolCall }

/**
 * What the reply shows: text blocks, runs of consecutive tool calls as one
 * burst, and each draw_svg or draw_mermaid drawing as a figure of its own.
 */
type DisplaySegment =
  | Extract<Segment, { kind: 'text' }>
  | { kind: 'tools'; toolCalls: ToolCall[] }
  | { kind: 'drawing'; toolCall: ToolCall; drawing: SvgDrawing }
  | { kind: 'image'; toolCall: ToolCall; image: GeneratedImage }
  | { kind: 'video'; toolCall: ToolCall; video: GeneratedVideo }

type CollapsedPreviewBlock =
  | { kind: 'text'; content: string }
  | { kind: 'tool'; content: string }

const COPY_MESSAGE_SEPARATOR = '\n\n'
const ASSISTANT_COLLAPSE_MIN_CHARS = 500
const ASSISTANT_COLLAPSE_PREVIEW_CHARS = 180
const ASSISTANT_COLLAPSE_PREVIEW_MAX_BLOCKS = 3

/** An attached image or recording, or a note in its place once it was removed to free space. */
function AttachmentMedia({ media }: { media: MediaAttachment }) {
  const [failed, setFailed] = useState(false)
  const src = mediaSrc(media)
  const isAudio = media.kind === 'audio'
  if (!src || (isAudio && failed)) {
    return (
      <p className="m-0 text-xs text-soft-charcoal/50">
        {src ? "This recording can't be played here." : `${isAudio ? 'Audio' : 'Image'} removed to free space.`}
      </p>
    )
  }
  if (isAudio) {
    return <audio src={src} controls preload="metadata" aria-label={media.name} onError={() => setFailed(true)} className="block h-10 w-72 max-w-full" />
  }

  return (
    <img
      src={src}
      alt={media.name}
      title={media.name}
      className="message-photo"
    />
  )
}

/**
 * Build an interleaved list of text segments and tool call cards.
 *
 * Each ToolCall may carry a `contentOffset` indicating where in the full
 * `content` string the tool call was initiated. We split the text at those
 * boundaries so tool calls appear *between* the prose they interrupted.
 *
 * Backward-compatible: tool calls without `contentOffset` are grouped at the top.
 */
function buildSegments(content: string, toolCalls: ToolCall[], streaming: boolean): Segment[] {
  // While a reply streams, only its last text can hold an unclosed code block.
  const renderLast = (text: string) => renderMarkdown(text, { streaming })

  if (toolCalls.length === 0) {
    // No tool calls — just one text block
    if (!content) return []
    const html = renderLast(content)
    return [{ kind: 'text', text: content, html }]
  }

  // Separate tool calls with offsets from legacy ones (no offset)
  const withOffset = toolCalls.filter((tc) => tc.contentOffset !== undefined)
  const legacy = toolCalls.filter((tc) => tc.contentOffset === undefined)

  // If none have offsets, fall back to old behavior: all tool calls then text
  if (withOffset.length === 0) {
    const segments: Segment[] = legacy.map((tc) => ({ kind: 'tool', toolCall: tc }))
    if (content) {
      const html = renderLast(content)
      segments.push({ kind: 'text', text: content, html })
    }
    return segments
  }

  // Sort by offset
  const sorted = [...withOffset].sort((a, b) => a.contentOffset! - b.contentOffset!)

  const segments: Segment[] = []

  // Legacy tool calls first (if any)
  for (const tc of legacy) {
    segments.push({ kind: 'tool', toolCall: tc })
  }

  let cursor = 0
  for (const tc of sorted) {
    const offset = tc.contentOffset!
    // Text before this tool call
    if (offset > cursor) {
      const slice = content.slice(cursor, offset)
      if (slice.trim()) {
        const html = renderMarkdown(slice)
        segments.push({ kind: 'text', text: slice, html })
      }
    }
    segments.push({ kind: 'tool', toolCall: tc })
    cursor = offset
  }

  // Remaining text after the last tool call
  if (cursor < content.length) {
    const slice = content.slice(cursor)
    if (slice.trim()) {
      const html = renderLast(slice)
      segments.push({ kind: 'text', text: slice, html })
    }
  }

  return segments
}

function groupSegments(segments: Segment[]): DisplaySegment[] {
  // A drawing is content, not a step: it stays out of the bursts around it.
  // So is a generated image or clip, once its call has finished. A drawing
  // call that failed (or a draw_mermaid call still rendering) has no drawing
  // and shows as an ordinary call.
  const isFigure = (toolCall: ToolCall) =>
    !!svgDrawingOf(toolCall) || !!generatedImageOf(toolCall) || !!generatedVideoOf(toolCall)
  return groupToolRuns(segments, (seg) => (seg.kind === 'tool' && !isFigure(seg.toolCall) ? seg.toolCall : undefined))
    .map((item): DisplaySegment => {
      if (Array.isArray(item)) return { kind: 'tools', toolCalls: item }
      if (item.kind === 'tool') {
        const image = generatedImageOf(item.toolCall)
        if (image) return { kind: 'image', toolCall: item.toolCall, image }
        const video = generatedVideoOf(item.toolCall)
        if (video) return { kind: 'video', toolCall: item.toolCall, video }
        return { kind: 'drawing', toolCall: item.toolCall, drawing: svgDrawingOf(item.toolCall)! }
      }
      return item
    })
}

function truncateCollapsedBlock(text: string): string {
  if (text.length <= ASSISTANT_COLLAPSE_PREVIEW_CHARS) return text
  return `${text.slice(0, ASSISTANT_COLLAPSE_PREVIEW_CHARS).trimEnd()}...`
}

export function MessageBubble({
  message,
  isStreaming,
  isReceivingThinking,
  onRetry,
  onEdit,
  onFork,
  branch,
  onDeleteVersion,
  onUndoFiles
}: MessageBubbleProps) {
  const [isEditing, setIsEditing] = useState(false)
  const [editingText, setEditingText] = useState('')
  const [isSubmittingEdit, setIsSubmittingEdit] = useState(false)
  const [isCollapsed, setIsCollapsed] = useState(false)
  const [isCollapseToggleHovered, setIsCollapseToggleHovered] = useState(false)
  const editTextareaRef = useRef<HTMLTextAreaElement>(null)
  // A code block in a grammar still loading renders plain; render again once it has.
  const grammarVersion = useSyncExternalStore(subscribeGrammarLoads, grammarLoadVersion)

  // Parse tool calls from JSON string if present
  const toolCalls = useMemo<ToolCall[]>(() => {
    if (!message.toolCalls) return []
    try {
      return JSON.parse(message.toolCalls)
    } catch {
      return []
    }
  }, [message.toolCalls])

  const userParts = useMemo(() => {
    if (message.role !== 'user') return null
    return {
      text: message.content,
      textParts: splitFencedCode(message.content),
      attachments: message.attachments ?? []
    }
  }, [message.attachments, message.content, message.role])

  const segments = useMemo(
    () => groupSegments(buildSegments(message.content, toolCalls, !!isStreaming)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- grammarVersion: a lazy grammar loaded, so its blocks can now be highlighted
    [message.content, toolCalls, isStreaming, grammarVersion]
  )

  const assistantCopyText = useMemo(() => {
    if (message.role !== 'assistant') return message.content

    const textSegments = segments
      .filter((seg): seg is Extract<DisplaySegment, { kind: 'text' }> => seg.kind === 'text')
      .map((seg) => seg.text.trim())
      .filter(Boolean)

    if (textSegments.length <= 1) return message.content
    return textSegments.join(COPY_MESSAGE_SEPARATOR)
  }, [message.content, message.role, segments])

  const assistantCollapseBlocks = useMemo(() => {
    if (message.role !== 'assistant') return [] as CollapsedPreviewBlock[]

    const blocks: CollapsedPreviewBlock[] = []
    for (const seg of segments) {
      if (seg.kind === 'tools') {
        blocks.push({ kind: 'tool', content: `[Tools] ${burstSummaryText(seg.toolCalls)}` })
        continue
      }
      if (seg.kind === 'drawing') {
        blocks.push({ kind: 'tool', content: `[Drawing] ${seg.drawing.title}` })
        continue
      }
      if (seg.kind === 'video') {
        blocks.push({ kind: 'tool', content: `[Video] ${seg.video.title}` })
        continue
      }
      if (seg.kind === 'image') {
        blocks.push({ kind: 'tool', content: `[Image] ${seg.image.title}` })
        continue
      }

      const normalizedText = seg.text.trim()
      if (normalizedText) {
        blocks.push({ kind: 'text', content: normalizedText })
      }
    }

    return blocks
  }, [message.role, segments])

  const assistantCollapseSourceText = useMemo(
    () => assistantCollapseBlocks.map((block) => block.content).join(COPY_MESSAGE_SEPARATOR).trim(),
    [assistantCollapseBlocks]
  )

  const canCollapseAssistantMessage = message.role === 'assistant'
    && !isStreaming
    && assistantCollapseSourceText.length > ASSISTANT_COLLAPSE_MIN_CHARS

  const assistantCollapsedPreviewBlocks = useMemo(() => {
    if (assistantCollapseBlocks.length === 0) return [] as CollapsedPreviewBlock[]

    const previewBlocks = assistantCollapseBlocks
      .slice(0, ASSISTANT_COLLAPSE_PREVIEW_MAX_BLOCKS)
      .map((block) => ({
        ...block,
        content: truncateCollapsedBlock(block.content)
      }))

    if (assistantCollapseBlocks.length > ASSISTANT_COLLAPSE_PREVIEW_MAX_BLOCKS) {
      previewBlocks.push({ kind: 'text', content: '...' })
    }

    return previewBlocks
  }, [assistantCollapseBlocks])

  const showCollapsedAssistantMessage = canCollapseAssistantMessage && isCollapsed

  // A message that can no longer collapse (e.g. it is streaming again) drops its collapse state.
  if (!canCollapseAssistantMessage && (isCollapsed || isCollapseToggleHovered)) {
    setIsCollapsed(false)
    setIsCollapseToggleHovered(false)
  }

  // ─── Actions ───────────────────────────────────────────────────────────────

  // Copy action: for user messages copy the user text only; for assistant separate text blocks.
  const copyText = message.role === 'user'
    ? (userParts?.text || '')
    : assistantCopyText
  const copyAction = useCopyAction(copyText)

  const openEditMode = useCallback(() => {
    if (!onEdit || message.role !== 'user') return
    setEditingText(userParts?.text || '')
    setIsEditing(true)
  }, [onEdit, message.role, userParts])

  const syncEditTextareaHeight = useCallback(() => {
    const textarea = editTextareaRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`
  }, [])

  const closeEditMode = useCallback(() => {
    if (isSubmittingEdit) return
    setIsEditing(false)
    setEditingText(userParts?.text || '')
  }, [isSubmittingEdit, userParts])

  const handleEditInput = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setEditingText(e.target.value)
    const textarea = editTextareaRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    textarea.style.height = `${Math.min(textarea.scrollHeight, 220)}px`
  }, [])

  const handleEditSubmit = useCallback(async () => {
    if (!onEdit || message.role !== 'user' || isSubmittingEdit) return

    const nextContent = editingText.trim()
    const hasAttachments = Boolean(userParts?.attachments.length)
    if (!nextContent && !hasAttachments) return

    setIsSubmittingEdit(true)
    try {
      await onEdit(nextContent)
      setIsEditing(false)
    } finally {
      setIsSubmittingEdit(false)
    }
  }, [onEdit, message.role, isSubmittingEdit, editingText, userParts])

  const handleEditKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return
    e.preventDefault()
    void handleEditSubmit()
  }, [handleEditSubmit])

  useEffect(() => {
    if (!isEditing) return
    syncEditTextareaHeight()
    const textarea = editTextareaRef.current
    if (!textarea) return
    textarea.focus()
    const cursor = textarea.value.length
    textarea.setSelectionRange(cursor, cursor)
  }, [isEditing, syncEditTextareaHeight])

  const actions = useMemo<MessageAction[]>(() => {
    // Don't show actions during streaming or for system messages
    if (isStreaming || message.role === 'system' || isEditing) return []

    // Left to right: destructive actions first (delete outermost, then undo),
    // everyday ones last, with copy, the most used, at the end. A slip on copy
    // never lands on something that deletes or reverts.
    const list: MessageAction[] = []
    if (onDeleteVersion) list.push(deleteVersionAction(onDeleteVersion))
    if (message.role === 'assistant' && onUndoFiles) list.push(undoFilesAction(onUndoFiles))
    if (onRetry) list.push(retryAction(onRetry))
    if (message.role === 'user' && onEdit) list.push(editAction(openEditMode))
    if (message.role === 'assistant' && onFork) list.push(forkAction(onFork))
    list.push(copyAction)
    return list
  }, [copyAction, onRetry, onEdit, onFork, onUndoFiles, onDeleteVersion, isStreaming, isEditing, message.role, openEditMode])

  // ─── Assistant Message ─────────────────────────────────────────────────────

  const align = message.role === 'user' ? 'right' : 'left'
  const hasThinking = Boolean(message.thinking?.trim())

  // A 'system' message in a chat is a compaction summary: the messages above
  // it stay on screen, but requests send the summary in their place.
  if (message.role === 'system') {
    return (
      <div className="message-row">
        <details className="group/summary border-y border-weathered/70 py-2">
          <summary className="flex items-center gap-2 cursor-pointer select-none list-none text-xs text-soft-charcoal/50 hover:text-soft-charcoal [&::-webkit-details-marker]:hidden">
            <FoldVertical size={12} className="shrink-0" />
            <span>Chat compacted here. Replies from now on see this summary in place of the messages above.</span>
            <ChevronRight size={12} className="shrink-0 group-open/summary:rotate-90 transition-transform" />
          </summary>
          <div
            className="rendered-markdown prose prose-sm max-w-none mt-2 text-soft-charcoal/80"
            onClick={copyCodeOnClick}
            dangerouslySetInnerHTML={{ __html: renderMarkdown(message.content) }}
          />
        </details>
      </div>
    )
  }

  // ─── User Message ──────────────────────────────────────────────────────────

  if (message.role === 'user') {
    const { text, textParts, attachments } = userParts!
    // Photos are shown; every other file is a name to open.
    const photos = attachments.filter((a): a is ImageAttachment => a.kind === 'image')
    const files = attachments.filter((a): a is Exclude<Attachment, ImageAttachment> => a.kind !== 'image')
    const hasText = isEditing || Boolean(text && text !== '(see attached files)')
    return (
      <div className="message-row group flex flex-col items-end">
        <div className={`message-bubble user ${isEditing ? 'is-editing' : ''}`}>
          {isEditing ? (
            <>
              <textarea
                ref={editTextareaRef}
                value={editingText}
                onChange={handleEditInput}
                onKeyDown={handleEditKeyDown}
                disabled={isSubmittingEdit}
                rows={3}
                className="textarea w-full bg-base-100/70 text-sm resize-none min-h-[84px] max-h-[220px] leading-relaxed focus:outline-hidden focus:border-weathered"
              />
              <div className="mt-2 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={closeEditMode}
                  disabled={isSubmittingEdit}
                  className="message-edit-button btn btn-outline border-soft-charcoal/25"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => { void handleEditSubmit() }}
                  disabled={isSubmittingEdit || (!editingText.trim() && attachments.length === 0)}
                  className="message-edit-button btn btn-primary"
                >
                  {isSubmittingEdit ? 'Resending...' : 'Resend'}
                </button>
              </div>
            </>
          ) : (
            text && text !== '(see attached files)' && (
              <div className="flex flex-col gap-2" onClick={copyCodeOnClick}>
                {textParts.map((part, i) => (part.kind === 'code'
                  ? (
                    <div
                      key={i}
                      className="prose prose-sm max-w-none"
                      dangerouslySetInnerHTML={{ __html: renderCodeBlock(part.text, part.lang) }}
                    />
                  )
                  : <pre key={i} className="whitespace-pre-wrap font-sans text-sm m-0">{part.text}</pre>))}
              </div>
            )
          )}
          {photos.length > 0 && (
            <div className={`flex flex-wrap gap-2 ${photos.length > 1 ? 'is-several' : ''} ${hasText ? 'mt-2' : ''}`}>
              {photos.map((photo, i) => <AttachmentMedia key={i} media={photo} />)}
            </div>
          )}
          {files.length > 0 && (
            <div className={`flex flex-col gap-1 ${hasText || photos.length > 0 ? 'mt-2' : ''}`}>
              {files.map((a, i) => (
                <details key={i} className="group/attach">
                  <summary className="inline-flex items-center gap-1.5 cursor-pointer text-xs text-soft-charcoal/60 hover:text-soft-charcoal select-none list-none [&::-webkit-details-marker]:hidden">
                    <Paperclip size={11} className="shrink-0" />
                    <span>{a.name}</span>
                    <span className="text-[10px] opacity-50 group-open/attach:rotate-90 transition-transform">&#9654;</span>
                  </summary>
                  {isMediaAttachment(a) ? (
                    <div className="mt-1 p-2 bg-base-200/60 rounded-sm max-w-[320px]">
                      <AttachmentMedia media={a} />
                    </div>
                  ) : (
                    <pre className="whitespace-pre-wrap font-mono text-xs mt-1 p-2 bg-base-200/60 rounded-sm max-h-[200px] overflow-y-auto m-0">{a.content}</pre>
                  )}
                </details>
              ))}
            </div>
          )}
        </div>
        <MessageActionsBar actions={actions} align={align} branch={isEditing ? undefined : branch} />
      </div>
    )
  }

  // Determine if the last segment is a text segment (for streaming cursor placement)
  const lastSegment = segments[segments.length - 1]
  const lastSegmentIsText = lastSegment?.kind === 'text'

  return (
    <div className="message-row group flex flex-col gap-2 items-start">
      {/* The reply and its action bar share a width, so the bar (and its cost) ends where the reply does. */}
      <div className="assistant-reply-column">
        <div className="assistant-message-shell">
          {showCollapsedAssistantMessage ? (
            <div className="message-bubble assistant assistant-collapsed-preview">
              <div className="assistant-collapsed-content">
                {assistantCollapsedPreviewBlocks.map((block, index) => {
                  const previousKind = index > 0 ? assistantCollapsedPreviewBlocks[index - 1].kind : null

                  if (block.kind === 'tool') {
                    const toolSpacingClass = index === 0
                      ? ''
                      : previousKind === 'tool'
                        ? 'mt-0'
                        : 'mt-1.5'

                    return (
                      <p
                        key={`collapsed-tool-${index}`}
                        className={`assistant-collapsed-tool ${toolSpacingClass}`}
                      >
                        {block.content}
                      </p>
                    )
                  }

                  const textSpacingClass = index === 0
                    ? ''
                    : previousKind === 'text'
                      ? 'mt-3'
                      : 'mt-1.5'

                  return (
                    <pre
                      key={`collapsed-text-${index}`}
                      className={`assistant-collapsed-text ${textSpacingClass}`}
                    >
                      {block.content}
                    </pre>
                  )
                })}
              </div>
            </div>
          ) : (
            <>
              {hasThinking && (
                <details className="border border-weathered rounded-card bg-base-100 overflow-hidden group/thinking">
                  <summary className="inline-flex items-center gap-1.5 cursor-pointer px-3 py-2 text-xs text-soft-charcoal/70 hover:text-soft-charcoal select-none list-none [&::-webkit-details-marker]:hidden">
                    <span className="font-medium uppercase tracking-wide">Reasoning Trace</span>
                    <span className="text-[10px] opacity-50 group-open/thinking:rotate-90 transition-transform">&#9654;</span>
                  </summary>
                  <pre className="m-0 border-t border-weathered bg-base-200/40 px-3 py-2 text-xs font-mono whitespace-pre-wrap max-h-[260px] overflow-y-auto">
                    {message.thinking}
                  </pre>
                </details>
              )}

              {segments.map((seg, i) => {
                if (seg.kind === 'tools') {
                  return <ToolCallBurst key={seg.toolCalls[0].id || `tools-${i}`} toolCalls={seg.toolCalls} />
                }
                if (seg.kind === 'drawing') {
                  return <SvgFigure key={seg.toolCall.id || `drawing-${i}`} drawing={seg.drawing} toolCall={seg.toolCall} />
                }
                if (seg.kind === 'video') {
                  return <VideoFigure key={seg.toolCall.id || `video-${i}`} video={seg.video} toolCall={seg.toolCall} />
                }
                if (seg.kind === 'image') {
                  return <ImageFigure key={seg.toolCall.id || `image-${i}`} image={seg.image} toolCall={seg.toolCall} />
                }

                // Text segment
                const isLastTextSegment = i === segments.length - 1 && seg.kind === 'text'
                return (
                  <div
                    key={`text-${i}`}
                    className="message-bubble assistant"
                  >
                    <div
                      className="rendered-markdown prose prose-sm max-w-none"
                      onClick={copyCodeOnClick}
                      dangerouslySetInnerHTML={{ __html: seg.html }}
                    />
                    {/* Streaming activity indicator - only on the very last text segment */}
                    {isStreaming && isLastTextSegment && (
                      <span className="inline-flex items-center">
                        {isReceivingThinking
                          ? <span className="thinking-inline-indicator ml-0">thinking...</span>
                          : <span className="streaming-cursor" />}
                      </span>
                    )}
                  </div>
                )
              })}

              {/* If streaming and the last segment is a tool call (text hasn't resumed yet),
                  show an activity indicator in a minimal bubble so the user sees activity */}
              {isStreaming && !lastSegmentIsText && segments.length > 0 && (
                <div className="message-bubble assistant">
                  <span className="inline-flex items-center">
                    {isReceivingThinking
                      ? <span className="thinking-inline-indicator ml-0">thinking...</span>
                      : <span className="streaming-cursor" />}
                  </span>
                </div>
              )}

              {/* If streaming but no segments yet (very start), show activity indicator */}
              {isStreaming && segments.length === 0 && (
                <div className="message-bubble assistant">
                  <span className="inline-flex items-center">
                    {isReceivingThinking
                      ? <span className="thinking-inline-indicator ml-0">thinking...</span>
                      : <span className="streaming-cursor" />}
                  </span>
                </div>
              )}

              {/* A finished reply with only reasoning or tool calls; its saved text is empty. */}
              {!isStreaming && !message.content.trim() && !segments.some((seg) => seg.kind === 'drawing' || seg.kind === 'image' || seg.kind === 'video') && (
                <div className="message-bubble assistant">
                  <span className="text-xs italic text-soft-charcoal/50">No text response</span>
                </div>
              )}
            </>
          )}

          {canCollapseAssistantMessage && (
            <div className="assistant-collapse-anchor">
              <button
                type="button"
                className={`message-collapse-toggle ${isCollapseToggleHovered ? 'is-hovered' : ''}`}
                data-collapsed={isCollapsed ? 'true' : 'false'}
                onPointerEnter={() => setIsCollapseToggleHovered(true)}
                onPointerLeave={() => setIsCollapseToggleHovered(false)}
                onPointerCancel={() => setIsCollapseToggleHovered(false)}
                onBlur={() => setIsCollapseToggleHovered(false)}
                onClick={(e) => {
                  setIsCollapsed((prev) => !prev)
                  setIsCollapseToggleHovered(false)
                  // Pointer clicks keep focus on the button, which can leave the
                  // hover-only control visually "stuck" after mouse-out.
                  if (e.detail > 0) {
                    e.currentTarget.blur()
                  }
                }}
                aria-label={isCollapsed ? 'Expand assistant message' : 'Collapse assistant message'}
                aria-expanded={!isCollapsed}
                title={isCollapsed ? 'Expand message' : 'Collapse message'}
              >
                {isCollapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
              </button>
            </div>
          )}
        </div>

        <MessageActionsBar
          actions={actions}
          align={align}
          branch={isEditing ? undefined : branch}
          cost={isStreaming ? undefined : message.cost}
        />
      </div>
    </div>
  )
}
