import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import type { useConversationStore } from '@/store'
import { keepPlace } from '../web/place'

type State = ReturnType<typeof useConversationStore.getState>
const EMPTY = { input: '', attachments: [] }
const FILE = { kind: 'text', name: 'a.txt', content: 'x' } as unknown as State['chatComposer']['attachments'][number]

let kept: string | null
const storage = { getItem: () => kept, setItem: (_key: string, value: string) => { kept = value } }
const chats = async () => [{ id: 'a' }, { id: 'b' }]

/** The app's page, started anew: the store as it is at first, and what place.ts adds. */
function openPage() {
  const store = createStore<State>(() => ({ activeConversationId: null, draft: null, chatComposer: EMPTY }) as unknown as State)
  store.setState({
    setActiveConversation: async (id) => { store.setState({ activeConversationId: id, chatComposer: EMPTY }) }
  })
  const type = (input: string, attachments: State['chatComposer']['attachments'] = []) => store.setState({ chatComposer: { input, attachments } })
  return { store, type, open: (id: string | null) => store.getState().setActiveConversation(id), ...keepPlace(store, storage) }
}

beforeEach(() => { kept = null })

describe('coming back to the app', () => {
  it('leaves the last chat closed when something was shared, and keeps all unsent text', async () => {
    const first = openPage()
    await first.restore(chats)
    await first.open('a')
    first.type('half a question')
    await first.open(null)
    first.store.setState({ draft: { ...EMPTY, input: 'a new idea', profileId: null } })
    await first.open('a')
    first.flush()

    const second = openPage()
    await second.restore(chats, { openLast: false })
    expect(second.store.getState().activeConversationId).toBeNull()
    expect(second.store.getState().draft?.input).toBe('a new idea')
    await second.open('a')
    expect(second.store.getState().chatComposer.input).toBe('half a question')
  })

  it('opens the last chat with its unsent text', async () => {
    const first = openPage()
    await first.restore(chats)
    await first.open('a')
    first.type('half a thought')
    first.flush()

    const second = openPage()
    await second.restore(chats)
    expect(second.store.getState()).toMatchObject({ activeConversationId: 'a', chatComposer: { input: 'half a thought' } })
  })

  it('keeps each chat its own unsent text and files while the page runs', async () => {
    const { store, type, open, restore } = openPage()
    await restore(chats)
    await open('a')
    type('for a', [FILE])
    await open('b')
    expect(store.getState().chatComposer).toEqual(EMPTY)
    type('for b')
    await open('a')
    expect(store.getState().chatComposer).toEqual({ input: 'for a', attachments: [FILE] })
  })

  it('forgets text once it is sent', async () => {
    const first = openPage()
    await first.restore(chats)
    await first.open('a')
    first.type('hello')
    first.type('')
    first.flush()
    await first.open('b')
    await first.open('a')
    expect(first.store.getState().chatComposer).toEqual(EMPTY)
    expect(JSON.parse(kept!)).toMatchObject({ texts: {} })
  })

  it('brings back an unsent new chat and its profile', async () => {
    const first = openPage()
    await first.restore(chats)
    first.store.setState({ draft: { input: 'new idea', attachments: [], profileId: 'work' } })
    first.flush()

    const second = openPage()
    await second.restore(chats)
    expect(second.store.getState()).toMatchObject({ activeConversationId: null, draft: { input: 'new idea', attachments: [], profileId: 'work' } })
  })

  it('stays on the start screen when the last chat is gone, and drops its text', async () => {
    kept = JSON.stringify({ chat: 'gone', texts: { gone: 'x', b: 'y' }, newChat: null })
    const page = openPage()
    await page.restore(chats)
    expect(page.store.getState().activeConversationId).toBeNull()
    await page.open('b')
    page.flush()
    expect(JSON.parse(kept)).toEqual({ chat: 'b', texts: { b: 'y' }, newChat: null })
  })

  it('leaves a chat opened in the meantime alone', async () => {
    kept = JSON.stringify({ chat: 'a', texts: {}, newChat: null })
    const page = openPage()
    await page.restore(async () => {
      await page.open('b')
      return chats()
    })
    expect(page.store.getState().activeConversationId).toBe('b')
  })

  it('starts normally when what was kept is unreadable or cannot be written', async () => {
    kept = '{oops'
    const page = openPage()
    await page.restore(chats)
    const full = vi.spyOn(storage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError') })
    await page.open('a')
    expect(() => page.flush()).not.toThrow()
    full.mockRestore()
  })
})
