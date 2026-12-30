import { useEffect, useState, type RefObject } from 'react'
import { useConversationStore } from '@/store'
import { useShares } from './receive'
import { describeShare, isWaiting, moveToNewChat } from './share'

/** Says that something shared went into the chat on screen, with a way out when that was the wrong one. */
export function ShareNotice({ chat }: { chat: RefObject<HTMLElement | null> }) {
  const landed = useShares((s) => s.landed)
  const shown = useConversationStore((s) => landed !== null && isWaiting(s, landed))
  const [bottom, setBottom] = useState(0)

  useEffect(() => {
    const box = shown ? chat.current?.querySelector<HTMLElement>('.chat-input') : null
    if (!box) return
    const sizes = new ResizeObserver(() => setBottom(box.offsetHeight + 4))
    sizes.observe(box)
    return () => sizes.disconnect()
  }, [chat, shown])

  if (!shown || !landed) return null
  return (
    <div className="mobile-share-notice" style={{ bottom }} role="status">
      <span className="min-w-0 truncate">{describeShare(landed)} added to this chat</span>
      <button
        onClick={() => {
          useShares.setState({ landed: null })
          void moveToNewChat(useConversationStore, landed)
        }}
      >
        Use a new chat
      </button>
    </div>
  )
}
