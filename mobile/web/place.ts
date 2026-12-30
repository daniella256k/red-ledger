import type { StoreApi } from 'zustand'
import type { useConversationStore } from '@/store'
import type { ComposerContent } from '@/store/conversationStore'

/**
 * Android ends the app's page whenever it needs the memory, so the chat on
 * screen and unsent text are kept, and put back when the page starts again.
 * Attachments can be large: they last only as long as the page does.
 */

type Store = Pick<StoreApi<ReturnType<typeof useConversationStore.getState>>, 'getState' | 'setState' | 'subscribe'>

interface Saved {
  chat: string | null
  /** Unsent text by chat. */
  texts: Record<string, string>
  newChat: { input: string; profileId: string | null } | null
}

const KEY = 'place'
const WRITE_DELAY_MS = 300

function read(storage: Pick<Storage, 'getItem'>): Saved {
  try {
    const saved = JSON.parse(storage.getItem(KEY) ?? 'null') as Partial<Saved> | null
    return { chat: saved?.chat ?? null, texts: saved?.texts ?? {}, newChat: saved?.newChat ?? null }
  } catch {
    return { chat: null, texts: {}, newChat: null }
  }
}

export function keepPlace(store: Store, storage: Pick<Storage, 'getItem' | 'setItem'>) {
  const saved = read(storage)
  const unsent = new Map<string, ComposerContent>(
    Object.entries(saved.texts).map(([id, input]) => [id, { input, attachments: [] }])
  )
  // Nothing is written until the last place is back, or it would be lost.
  let restored = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const write = () => {
    clearTimeout(timer)
    timer = undefined
    const { activeConversationId, draft } = store.getState()
    const next: Saved = {
      chat: activeConversationId,
      texts: Object.fromEntries([...unsent].filter(([, { input }]) => input).map(([id, { input }]) => [id, input])),
      newChat: draft?.input ? { input: draft.input, profileId: draft.profileId } : null
    }
    try {
      storage.setItem(KEY, JSON.stringify(next))
    } catch {
      // Too much text for the page's storage; it is still kept while the page runs.
    }
  }

  store.subscribe((state, previous) => {
    const id = state.activeConversationId
    if (id !== previous.activeConversationId) {
      const kept = id === null ? undefined : unsent.get(id)
      if (kept) store.setState({ chatComposer: kept })
    } else if (id !== null && state.chatComposer !== previous.chatComposer) {
      if (state.chatComposer.input || state.chatComposer.attachments.length > 0) unsent.set(id, state.chatComposer)
      else unsent.delete(id)
    } else if (state.draft === previous.draft) {
      return
    }
    if (restored) timer ??= setTimeout(write, WRITE_DELAY_MS)
  })

  return {
    /** Writes what is waiting to be written: Android may end a hidden page without a word. */
    flush: () => { if (timer !== undefined) write() },

    /**
     * Goes back to the last chat, unless the user has already opened something
     * or openLast says not to. Unsent text comes back either way.
     */
    restore: async (listChats: () => Promise<{ id: string }[]>, { openLast = true } = {}) => {
      if (restored) return
      try {
        const chats = new Set((await listChats()).map((chat) => chat.id))
        for (const id of unsent.keys()) if (!chats.has(id)) unsent.delete(id)
        const untouched = () => store.getState().activeConversationId === null && store.getState().draft === null
        if (openLast && saved.chat !== null && chats.has(saved.chat) && untouched()) await store.getState().setActiveConversation(saved.chat)
        if (saved.newChat && store.getState().draft === null) {
          store.setState({ draft: { ...saved.newChat, attachments: [] } })
        }
      } finally {
        restored = true
        timer ??= setTimeout(write, WRITE_DELAY_MS)
      }
    }
  }
}
