import { useEffect, useState, type RefObject } from 'react'
import { useConversationStore } from '@/store'
import { MenuItem, SheetFrame } from './Sheet'

const HOLD_MS = 450
/** A finger that moves further than this is scrolling. */
const SLOP = 10

/** Holding a finger on a chat in the list. The press doesn't also open the chat. */
export function useChatHold(list: RefObject<HTMLElement | null>, onHold: (chatId: string) => void): void {
  useEffect(() => {
    const area = list.current
    if (!area) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let from = { x: 0, y: 0 }
    let touching = false
    let held = false

    const chatAt = (target: EventTarget | null): string | null => {
      if (!(target instanceof Element) || target.closest('input, button')) return null
      return target.closest<HTMLElement>('[data-chat-id]')?.dataset.chatId ?? null
    }
    const cancel = () => clearTimeout(timer)
    const start = (event: TouchEvent) => {
      cancel()
      held = false
      touching = true
      const id = chatAt(event.target)
      if (id === null || event.touches.length !== 1) return
      from = { x: event.touches[0].clientX, y: event.touches[0].clientY }
      timer = setTimeout(() => {
        held = true
        onHold(id)
      }, HOLD_MS)
    }
    const move = (event: TouchEvent) => {
      const { clientX, clientY } = event.touches[0]
      if (Math.hypot(clientX - from.x, clientY - from.y) > SLOP) cancel()
    }
    // Cancelling the end of the touch also stops the click it would make.
    const end = (event: TouchEvent) => {
      cancel()
      if (held && event.cancelable) event.preventDefault()
      held = false
      touching = false
    }
    // Android's own long press (and a right click, on a PC).
    const menu = (event: MouseEvent) => {
      const id = chatAt(event.target)
      if (id === null) return
      event.preventDefault()
      cancel()
      if (!held) onHold(id)
      held = touching
    }

    area.addEventListener('touchstart', start, { passive: true })
    area.addEventListener('touchmove', move, { passive: true })
    area.addEventListener('touchend', end)
    area.addEventListener('touchcancel', cancel)
    area.addEventListener('contextmenu', menu)
    return () => {
      cancel()
      area.removeEventListener('touchstart', start)
      area.removeEventListener('touchmove', move)
      area.removeEventListener('touchend', end)
      area.removeEventListener('touchcancel', cancel)
      area.removeEventListener('contextmenu', menu)
    }
  }, [list, onHold])
}

/** Pin, rename and delete for any chat in the list. */
export function ChatMenu({ chatId, onClose }: { chatId: string; onClose: () => void }) {
  const chat = useConversationStore((s) => s.conversations.find((c) => c.id === chatId))
  const [name, setName] = useState<string | null>(null)
  if (!chat) return null
  const { setConversationPinned, renameConversation, deleteConversation } = useConversationStore.getState()

  const remove = async () => {
    onClose()
    const confirmed = await window.redLedger.showConfirmDialog({
      title: 'Delete Conversation',
      message: `Delete "${chat.title}"?`,
      detail: 'This action cannot be undone.'
    })
    if (confirmed) await deleteConversation(chatId)
  }

  return (
    <SheetFrame title={chat.title} onClose={onClose}>
      {name === null ? (
        <>
          <MenuItem onClick={() => { void setConversationPinned(chatId, !chat.isPinned); onClose() }}>{chat.isPinned ? 'Unpin' : 'Pin'}</MenuItem>
          <MenuItem onClick={() => setName(chat.title)}>Rename</MenuItem>
          <MenuItem onClick={() => void remove()}><span className="text-error">Delete</span></MenuItem>
        </>
      ) : (
        <form
          className="flex gap-2 px-4 py-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (!name.trim()) return
            void renameConversation(chatId, name.trim())
            onClose()
          }}
        >
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            aria-label="Chat name"
            className="input min-w-0 flex-1"
          />
          <button type="submit" disabled={!name.trim()} className="btn btn-primary">Save</button>
        </form>
      )}
    </SheetFrame>
  )
}
