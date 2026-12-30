import { useEffect, useState, type RefObject } from 'react'
import { ArrowDown } from 'lucide-react'
import { useConversationStore } from '@/store'

/** Shown once the end of the chat is this far below what is on screen. */
const FAR_PX = 240

/** A button over the chat that goes to its end, and follows the reply again. */
export function JumpToLatest({ chat }: { chat: RefObject<HTMLElement | null> }) {
  // Whether the message list is there: it is made anew when a chat opens.
  const listKey = useConversationStore((s) => (s.isLoadingMessages || s.messages.length === 0 ? null : s.activeConversationId))
  const [bottom, setBottom] = useState<number | null>(null)

  useEffect(() => {
    const area = chat.current
    const list = area?.querySelector<HTMLElement>('[data-chat-scroll]')
    if (!area || !list || listKey === null) return
    const update = () => {
      const isFar = list.scrollHeight - list.clientHeight - list.scrollTop > FAR_PX
      setBottom(isFar ? Math.round(area.getBoundingClientRect().bottom - list.getBoundingClientRect().bottom) + 12 : null)
    }
    const sizes = new ResizeObserver(update)
    sizes.observe(list)
    if (list.firstElementChild) sizes.observe(list.firstElementChild)
    list.addEventListener('scroll', update, { passive: true })
    return () => {
      sizes.disconnect()
      list.removeEventListener('scroll', update)
      setBottom(null)
    }
  }, [chat, listKey])

  if (bottom === null) return null
  return (
    <button
      className="mobile-jump"
      style={{ bottom }}
      aria-label="Go to the latest message"
      onClick={() => {
        const list = chat.current?.querySelector('[data-chat-scroll]')
        if (list) list.scrollTop = list.scrollHeight
      }}
    >
      <ArrowDown size={18} />
    </button>
  )
}
