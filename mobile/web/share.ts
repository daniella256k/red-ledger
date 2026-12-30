import type { StoreApi } from 'zustand'
import type { useConversationStore } from '@/store'
import type { Attachment } from '@/types'

/** Where things shared from other apps go. Nothing is sent until the user presses Send. */

type Store = Pick<StoreApi<ReturnType<typeof useConversationStore.getState>>, 'getState' | 'setState'>

export interface Share {
  text: string
  attachments: Attachment[]
}

/** A share that went into a chat the user already had open. */
export interface Landed extends Share {
  chatId: string
}

/** Puts a share in the message box: the chat on screen's, or New Chat's when the app was closed. */
export async function landShare(store: Store, share: Share, toNewChat: boolean): Promise<Landed | null> {
  if (toNewChat) await store.getState().openDraft()
  const state = store.getState()
  state.addComposerAttachments(share.attachments)
  if (share.text) {
    const input = state.activeConversationId === null ? state.draft?.input : state.chatComposer.input
    state.setComposerInput([input, share.text].filter(Boolean).join('\n'))
  }
  return state.activeConversationId === null ? null : { ...share, chatId: state.activeConversationId }
}

/** Whether a share is still waiting, untouched, in the message box on screen. */
export function isWaiting(state: ReturnType<Store['getState']>, landed: Landed): boolean {
  if (state.activeConversationId !== landed.chatId) return false
  const { input, attachments } = state.chatComposer
  return landed.attachments.some((attachment) => attachments.includes(attachment))
    || (landed.text !== '' && input.includes(landed.text))
}

/** Takes a share out of the chat it landed in and into New Chat. What else was typed stays behind. */
export async function moveToNewChat(store: Store, landed: Landed): Promise<void> {
  if (!isWaiting(store.getState(), landed)) return
  const { input, attachments } = store.getState().chatComposer
  const at = landed.text ? input.lastIndexOf(landed.text) : -1
  store.setState({
    chatComposer: {
      input: at < 0 ? input : (input.slice(0, at) + input.slice(at + landed.text.length)).trim(),
      attachments: attachments.filter((attachment) => !landed.attachments.includes(attachment))
    }
  })
  await landShare(store, {
    text: at < 0 ? '' : landed.text,
    attachments: attachments.filter((attachment) => landed.attachments.includes(attachment))
  }, true)
}

/** "Photo", "3 files", "Link": what the notice says was added. */
export function describeShare({ text, attachments }: Share): string {
  const count = attachments.length
  if (count === 0) return /^\S*https?:\/\/\S+$/m.test(text) ? 'Link' : 'Text'
  const photos = attachments.every((attachment) => attachment.kind === 'image')
  if (count === 1) return photos ? 'Photo' : 'File'
  return `${count} ${photos ? 'photos' : 'files'}`
}
