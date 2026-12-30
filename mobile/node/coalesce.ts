import type { TurnEvent } from '@red-ledger/src/types'

type Update = Extract<TurnEvent, { type: 'update' }>

/**
 * Turn updates carry the whole reply so far, up to 20 times a second. The
 * mobile bridge copies each one several times, so updates are sent less often
 * here: the first at once, then the newest one per interval. Any other event
 * for the chat sends the waiting update first, so the order never changes.
 */
export function createTurnCoalescer(send: (event: TurnEvent) => void, intervalMs = 120) {
  const waiting = new Map<string, { update: Update | null; timer: ReturnType<typeof setTimeout> }>()

  const flush = (turnId: string) => {
    const entry = waiting.get(turnId)
    if (!entry) return
    clearTimeout(entry.timer)
    waiting.delete(turnId)
    if (entry.update) send(entry.update)
  }

  const open = (turnId: string) => {
    const timer = setTimeout(() => {
      const update = waiting.get(turnId)?.update
      waiting.delete(turnId)
      if (!update) return
      send(update)
      open(turnId)
    }, intervalMs)
    waiting.set(turnId, { update: null, timer })
  }

  return (event: TurnEvent) => {
    if (event.type !== 'update') {
      for (const turnId of [...waiting.keys()]) flush(turnId)
      send(event)
      return
    }
    const entry = waiting.get(event.turnId)
    if (!entry) {
      send(event)
      open(event.turnId)
      return
    }
    // toolCalls is left out of updates where it didn't change: keep the last one seen.
    entry.update = { ...event, ...(event.toolCalls ?? entry.update?.toolCalls ? { toolCalls: event.toolCalls ?? entry.update?.toolCalls } : {}) }
  }
}
