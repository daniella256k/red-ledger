import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Attachment } from '@/types'

vi.stubGlobal('window', {})
const { useConversationStore: store } = await import('@/store')
const { describeShare, isWaiting, landShare, moveToNewChat } = await import('../web/share')

const photo = (name: string): Attachment => ({ kind: 'image', name, mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,AA==' })
const file: Attachment = { kind: 'text', name: 'a.txt', content: 'x' }
const openChat = (input = '', attachments: Attachment[] = []) => {
  store.setState({ activeConversationId: 'a', draft: null, chatComposer: { input, attachments } })
}

beforeEach(() => store.setState({ activeConversationId: null, draft: null, chatComposer: { input: '', attachments: [] } }))

describe('sharing to the app', () => {
  it('adds to the chat on screen, after what is there', async () => {
    openChat('Look at this:', [file])
    const cat = photo('cat.jpg')
    const landed = await landShare(store, { text: 'https://example.com', attachments: [cat] }, false)
    expect(landed?.chatId).toBe('a')
    expect(store.getState().chatComposer).toEqual({ input: 'Look at this:\nhttps://example.com', attachments: [file, cat] })
    expect(isWaiting(store.getState(), landed!)).toBe(true)
    store.getState().clearComposer()
    expect(isWaiting(store.getState(), landed!)).toBe(false)
  })

  it('starts a new chat when the app was closed, or no chat is open', async () => {
    openChat('unsent')
    expect(await landShare(store, { text: 'hello', attachments: [] }, true)).toBeNull()
    expect(store.getState()).toMatchObject({ activeConversationId: null, draft: { input: 'hello', attachments: [] } })
    expect(await landShare(store, { text: '', attachments: [file] }, false)).toBeNull()
    expect(store.getState().draft).toMatchObject({ input: 'hello', attachments: [file] })
  })

  it('moves to a new chat with only what was shared', async () => {
    openChat('My own words', [file])
    const cat = photo('cat.jpg')
    const dog = photo('dog.jpg')
    const landed = await landShare(store, { text: 'shared words', attachments: [cat, dog] }, false)
    store.getState().removeComposerAttachment(1)
    store.getState().setComposerInput(`${store.getState().chatComposer.input} and more`)
    let left: unknown
    const stop = store.subscribe((state) => { if (state.activeConversationId === 'a') left = state.chatComposer })
    await moveToNewChat(store, landed!)
    stop()
    expect(left).toEqual({ input: 'My own words\n and more', attachments: [file] })
    expect(store.getState()).toMatchObject({ activeConversationId: null, draft: { input: 'shared words', attachments: [dog] } })
  })

  it('names what was shared', () => {
    expect(describeShare({ text: '', attachments: [photo('a.jpg')] })).toBe('Photo')
    expect(describeShare({ text: '', attachments: [photo('a.jpg'), photo('b.jpg')] })).toBe('2 photos')
    expect(describeShare({ text: '', attachments: [photo('a.jpg'), file] })).toBe('2 files')
    expect(describeShare({ text: 'A page\nhttps://example.com/x', attachments: [] })).toBe('Link')
    expect(describeShare({ text: 'Just words', attachments: [] })).toBe('Text')
  })
})
