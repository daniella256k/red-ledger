import { useState, useCallback } from 'react'
import { Copy, Check, RotateCcw, GitFork, Pencil, Trash2, ChevronLeft, ChevronRight, Undo2 } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { ReplyCost } from '@/types'
import { describeReplyCost, formatCost } from '@/lib/cost'

// ─── Action Descriptor ───────────────────────────────────────────────────────

export interface MessageAction {
  /** Unique key for React rendering. */
  key: string
  /** Lucide icon component. */
  icon: LucideIcon
  /** Tooltip text. */
  label: string
  /** Handler invoked on click. */
  onClick: () => void
}

// ─── Pre-built Action Factories ──────────────────────────────────────────────

/** Copy plain text to clipboard. Returns a MessageAction descriptor. */
export function useCopyAction(text: string): MessageAction {
  const [copied, setCopied] = useState(false)

  const onClick = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard access can be denied by the environment/user permissions.
    }
  }, [text])

  return {
    key: 'copy',
    icon: copied ? Check : Copy,
    label: copied ? 'Copied!' : 'Copy',
    onClick
  }
}

/** Retry action — just wraps a callback. */
export function retryAction(onRetry: () => void): MessageAction {
  return {
    key: 'retry',
    icon: RotateCcw,
    label: 'Retry',
    onClick: onRetry
  }
}

/** Edit action — opens inline edit for the latest user prompt. */
export function editAction(onEdit: () => void): MessageAction {
  return {
    key: 'edit',
    icon: Pencil,
    label: 'Edit',
    onClick: onEdit
  }
}

/** Fork action - starts a new chat from this message context. */
export function forkAction(onFork: () => void): MessageAction {
  return {
    key: 'fork',
    icon: GitFork,
    label: 'Fork Chat',
    onClick: onFork
  }
}

/** Delete-version action - removes this version of a message and what follows it. */
export function deleteVersionAction(onDelete: () => void): MessageAction {
  return {
    key: 'delete-version',
    icon: Trash2,
    label: 'Delete this version',
    onClick: onDelete
  }
}

/** Undo-files action - puts workspace files back the way they were before this reply. */
export function undoFilesAction(onUndo: () => void): MessageAction {
  return {
    key: 'undo-files',
    icon: Undo2,
    label: 'Undo file changes',
    onClick: onUndo
  }
}

// ─── Version Switcher ────────────────────────────────────────────────────────

export interface BranchPagerProps {
  /** Zero-based position among the versions. */
  index: number
  count: number
  onSelect: (offset: -1 | 1) => void
  disabled?: boolean
}

/** "‹ 2/3 ›" beneath a message that has other versions (retries or edits). */
function BranchPager({ index, count, onSelect, disabled = false }: BranchPagerProps) {
  return (
    <div className="message-branch-pager" aria-label={`Version ${index + 1} of ${count}`}>
      <button
        type="button"
        onClick={() => onSelect(-1)}
        disabled={disabled || index === 0}
        className="message-action-btn"
        title="Previous version"
      >
        <ChevronLeft size={13} />
      </button>
      <span>{index + 1}/{count}</span>
      <button
        type="button"
        onClick={() => onSelect(1)}
        disabled={disabled || index === count - 1}
        className="message-action-btn"
        title="Next version"
      >
        <ChevronRight size={13} />
      </button>
    </div>
  )
}

// ─── Toolbar Component ───────────────────────────────────────────────────────

interface MessageActionsBarProps {
  actions: MessageAction[]
  /** 'left' for assistant messages, 'right' for user messages. */
  align: 'left' | 'right'
  /** Set when the message has other versions; the switcher stays visible. */
  branch?: BranchPagerProps
  /** What the reply cost, shown at the far end with the buttons (on hover or focus). */
  cost?: ReplyCost
}

/** A reply's cost, with what went into it in the tooltip. */
function ReplyCostLabel({ cost }: { cost: ReplyCost }) {
  const text = formatCost(cost)
  const details = describeReplyCost(cost)
  return (
    <span
      className="message-actions message-cost"
      tabIndex={0}
      title={details}
      data-help
      aria-label={`Cost ${text}. ${details.replace(/\n/g, '. ')}`}
    >
      {text}
    </span>
  )
}

/**
 * A small row beneath a message bubble: the version switcher, when there is
 * one, then icon-only buttons and the reply's cost, shown on hover or focus
 * (CSS classes `message-row`, `message-actions-bar`).
 */
export function MessageActionsBar({ actions, align, branch, cost }: MessageActionsBarProps) {
  if (actions.length === 0 && !branch && !cost) return null

  return (
    <div className={`message-actions-bar flex items-center gap-1 mt-0.5 ${align === 'right' ? 'flex-row-reverse' : ''} ${cost ? 'message-actions-bar-costed' : ''}`}>
      {branch && <BranchPager {...branch} />}
      {actions.length > 0 && (
        <div className="message-actions flex items-center gap-0.5">
          {actions.map((action) => {
            const Icon = action.icon
            return (
              <button
                key={action.key}
                onClick={action.onClick}
                className="message-action-btn"
                title={action.label}
              >
                <Icon size={13} />
              </button>
            )
          })}
        </div>
      )}
      {cost && <ReplyCostLabel cost={cost} />}
    </div>
  )
}
