import { readFileSync, rmSync, writeFileSync } from 'node:fs'

/**
 * Remembers which chats have a reply running, in a file, because Android may
 * end the app at any moment without telling it. What the file still holds at
 * the next start is the replies that were cut off.
 */
export function createTurnJournal(path: string) {
  const running = new Map<string, string>()

  const read = (): string[] => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
    } catch {
      return []
    }
  }

  const cutOff = [...new Set(read())]
  rmSync(path, { force: true })

  const save = () => {
    try {
      if (running.size === 0) rmSync(path, { force: true })
      else writeFileSync(path, JSON.stringify([...running.values()]))
    } catch (err) {
      console.error('Could not note the running replies:', err)
    }
  }

  return {
    /** Chats whose reply was running when the app last ended. */
    cutOff,
    started(turnId: string, conversationId: string) {
      running.set(turnId, conversationId)
      save()
    },
    finished(turnId: string) {
      if (running.delete(turnId)) save()
    },
    get count() {
      return running.size
    }
  }
}
