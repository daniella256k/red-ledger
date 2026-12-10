import type { ChatCost, ChatOverheadCost, ReplyCost } from '../types'
import { formatTokenCount } from './contextUsage'

/**
 * What replies and chats cost, in US dollars, as providers reported it
 * (OpenRouter's usage.cost, generation tools' cost_usd). Figures shown as
 * exact are reported ones: an estimate is marked "~", and a total missing
 * something that reported no cost (a stopped request) is marked "≥".
 */

const TOOL_LABELS: Record<string, string> = {
  generate_image: 'Image generation',
  generate_video: 'Video generation'
}

function isAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * A dollar amount: "<$0.001" for less, about 2 significant digits under a
 * dollar ("$0.0042", "$0.12"), cents from a dollar up ("$1.23").
 * `exactSmall` shows tiny amounts with their digits instead of "<$0.001".
 */
export function formatUsd(value: number, exactSmall = false): string {
  if (value === 0) return '$0'
  if (value < 0.001 && !exactSmall) return '<$0.001'
  if (value >= 1) return `$${value.toFixed(2)}`
  let text = String(Number(value.toPrecision(2)))
  if (text.includes('e')) text = value.toFixed(8).replace(/0+$/, '')
  const decimals = text.split('.')[1]?.length ?? 0
  if (decimals < 2) text = Number(text).toFixed(2)
  return `$${text}`
}

/**
 * A total as shown: "~" when estimated, "≥ " when partial (the real cost is
 * at least this much).
 */
export function formatCost(cost: { total: number; partial?: boolean; estimated?: boolean }): string {
  const amount = formatUsd(cost.total, cost.partial === true)
  return `${cost.partial ? '≥ ' : ''}${cost.estimated ? '~' : ''}${amount}`
}

function plural(count: number, word: string, many = `${word}s`): string {
  return `${count} ${count === 1 ? word : many}`
}

/** The tooltip on a reply's cost: one line per part. */
export function describeReplyCost(cost: ReplyCost): string {
  const lines: string[] = []
  if (cost.requests > 0) {
    const reported = cost.costedRequests < cost.requests
      ? `${cost.costedRequests} of ${plural(cost.requests, 'request')} reported`
      : plural(cost.requests, 'request')
    lines.push(`Model: ${formatUsd(cost.modelCost, true)} (${reported})`)
  }
  for (const [name, tool] of Object.entries(cost.tools ?? {})) {
    const label = TOOL_LABELS[name] ?? name
    const reported = tool.costed < tool.calls
      ? `${tool.costed} of ${plural(tool.calls, 'call')} reported`
      : plural(tool.calls, 'call')
    lines.push(`${label}: ${formatUsd(tool.cost, true)} (${reported})`)
  }
  if (cost.costedRequests > 0) {
    lines.push(`Tokens: ${formatTokenCount(cost.promptTokens)} in, ${formatTokenCount(cost.completionTokens)} out`)
  }
  if (cost.cacheReadTokens !== undefined && cost.promptTokens > 0) {
    const share = Math.round((cost.cacheReadTokens / cost.promptTokens) * 100)
    lines.push(`From prompt cache: ${formatTokenCount(cost.cacheReadTokens)} input tokens (${share}%)`)
  }
  if (cost.partial) {
    lines.push('Partial: something reported no cost (a stopped or failed request, or a tool), so the reply cost at least this.')
  }
  if (cost.estimated) {
    lines.push('Estimated: part of this is worked out from listed prices, not reported by the provider.')
  }
  if (cost.copied) {
    lines.push('Copied from the original chat by a fork; not counted in this chat\'s total.')
  }
  return lines.join('\n')
}

/** A chat's total for the chat info: what it spent, and what a fork copied. */
export function describeChatCost(cost: ChatCost): { total: string; parts: string; copied: string | null } {
  const parts = [`${plural(cost.replies, 'reply', 'replies')} ${formatUsd(cost.replyCost, true)}`]
  if (cost.overheadCost > 0) parts.push(`compaction and titles ${formatUsd(cost.overheadCost, true)}`)
  return {
    total: formatCost(cost),
    parts: parts.join(' | '),
    copied: cost.copiedCost > 0 ? `+${formatUsd(cost.copiedCost, true)} from original` : null
  }
}

/** Adds a compaction or title request to the chat's overhead; `cost` undefined when it reported none. */
export function addOverheadCost(total: ChatOverheadCost | null, cost: number | undefined): ChatOverheadCost {
  const base = total ?? { total: 0, requests: 0, costedRequests: 0 }
  return {
    total: base.total + (isAmount(cost) ? cost : 0),
    requests: base.requests + 1,
    costedRequests: base.costedRequests + (isAmount(cost) ? 1 : 0)
  }
}

/** A saved ChatOverheadCost, or null when missing or damaged. */
export function parseOverheadCost(value: unknown): ChatOverheadCost | null {
  if (typeof value !== 'string' || value.length === 0) return null
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>
    if (!parsed || !isAmount(parsed.total) || !isAmount(parsed.requests) || !isAmount(parsed.costedRequests)) return null
    return { total: parsed.total, requests: parsed.requests, costedRequests: parsed.costedRequests }
  } catch {
    return null
  }
}

/** A reply cost from storage or an imported chat (JSON text or an object); undefined when missing or damaged. */
export function parseReplyCost(value: unknown): ReplyCost | undefined {
  let record: unknown = value
  if (typeof value === 'string') {
    if (value.length === 0) return undefined
    try {
      record = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined
  const r = record as Record<string, unknown>
  const counts = ['total', 'requests', 'costedRequests', 'modelCost', 'promptTokens', 'completionTokens'] as const
  if (!counts.every((key) => isAmount(r[key]))) return undefined

  const cost: ReplyCost = {
    total: r.total as number,
    requests: r.requests as number,
    costedRequests: r.costedRequests as number,
    modelCost: r.modelCost as number,
    promptTokens: r.promptTokens as number,
    completionTokens: r.completionTokens as number
  }
  if (r.tools && typeof r.tools === 'object' && !Array.isArray(r.tools)) {
    const tools: NonNullable<ReplyCost['tools']> = {}
    for (const [name, tool] of Object.entries(r.tools as Record<string, unknown>)) {
      const t = tool as Record<string, unknown> | null
      if (t && isAmount(t.calls) && isAmount(t.costed) && isAmount(t.cost)) {
        tools[name] = { calls: t.calls, costed: t.costed, cost: t.cost }
      }
    }
    if (Object.keys(tools).length > 0) cost.tools = tools
  }
  if (isAmount(r.cacheReadTokens)) cost.cacheReadTokens = r.cacheReadTokens
  if (r.partial === true) cost.partial = true
  if (r.estimated === true) cost.estimated = true
  if (r.copied === true) cost.copied = true
  return cost
}
