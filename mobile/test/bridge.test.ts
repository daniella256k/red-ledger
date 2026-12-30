import { describe, expect, it, vi } from 'vitest'
import type { TurnEvent } from '@red-ledger/src/types'
import { decodeWire, encodeWire } from '../node/bridge'
import { createTurnCoalescer } from '../node/coalesce'

describe('bridge messages', () => {
  it('sends only ASCII and gets every character back', () => {
    const args = ['é 漢字 😀 \u2028 \0 "quotes" \\u0041', { nested: ['ﬀ', null, 1.5, true] }]
    const text = encodeWire({ t: 'req', id: 1, ch: 'x', args })
    expect(text).toMatch(/^[\x20-\x7e]*$/)
    expect(decodeWire(text)).toEqual({ t: 'req', id: 1, ch: 'x', args })
  })

  it('keeps bytes and undefined arguments', () => {
    const bytes = new Uint8Array(100_000).map((_, index) => index % 256)
    const message = decodeWire(encodeWire({ t: 'req', id: 1, ch: 'x', args: [undefined, bytes] }))
    expect(message.t === 'req' && message.args[0]).toBeUndefined()
    expect(message.t === 'req' && message.args[1]).toEqual(bytes)
  })
})

describe('turn update throttling', () => {
  const update = (seq: number, extra: object = {}) => ({
    type: 'update', turnId: 't', conversationId: 'c', seq, content: `${seq}`, thinking: '', phase: 'writing', ...extra
  }) as unknown as TurnEvent

  it('sends the first and the newest, and keeps tool calls from skipped updates', () => {
    vi.useFakeTimers()
    const sent: TurnEvent[] = []
    const push = createTurnCoalescer((event) => sent.push(event), 100)
    push(update(1))
    push(update(2, { toolCalls: [{ id: 'a' }] }))
    push(update(3))
    expect(sent).toHaveLength(1)
    vi.advanceTimersByTime(100)
    expect(sent).toHaveLength(2)
    expect(sent[1]).toMatchObject({ seq: 3, toolCalls: [{ id: 'a' }] })
    push(update(4))
    push({ type: 'finished', turnId: 't', conversationId: 'c', kind: 'reply' } as unknown as TurnEvent)
    expect(sent.slice(2)).toMatchObject([{ seq: 4 }, { type: 'finished' }])
    vi.advanceTimersByTime(1000)
    expect(sent).toHaveLength(4)
    vi.useRealTimers()
  })
})
