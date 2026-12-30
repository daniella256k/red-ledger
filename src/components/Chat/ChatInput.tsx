import { useRef, useCallback, useEffect, useLayoutEffect } from 'react'
import { Send, Square, Plus, FoldVertical } from 'lucide-react'
import { useConversationStore, useSettingsStore, useUIStore } from '@/store'
import { selectComposer } from '@/store/conversationStore'
import type { useStreaming } from '@/hooks/useStreaming'
import { ComposerAttachments } from './ComposerAttachments'
import { ContextMeter } from './ContextMeter'
import { ModelPicker } from './ModelPicker'
import type { ImageAttachment, ImageAttachmentMimeType } from '@/types'
import { IMAGE_EXTENSION_BY_MIME_TYPE, isImageMimeType } from '@/lib/attachments'

function getClipboardImageFiles(event: React.ClipboardEvent<HTMLTextAreaElement>): File[] {
  return Array
    .from(event.clipboardData?.items ?? [])
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null)
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result)
        return
      }
      reject(new Error('Clipboard image parse failed'))
    }
    reader.onerror = () => {
      reject(reader.error ?? new Error('Clipboard image parse failed'))
    }
    reader.readAsDataURL(blob)
  })
}

async function normalizePastedImage(file: File): Promise<{ blob: Blob; mimeType: ImageAttachmentMimeType } | null> {
  if (isImageMimeType(file.type)) {
    return {
      blob: file,
      mimeType: file.type
    }
  }

  if (!file.type.startsWith('image/')) {
    return null
  }

  let bitmap: ImageBitmap | null = null
  try {
    bitmap = await createImageBitmap(file)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, bitmap.width)
    canvas.height = Math.max(1, bitmap.height)

    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(bitmap, 0, 0)

    const pngBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), 'image/png')
    })
    if (!pngBlob) return null

    return {
      blob: pngBlob,
      mimeType: 'image/png'
    }
  } catch {
    return null
  } finally {
    bitmap?.close()
  }
}

function buildPastedImageName(timestamp: number, index: number, mimeType: ImageAttachmentMimeType): string {
  const extension = IMAGE_EXTENSION_BY_MIME_TYPE[mimeType]
  return `pasted-image-${timestamp}-${index + 1}.${extension}`
}

async function toClipboardImageAttachment(
  file: File,
  timestamp: number,
  index: number
): Promise<ImageAttachment | null> {
  const normalized = await normalizePastedImage(file)
  if (!normalized) return null

  try {
    return {
      kind: 'image',
      name: buildPastedImageName(timestamp, index, normalized.mimeType),
      mimeType: normalized.mimeType,
      dataUrl: await blobToDataUrl(normalized.blob)
    }
  } catch {
    return null
  }
}

/** Send takes Stop's place when a reply ends; a click this soon after was meant for Stop. */
const STOP_TO_SEND_MS = 600

const ROUND_BUTTON = 'btn h-10 min-h-10 w-10 min-w-10 shrink-0 rounded-full p-0'

interface ChatInputProps {
  streaming: ReturnType<typeof useStreaming>
}

const COMPACT_HELP = 'Summarize this chat so far to free up the context window. The chat continues from the summary; '
  + 'earlier messages stay visible but are no longer sent.'

export function ChatInput({ streaming }: ChatInputProps) {
  const MAX_TEXTAREA_HEIGHT = 200
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // The box shows the draft's text in the New Chat view, and a fresh box in a saved chat.
  const input = useConversationStore((s) => selectComposer(s).input)
  const attachments = useConversationStore((s) => selectComposer(s).attachments)
  const setInput = useConversationStore((s) => s.setComposerInput)
  const onAddAttachments = useConversationStore((s) => s.addComposerAttachments)
  const onRemoveAttachment = useConversationStore((s) => s.removeComposerAttachment)
  const onClearAttachments = useConversationStore((s) => s.clearComposer)
  const activeConversationId = useConversationStore((s) => s.activeConversationId)
  const contextUsage = useConversationStore((s) =>
    s.conversations.find((c) => c.id === s.activeConversationId)?.lastRequest?.usage ?? null
  )
  const createConversation = useConversationStore((s) => s.createConversation)
  const isCreatingConversationRef = useRef(false)
  const replyEndedAtRef = useRef(-Infinity)
  const settings = useSettingsStore((s) => s.settings)
  const workspacePath = useUIStore((s) => s.workspacePath)
  const addToast = useUIStore((s) => s.addToast)
  const { isStreaming, isCompacting, compact, sendMessage, cancel } = streaming
  // Something to compact: a reply since the chat's last summary (or since it began).
  const canCompact = useConversationStore((s) => {
    const sinceSummary = s.messages.slice(s.messages.map((m) => m.role).lastIndexOf('system') + 1)
    return sinceSummary.some((m) => m.role === 'assistant')
  })

  const handleAttach = useCallback(async () => {
    const files = await window.redLedger.openAttachmentFiles()
    if (files.length > 0) {
      onAddAttachments(files)
    }
  }, [onAddAttachments])

  const handlePaste = useCallback((event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const imageFiles = getClipboardImageFiles(event)
    if (imageFiles.length === 0 || !settings) return

    const timestamp = Date.now()

    void (async () => {
      const parsed = await Promise.all(
        imageFiles.map((file, index) => toClipboardImageAttachment(file, timestamp, index))
      )
      const pastedAttachments = parsed.filter((attachment): attachment is ImageAttachment => attachment !== null)
      const failedCount = parsed.length - pastedAttachments.length

      if (pastedAttachments.length > 0) {
        onAddAttachments(pastedAttachments)
      }
      if (failedCount > 0) {
        addToast({
          type: 'warning',
          message: `${failedCount} clipboard image${failedCount === 1 ? '' : 's'} could not be attached.`
        })
      }
    })()
  }, [addToast, onAddAttachments, settings])

  const handleSend = useCallback(async () => {
    const content = input.trim()
    if ((!content && attachments.length === 0) || !settings || isStreaming) return
    // A quick second Enter while the draft is still being saved would save it twice.
    if (isCreatingConversationRef.current) return

    // The draft is saved as a chat here, on its first send.
    if (!activeConversationId) {
      isCreatingConversationRef.current = true
      try {
        await createConversation({ workspacePath })
      } catch {
        return
      } finally {
        isCreatingConversationRef.current = false
      }
    }

    const pending = attachments.length > 0 ? [...attachments] : undefined
    onClearAttachments()

    await sendMessage(content, pending)
  }, [input, attachments, activeConversationId, createConversation, workspacePath, settings, isStreaming, onClearAttachments, sendMessage])

  useEffect(() => {
    if (!isStreaming) return
    return () => { replyEndedAtRef.current = performance.now() }
  }, [isStreaming])

  const handleSendClick = () => {
    if (performance.now() - replyEndedAtRef.current < STOP_TO_SEND_MS) return
    void handleSend()
  }

  // The next message can be written while a reply is running; Enter then waits for the reply's end.
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void handleSend()
    }
  }

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value)
  }

  // Auto-grow textarea, also when switching chats swaps the text in or out
  useLayoutEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    textarea.style.height = Math.min(textarea.scrollHeight, MAX_TEXTAREA_HEIGHT) + 'px'
    textarea.style.overflowY = textarea.scrollHeight > MAX_TEXTAREA_HEIGHT ? 'auto' : 'hidden'
  }, [input])

  const isDisabled = !settings

  return (
    <div className={`chat-input relative px-4 pt-1 pb-3 ${isStreaming ? 'is-busy' : ''}`}>
      <div className="composer rounded-[20px] border border-weathered bg-base-100 p-2 shadow-xs">
        <ComposerAttachments attachments={attachments} onRemove={onRemoveAttachment} />

        <textarea
          ref={textareaRef}
          value={input}
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={
            isDisabled
              ? 'Loading settings...'
              : isStreaming
                ? (isCompacting ? 'Summarizing the chat...' : 'Type your next message...')
                : activeConversationId
                  ? 'Type a message... (Enter to send)'
                  : 'Start a new conversation... (Enter to send)'
          }
          disabled={isDisabled}
          rows={1}
          aria-label="Message"
          className="block min-h-[30px] max-h-[200px] w-full resize-none overflow-y-hidden bg-transparent px-2 py-1 text-sm leading-relaxed text-soft-charcoal placeholder:text-soft-charcoal/40 focus:outline-hidden"
        />

        <div className="composer-controls mt-1.5 flex h-10 items-center gap-3 pl-1.5 text-xs text-soft-charcoal/40">
          <ContextMeter usage={contextUsage} />
          <ModelPicker />
          {canCompact && !isStreaming && (
            <button
              type="button"
              onClick={() => { void compact() }}
              className="composer-compact inline-flex shrink-0 items-center gap-1 text-soft-charcoal/50 hover:text-soft-charcoal transition-colors"
              title={COMPACT_HELP}
            >
              <FoldVertical size={12} />
              <span>Compact</span>
            </button>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => { void handleAttach() }}
              disabled={isDisabled}
              className={`${ROUND_BUTTON} border-[1.5px] border-soft-charcoal/30 bg-transparent text-soft-charcoal/75 shadow-none hover:border-soft-charcoal/50 hover:text-soft-charcoal`}
              aria-label="Attach files"
              title="Attach files: text and code (.py, .yaml, .json, .xml, ...), PDFs, Word documents, spreadsheets (.xlsx, .xls, .ods, .csv, ...), images, or audio (.mp3, .wav, .m4a, ...). You can also paste an image into the message box."
            >
              <Plus size={20} />
            </button>
            {isStreaming ? (
              // Not red like Send: this is where Send was a moment ago.
              <button
                type="button"
                onClick={cancel}
                className={`${ROUND_BUTTON} border-0 bg-soft-charcoal/12 text-soft-charcoal shadow-none hover:bg-soft-charcoal/20`}
                aria-label="Stop"
                title="Stop"
              >
                <Square size={14} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSendClick}
                disabled={isDisabled || (!input.trim() && attachments.length === 0)}
                className={`${ROUND_BUTTON} btn-primary`}
                aria-label="Send"
                title="Send"
              >
                <Send size={17} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
