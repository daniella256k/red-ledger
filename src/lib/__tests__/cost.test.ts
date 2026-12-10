import { describe, expect, it } from 'vitest'
import { addOverheadCost, describeChatCost, describeReplyCost, formatCost, formatUsd, parseOverheadCost, parseReplyCost } from '../cost'
import type { ReplyCost } from '../../types'

const reply = (extra: Partial<ReplyCost> = {}): ReplyCost => ({
  total: 0.0123, requests: 3, costedRequests: 3, modelCost: 0.0123, promptTokens: 12_300, completionTokens: 456, ...extra
})

describe('formatUsd', () => {
  it('shows about two significant digits under a dollar, cents above, and a floor for tiny amounts', () => {
    expect(formatUsd(0.0123)).toBe('$0.012')
    expect(formatUsd(0.0042)).toBe('$0.0042')
    expect(formatUsd(0.12)).toBe('$0.12')
    expect(formatUsd(0.1)).toBe('$0.10')
    expect(formatUsd(0.01)).toBe('$0.01')
    expect(formatUsd(0.996)).toBe('$1.00')
    expect(formatUsd(1.234)).toBe('$1.23')
    expect(formatUsd(0.0004)).toBe('<$0.001')
    expect(formatUsd(0.00042, true)).toBe('$0.00042')
    expect(formatUsd(0)).toBe('$0')
  })
})

describe('formatCost', () => {
  it('shows reported totals as exact', () => {
    expect(formatCost(reply())).toBe('$0.012')
  })

  it('marks estimates with ~ and never shows them as exact', () => {
    expect(formatCost(reply({ estimated: true }))).toBe('~$0.012')
    expect(describeReplyCost(reply({ estimated: true }))).toContain('Estimated')
    expect(describeReplyCost(reply())).not.toContain('Estimated')
  })

  it('marks partial totals as a floor, with their digits even when tiny', () => {
    expect(formatCost(reply({ partial: true }))).toBe('≥ $0.012')
    expect(formatCost(reply({ total: 0.0004, partial: true }))).toBe('≥ $0.0004')
    expect(formatCost(reply({ partial: true, estimated: true }))).toBe('≥ ~$0.012')
  })
})

describe('describeReplyCost', () => {
  it('lists model requests, tools, tokens and the prompt cache', () => {
    const text = describeReplyCost(reply({
      total: 0.5123,
      tools: { generate_video: { calls: 1, costed: 1, cost: 0.5 }, generate_image: { calls: 2, costed: 1, cost: 0.04 } },
      cacheReadTokens: 9_840,
      partial: true
    }))
    expect(text.split('\n')).toEqual([
      'Model: $0.012 (3 requests)',
      'Video generation: $0.50 (1 call)',
      'Image generation: $0.04 (1 of 2 calls reported)',
      'Tokens: 12.3k in, 456 out',
      'From prompt cache: 9.8k input tokens (80%)',
      expect.stringContaining('Partial')
    ])
  })

  it('says how many requests reported a cost when some did not', () => {
    expect(describeReplyCost(reply({ costedRequests: 2 }))).toContain('2 of 3 requests reported')
  })

  it('notes a reply a fork copied', () => {
    expect(describeReplyCost(reply({ copied: true }))).toContain('Copied from the original chat')
  })
})

describe('chat totals', () => {
  it('describes what the chat spent and what a fork copied', () => {
    const lines = describeChatCost({ total: 0.03, replies: 2, replyCost: 0.025, overheadCost: 0.005, copiedCost: 0.1, partial: false, estimated: false })
    expect(lines).toEqual({ total: '$0.03', parts: '2 replies $0.025 | compaction and titles $0.005', copied: '+$0.10 from original' })
  })

  it('adds overhead requests, counting the ones that reported a cost', () => {
    let overhead = addOverheadCost(null, 0.001)
    overhead = addOverheadCost(overhead, undefined)
    expect(overhead).toEqual({ total: 0.001, requests: 2, costedRequests: 1 })
    expect(parseOverheadCost(JSON.stringify(overhead))).toEqual(overhead)
    expect(parseOverheadCost('{bad')).toBeNull()
  })
})

describe('parseReplyCost', () => {
  it('reads a saved cost and refuses a damaged one', () => {
    const saved = reply({ tools: { generate_image: { calls: 1, costed: 1, cost: 0.04 } }, cacheReadTokens: 10, partial: true, copied: true })
    expect(parseReplyCost(JSON.stringify(saved))).toEqual(saved)
    expect(parseReplyCost(saved)).toEqual(saved)
    expect(parseReplyCost(JSON.stringify({ ...saved, total: 'lots' }))).toBeUndefined()
    expect(parseReplyCost(JSON.stringify({ ...saved, total: -1 }))).toBeUndefined()
    expect(parseReplyCost('not json')).toBeUndefined()
    expect(parseReplyCost(null)).toBeUndefined()
  })
})
