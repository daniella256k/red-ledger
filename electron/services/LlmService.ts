import type {
  LLMMessage,
  AbortHandle,
  LLMMessageContent,
  LLMContentPart,
  ModelInfo,
  ProviderChunk,
  ReasoningEcho,
  ToolDefinition
} from '../lib/providers/base'
import { CONTEXT_FULL_NOTICE, TRUNCATED_REPLY_NOTICE } from '../lib/providers/base'
import { createProvider, getProviderDisplayName } from '../lib/providers/registry'
import { describeError, log, type LogDetails } from '../lib/log'
import { formatToolResultForModel, getToolDefinitions, getToolInfo, getToolParallel, type ToolLimit, type ToolRunOptions } from '../lib/tools/registry'
import {
  GENERATE_IMAGE_TOOL,
  TOOL_IMAGES_NOTE,
  imageGenerationProblem,
  imageIdFor,
  toolResultImages,
  type ToolResultImage
} from '../../src/lib/toolImages'
import { AUDIO_FORMAT_BY_MIME_TYPE, isMediaAttachment } from '../../src/lib/attachments'
import { GENERATE_VIDEO_TOOL, videoGenerationProblem, videoToolParameters } from '../../src/lib/toolVideos'
import { sanitizeGeneratedChatTitle } from '../../src/lib/chatTitle'
import { splitThinkingBlocks } from '../../src/lib/thinking'
import { findMcpServerByPrefix, parseMcpToolName } from '../../src/lib/mcpConfig'
import { detectFileType } from '../lib/fileType'
import { wholeCharacterEnd } from '../lib/textCut'
import { normalizeBaseUrl, reasoningMatches } from '../lib/savedReasoning'
import type { AttachmentBlob } from './ConversationService'
import type {
  LLMRequest,
  StreamChunk,
  ToolCall,
  ProviderName,
  Settings,
  Attachment,
  MediaAttachment,
  TitleGenerationRequest,
  VisionMode,
  ContextUsage,
  CacheUsage,
  SavedReasoning, ReplyCost } from '../../src/types'

// Side-effect imports: each provider self-registers when loaded
import '../lib/providers/openai'
import '../lib/providers/openrouter'
import '../lib/providers/ollama'
import '../lib/providers/lmstudio'
import '../lib/providers/custom'

/** Servers on this computer, whose models report what they can do and load with a window the user can set. */
const LOCAL_PROVIDERS = new Set<ProviderName>(['ollama', 'lmstudio'])

/** Hard ceiling on tool calls the assistant may run in a single turn. */
export const MAX_TOOL_CALLS = 75

/** Saved as a reply's text, before 1.8, when the model wrote no text; it is UI text, never sent. */
const LEGACY_NO_TEXT_PLACEHOLDER = '_(No text response)_'

/**
 * When a message was sent, in the user's local time with its UTC offset and
 * weekday, e.g. "Wednesday, 2026-10-22 09:41 (UTC-05:00)". Null for a
 * timestamp that doesn't parse.
 */
export function formatMessageTime(isoTimestamp: string | undefined, timeZone: string): string | null {
  const date = new Date(isoTimestamp ?? '')
  if (Number.isNaN(date.getTime())) return null

  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'long',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset'
    }).formatToParts(date).map((part) => [part.type, part.value])
  )
  // "GMT-05:00", or plain "GMT" at offset zero.
  const offset = parts.timeZoneName === 'GMT' ? 'UTC+00:00' : parts.timeZoneName.replace('GMT', 'UTC')
  return `${parts.weekday}, ${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} (${offset})`
}

/**
 * Request metadata that opens the system message: the model and provider
 * serving the chat (so the model doesn't guess its identity from training
 * data) and the time zone behind the <sent_at> tag on each user message.
 * It holds no date and the model is locked after a chat's first message, so
 * the system prompt stays cacheable.
 */
export function requestMetadata(model: string, provider: ProviderName, timeZone: string): string {
  return [
    '<request_metadata>',
    `model: ${model}`,
    `provider: ${getProviderDisplayName(provider) ?? provider}`,
    'client: Red Ledger',
    `time_zone: ${timeZone}`,
    '</request_metadata>'
  ].join('\n')
}

/** Whether a tool reaches the network: built-in web tools and tools from HTTP MCP servers. */
function isNetworkTool(name: string, settings: Settings): boolean {
  if (NETWORK_TOOLS.has(name)) return true
  // Custom tools say for themselves: only one for an API on this computer works offline.
  const info = getToolInfo(name)
  if (info?.source === 'custom') return info.network !== false
  const parsed = parseMcpToolName(name)
  if (!parsed) return false
  const server = findMcpServerByPrefix(settings.mcpServers, parsed.server)
  return !!server && server.transport !== 'stdio'
}

/** Running totals at which the assistant is nudged to check whether it still needs tools. */
export const TOOL_CALL_WARNING_THRESHOLDS = [25, 40, 50]
/** Rounds the assistant gets to answer after hitting the limit before the turn is stopped. */
const MAX_ROUNDS_AFTER_TOOL_LIMIT = 2
const DEFAULT_TITLE_MAX_TOKENS = 24
/**
 * How much of the first message a title request sends. Enough to name the
 * chat; a long paste (a log, a document) would otherwise be billed in full
 * just for a few words.
 */
export const TITLE_PROMPT_MAX_CHARS = 2_000
const TITLE_TEMPERATURE = 0.2
const SEARCH_TOOLS_REQUIRING_API_KEYS = new Set(['web_search', 'org_search'])
const ORG_SEARCH_TOOL_NAME = 'org_search'
/** Built-in tools that reach the network; hidden in offline mode. */
const NETWORK_TOOLS = new Set(['web_search', 'org_search', 'wiki_search', 'fetch_url', GENERATE_IMAGE_TOOL, GENERATE_VIDEO_TOOL])

/** web_search and org_search need Search switched on and a Tavily or SerpAPI key to work. */
function hasSearchApiKey(settings: Settings): boolean {
  return !!settings.tavilyApiKey?.trim() || !!settings.serpApiKey?.trim()
}
const TITLE_GENERATION_SYSTEM_PROMPT =
  'Generate a concise chat title for the provided user prompt. Return only the title text in 2 to 6 words. No reasoning, no prefix, no quotes, no markdown, and no trailing punctuation.'

function buildTitleGenerationExtraBody(provider: ProviderName): Record<string, unknown> | undefined {
  if (provider !== 'openrouter') return undefined

  // OpenRouter reasoning models may consume small token budgets with hidden reasoning.
  // Force reasoning off so a 24-token response still returns visible title text.
  return {
    include_reasoning: false,
    reasoning: {
      effort: 'none',
      exclude: true
    }
  }
}

/** What a title request gave: the title, or null and whether the token limit cut it off. */
export interface TitleOutcome {
  title: string | null
  cutOff: boolean
}

/** A tool call that ended in an error goes in the log (the model sees it; the user may not). */
function logToolFailure(call: ToolCall, model: string): void {
  const result = call.result
  if (!result || typeof result !== 'object' || !('error' in result)) return
  const { error, code } = result as { error?: unknown; code?: unknown }
  if (error === undefined || error === null || error === false) return
  log.warn('tool', `${call.name} failed`, {
    model,
    code: typeof code === 'string' ? code : undefined,
    error: typeof error === 'string' ? error : '[non-text error]',
    ms: call.durationMs,
    args: describeToolArguments(call.arguments)
  })
}

/** A tool call's argument names and sizes ("url:42,max_chars:4"), never their values. */
export function describeToolArguments(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const parts = Object.entries(args as Record<string, unknown>).map(([name, value]) => {
    let size: number
    if (typeof value === 'string') size = value.length
    else if (value === undefined) size = 0
    else {
      try {
        size = JSON.stringify(value)?.length ?? 0
      } catch {
        size = 0
      }
    }
    return `${name}:${size}`
  })
  return parts.length > 0 ? parts.join(',') : undefined
}

/** The part of the first message a title request sends: trimmed, at most TITLE_PROMPT_MAX_CHARS, never half a character. */
export function titlePromptText(prompt: string): string {
  const trimmed = prompt.trim()
  if (trimmed.length <= TITLE_PROMPT_MAX_CHARS) return trimmed
  return trimmed.slice(0, wholeCharacterEnd(trimmed, TITLE_PROMPT_MAX_CHARS)).trimEnd()
}

/** Why a title request that didn't fail still gave no title, in words for the log. */
export function describeEmptyTitle(stats: { textChars: number; thinkingChars: number; truncated: boolean }): string {
  if (stats.textChars > 0) return 'the reply had no usable title text'
  if (stats.thinkingChars > 0 && stats.truncated) return 'the model spent its whole token budget reasoning'
  if (stats.truncated) return 'the reply hit the token limit before any text (likely hidden reasoning)'
  if (stats.thinkingChars > 0) return 'the model reasoned and then sent no text'
  return 'the model sent no text'
}

/**
 * Returns a budget notice for the assistant when the running tool call total
 * crosses one of the warning thresholds, otherwise null.
 */
export function buildToolCallBudgetNotice(previousTotal: number, nextTotal: number): string | null {
  if (previousTotal < MAX_TOOL_CALLS && nextTotal >= MAX_TOOL_CALLS) {
    return `[system: tool_call_budget used=${nextTotal} limit=${MAX_TOOL_CALLS}] `
      + 'You have reached the tool call limit for this turn. Tools will no longer run. '
      + 'Answer the user now using the information you already have, and mention anything you could not finish.'
  }

  const crossed = TOOL_CALL_WARNING_THRESHOLDS.filter(
    (threshold) => previousTotal < threshold && nextTotal >= threshold
  )
  if (crossed.length === 0) return null

  return `[system: tool_call_budget used=${nextTotal} limit=${MAX_TOOL_CALLS}] `
    + `You have made ${nextTotal} tool calls this turn. Before calling more tools, check whether you already have enough to answer. `
    + `Only continue if more tool calls are clearly needed. At ${MAX_TOOL_CALLS} tool calls, tools stop running and you must answer with what you have.`
}

/** A round's last tool result with the budget notice after it, live and on replay alike. */
function withBudgetNotice(result: string, notice: string): string {
  return `${result}\n\n${notice}`
}

/** What a past tool call that never returned is replayed with. */
const UNFINISHED_TOOL_RESULT = { error: 'This tool call did not finish: the reply was stopped while it ran.' }
/**
 * A tool still running when the reply was stopped. The turn ends at once
 * rather than waiting on it; whether it got as far as changing anything is
 * unknown (file changes it made can still be undone from the reply).
 */
const STOPPED_TOOL_RESULT = {
  error: 'The reply was stopped while this tool was running, so its result is unknown.',
  code: 'CANCELLED'
}

interface ActiveStream {
  /** The current round's provider request; null while tools run. */
  handle: AbortHandle | null
  /** Stops the tool loop between rounds, where there is no request to abort. */
  cancelled: boolean
  /** Aborted on Stop; tools get its signal so dialogs close and calls end. */
  controller: AbortController
  conversationId: string
}

function newActiveStream(conversationId: string): ActiveStream {
  return { handle: null, cancelled: false, controller: new AbortController(), conversationId }
}

/**
 * Runs one tool call, unless the reply is stopped first: then the call is
 * left to finish on its own (its tool was told through `signal`) and the
 * turn gets STOPPED_TOOL_RESULT right away.
 */
export type ToolExecutor = (tc: ToolCall, signal: AbortSignal, options?: ToolRunOptions) => Promise<ToolCall>

export async function runToolUntilStopped(
  toolExecutor: ToolExecutor,
  tc: ToolCall,
  signal: AbortSignal,
  options?: ToolRunOptions
): Promise<{ toolCall: ToolCall; stopped: boolean }> {
  if (signal.aborted) return { toolCall: { ...tc, result: STOPPED_TOOL_RESULT }, stopped: true }
  const running = toolExecutor(tc, signal, options)
  // A tool that fails after Stop has nobody waiting on it.
  running.catch(() => {})
  let onAbort: (() => void) | undefined
  const stopped = new Promise<null>((resolve) => {
    onAbort = () => resolve(null)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    const finished = await Promise.race([running, stopped])
    return finished
      ? { toolCall: finished, stopped: false }
      : { toolCall: { ...tc, result: STOPPED_TOOL_RESULT }, stopped: true }
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}
/** Most of one round's tool calls that run at once. */
export const MAX_PARALLEL_TOOL_CALLS = 4

/** One of a round's calls as scheduled: alone, or alongside others within its limits. */
interface ScheduledToolCall {
  tc: ToolCall
  index: number
  /** Whether the call actually runs (it is within budget and its tool is available). */
  runs: boolean
  alone: boolean
  limits: ToolLimit[]
}

/**
 * A round's calls in the batches they run in, in order. Each stretch of calls
 * that may run alongside others is one batch, and every other call is a batch
 * of its own, so a read, a write and a read still happen in that order.
 */
export function batchToolCalls<T extends { alone: boolean }>(calls: T[]): T[][] {
  const batches: T[][] = []
  for (const call of calls) {
    const last = batches[batches.length - 1]
    if (!call.alone && last && !last[0].alone) last.push(call)
    else batches.push([call])
  }
  return batches
}

/**
 * Runs items at most `maxAtOnce` at a time, and at most a limit's `max` at a
 * time among items sharing its key. Items start in order, except that one
 * held back by a limit lets later ones go first. Once `stopped()` is true no
 * more start; the promise settles when the started ones have, rejecting with
 * the first failure (which also stops further starts).
 */
export function runWithinLimits<T>(
  items: T[],
  limitsOf: (item: T) => ToolLimit[],
  maxAtOnce: number,
  run: (item: T) => Promise<void>,
  stopped: () => boolean
): Promise<void> {
  const waiting = [...items]
  const inUse = new Map<string, number>()
  let running = 0
  let failure: { error: unknown } | null = null

  return new Promise<void>((resolve, reject) => {
    const pump = () => {
      if (failure || stopped()) waiting.length = 0
      for (let i = 0; i < waiting.length && running < maxAtOnce;) {
        const item = waiting[i]
        const limits = limitsOf(item)
        if (limits.some((limit) => (inUse.get(limit.key) ?? 0) >= Math.max(1, limit.max))) {
          i++
          continue
        }
        waiting.splice(i, 1)
        running++
        for (const limit of limits) inUse.set(limit.key, (inUse.get(limit.key) ?? 0) + 1)
        Promise.resolve()
          .then(() => run(item))
          .catch((error: unknown) => { failure ??= { error } })
          .finally(() => {
            running--
            for (const limit of limits) inUse.set(limit.key, (inUse.get(limit.key) ?? 1) - 1)
            pump()
          })
      }
      if (running === 0 && waiting.length === 0) {
        if (failure) reject(failure.error)
        else resolve()
      }
    }
    pump()
  })
}

/** Share of a known context window a request may fill before the oldest tool results are shortened. */
const CONTEXT_FILL_LIMIT = 0.85
/** How much of a shortened tool result is kept. */
const SHORTENED_RESULT_PREVIEW_CHARS = 2_000
const SHORTENED_RESULT_NOTE =
  'This earlier tool result was shortened to fit the context window. Call the tool again if you need all of it.'

/**
 * A tool call id unique within the request: a model can leave ids out or
 * repeat them, within a round or across turns. Live calls go through this as
 * replayed ones do, so a reply replays with the ids it was sent with.
 */
function uniqueToolCallId(id: string, usedIds: Set<string>): string {
  let candidate = id
  for (let n = 1; !candidate || usedIds.has(candidate); n++) {
    candidate = `call_replay_${usedIds.size + n}`
  }
  usedIds.add(candidate)
  return candidate
}

/**
 * A reply's tool calls in the rounds the model made them, in order. Calls
 * record their round; a call without one (left unfinished by Stop, or saved
 * before rounds were recorded) belongs with the call before it when they sit
 * at the same place in the text, and otherwise starts a round of its own
 * there. Calls at one place in the text can still be several rounds: a round
 * with no text before it starts where the last one did.
 */
function groupToolRounds(toolCalls: ToolCall[], offsetOf: (tc: ToolCall) => number): ToolCall[][] {
  // Array sort is stable, so calls at one place keep the order they were made in.
  const ordered = [...toolCalls].sort((a, b) => offsetOf(a) - offsetOf(b))
  const rounds: ToolCall[][] = []
  let previous: { key: string; offset: number } | null = null

  for (const tc of ordered) {
    const offset = offsetOf(tc)
    const key: string = typeof tc.round === 'number'
      ? `round:${tc.round}`
      : previous && previous.offset === offset ? previous.key : `offset:${offset}`
    if (!previous || previous.key !== key) rounds.push([])
    rounds[rounds.length - 1].push(tc)
    previous = { key, offset }
  }
  return rounds
}

/**
 * The images a round's tool calls made, as a user message to follow the
 * round's tool results (tool results can only hold text). Null when the
 * round made none, or all of them have since been removed. Live rounds and
 * replayed ones build it alike, so the provider's prompt cache still matches.
 */
export function buildToolImagesMessage(
  toolCalls: ToolCall[],
  imageUrl: (image: ToolResultImage) => string | null
): LLMMessage | null {
  const parts: LLMContentPart[] = []
  for (const tc of toolCalls) {
    for (const { image, label } of toolResultImages(tc)) {
      const url = imageUrl(image)
      if (!url) continue
      parts.push({ type: 'text', text: label }, { type: 'image_url', image_url: { url } })
    }
  }
  if (parts.length === 0) return null
  return { role: 'user', content: [{ type: 'text', text: TOOL_IMAGES_NOTE }, ...parts] }
}

/** Which of a replayed reply's assistant messages wants its reasoning. */
export interface PastReasoningSlot {
  /** Position among the reply's assistant messages, from 0. */
  index: number
  /** The model round its tool calls record; null for the closing text, or calls saved without one. */
  round: number | null
  /** The closing text, which the reply's last round wrote. */
  final: boolean
}

/**
 * Where a replayed reply's reasoning comes from: its saved blocks, looked up
 * per message, or (chats saved before 1.10, DeepSeek only) its stretches of
 * thinking in order, sent as `reasoning_content`.
 */
export type PastReasoning = string[] | ((slot: PastReasoningSlot) => ReasoningEcho | undefined)

/**
 * Looks up a reply's saved blocks: a tool round's by the round its calls
 * record, the closing text's from the last round. With `fillEmpty`, a message
 * without any gets an empty `reasoning_content` (DeepSeek rejects earlier tool
 * rounds without the field).
 */
export function savedReasoningLookup(saved: SavedReasoning, fillEmpty = false): PastReasoning {
  return ({ round, final }) => {
    const entry = final
      ? saved.rounds.find((r) => r.final)
      : round === null ? undefined : saved.rounds.find((r) => r.round === round && !r.final)
    return entry?.reasoning ?? (fillEmpty ? { reasoning_content: '' } : undefined)
  }
}

/**
 * An earlier assistant reply as the exchange the model actually had: each
 * round's text with its tool calls, the full tool results, then the closing
 * text. Rounds come from the round each call records, and where it happened
 * in the reply text (contentOffset); calls stored without one ran before any
 * text. A round that crossed a tool budget threshold gets the same budget
 * notice the live request carried, so the replayed chat matches what the
 * provider has cached.
 *
 * With `reasoning`, each assistant message carries its round's reasoning
 * fields (see PastReasoning) after the others, where the live request had
 * them, so the message is byte for byte what the provider saw.
 *
 * With `toolImagesMessage`, a round whose calls made images (for a model
 * that can see them) is followed by them, as the live loop sent them.
 */
export function buildPastReplyMessages(
  content: string,
  toolCalls: ToolCall[] | undefined,
  usedIds: Set<string> = new Set(),
  reasoning?: PastReasoning,
  toolImagesMessage?: (round: ToolCall[]) => LLMMessage | null
): LLMMessage[] {
  let assistantCount = 0
  const reasoningFor = (round: number | null, final: boolean): ReasoningEcho => {
    const index = assistantCount++
    if (!reasoning) return {}
    if (Array.isArray(reasoning)) return { reasoning_content: reasoning[index] ?? '' }
    return reasoning({ index, round, final }) ?? {}
  }

  if (!toolCalls || toolCalls.length === 0) return [{ role: 'assistant', content, ...reasoningFor(null, true) }]

  const offsetOf = (tc: ToolCall) => Math.min(Math.max(tc.contentOffset ?? 0, 0), content.length)
  const messages: LLMMessage[] = []
  let cursor = 0
  // Counted as the live loop counts (see orchestrateStream).
  let totalToolCalls = 0

  for (const round of groupToolRounds(toolCalls, offsetOf)) {
    const offset = offsetOf(round[0])
    const previousTotal = totalToolCalls
    totalToolCalls += Math.min(round.length, Math.max(0, MAX_TOOL_CALLS - totalToolCalls))
    const budgetNotice = buildToolCallBudgetNotice(previousTotal, totalToolCalls)

    const ids = round.map((tc) => uniqueToolCallId(tc.id, usedIds))
    const roundNumber = round.find((tc) => typeof tc.round === 'number')?.round ?? null
    messages.push({
      role: 'assistant',
      content: content.slice(cursor, offset) || null,
      tool_calls: round.map((tc, k) => ({
        id: ids[k],
        type: 'function' as const,
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) }
      })),
      ...reasoningFor(roundNumber, false)
    })
    round.forEach((tc, k) => {
      const result = formatToolResultForModel(tc.name, tc.result === undefined ? UNFINISHED_TOOL_RESULT : tc.result)
      messages.push({
        role: 'tool',
        content: budgetNotice && k === round.length - 1 ? withBudgetNotice(result, budgetNotice) : result,
        tool_call_id: ids[k]
      })
    })
    const imagesMessage = toolImagesMessage?.(round)
    if (imagesMessage) messages.push(imagesMessage)
    cursor = offset
  }

  const closingText = content.slice(cursor)
  if (closingText.trim().length > 0) messages.push({ role: 'assistant', content: closingText, ...reasoningFor(null, true) })
  return messages
}

/**
 * Servers whose thinking models need earlier turns' reasoning sent back
 * whenever a request carries tools (DeepSeek answers 400 without it).
 */
const REASONING_REPLAY_HOSTS = ['deepseek.com']

export function needsReasoningReplay(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return REASONING_REPLAY_HOSTS.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
  } catch {
    return false
  }
}

/**
 * Safety net for very long chats: shortens the oldest tool results, in place,
 * until the request is estimated to fit the model's context window. Only runs
 * when the window is known; otherwise every result is sent in full.
 * Returns how many results were shortened.
 */
export function fitToolResultsToContext(
  messages: LLMMessage[],
  tools: ToolDefinition[],
  contextLength: number | null
): number {
  if (!contextLength) return 0

  const limit = contextLength * CONTEXT_FILL_LIMIT
  let estimate = estimateUsage(messages, tools, '').promptTokens
  let shortened = 0

  for (const message of messages) {
    if (estimate <= limit) break
    if (message.role !== 'tool' || typeof message.content !== 'string') continue
    if (message.content.length <= SHORTENED_RESULT_PREVIEW_CHARS * 2) continue

    const replacement = JSON.stringify({
      shortened: true,
      note: SHORTENED_RESULT_NOTE,
      preview: message.content.slice(0, SHORTENED_RESULT_PREVIEW_CHARS)
    })
    estimate -= Math.ceil((message.content.length - replacement.length) / ESTIMATED_CHARS_PER_TOKEN)
    message.content = replacement
    shortened += 1
  }

  return shortened
}

/**
 * Leaves out the oldest messages (after the system message) until the request
 * fits the context window, keeping each tool result with the call it answers.
 * Returns how many messages were left out.
 */
export function dropOldestToFit(messages: LLMMessage[], extra: LLMMessage[], contextLength: number | null): number {
  if (!contextLength) return 0
  const limit = contextLength * CONTEXT_FILL_LIMIT
  let dropped = 0
  while (messages.length > 2 && estimateUsage([...messages, ...extra], [], '').promptTokens > limit) {
    messages.splice(1, 1)
    dropped += 1
    // A tool result can't start the history without the call it answers.
    while (messages.length > 2 && messages[1].role === 'tool') {
      messages.splice(1, 1)
      dropped += 1
    }
  }
  return dropped
}

/** How a compaction summary is put in front of the model, inside the system prompt. */
export function summaryNote(summary: string): string {
  return [
    'This chat was compacted: earlier messages were replaced by the summary below, which the assistant wrote. Treat it as what was said and done before the messages that follow.',
    '<conversation_summary>',
    summary,
    '</conversation_summary>'
  ].join('\n')
}

/** The request for a summary, sent after the chat itself. */
export function compactionPrompt(): string {
  const lines = [
    'Write a summary of this conversation so far. It will replace the earlier messages, so the conversation can continue from it without them. Do not reply to the conversation and do not call tools; write only the summary.',
    '',
    'Keep everything needed to carry on the work:',
    '- What the user wants: goals, requirements, constraints and preferences, in their own terms.',
    '- Decisions made and why, and anything ruled out.',
    '- Key facts, figures, quotes and findings, with their sources (URLs, file paths, document names).',
    '- Workspace files read, created or changed, and what changed in them.',
    '- Where the work stands: what is done, what is in progress, open questions and next steps.',
    '',
    'Be specific and complete rather than short: names, numbers and paths matter more than prose. Use headings and bullet points.'
  ]
  return lines.join('\n')
}

/**
 * Adds one request's prompt cache counts to the turn's. Requests whose
 * provider said nothing about its cache leave the total as it was, so a
 * provider without caching reports no cache use at all (null).
 */
export function addCacheUsage(total: CacheUsage | null, usage: ContextUsage): CacheUsage | null {
  if (usage.cachedTokens === undefined && usage.cacheWriteTokens === undefined) return total
  const base = total ?? { requests: 0, promptTokens: 0, readTokens: 0, writeTokens: 0 }
  return {
    requests: base.requests + 1,
    promptTokens: base.promptTokens + usage.promptTokens,
    readTokens: base.readTokens + (usage.cachedTokens ?? 0),
    writeTokens: base.writeTokens + (usage.cacheWriteTokens ?? 0)
  }
}

/** Tools whose results can carry what they cost (`cost_usd`, US dollars). */
export const COSTED_TOOLS: ReadonlySet<string> = new Set([GENERATE_IMAGE_TOOL, GENERATE_VIDEO_TOOL])

/** A reply with nothing spent yet. */
export function emptyReplyCost(): ReplyCost {
  return { total: 0, requests: 0, costedRequests: 0, modelCost: 0, promptTokens: 0, completionTokens: 0 }
}

/** Whether any part of a reply's cost was reported, so there is something to show. */
export function hasReportedCost(cost: ReplyCost): boolean {
  return cost.costedRequests > 0 || Object.values(cost.tools ?? {}).some((tool) => tool.costed > 0)
}

/** Something was spent that reported no cost, so the total is only a floor. */
function withPartial(cost: ReplyCost): ReplyCost {
  const unknownTool = Object.values(cost.tools ?? {}).some((tool) => tool.costed < tool.calls)
  const partial = cost.costedRequests < cost.requests || unknownTool
  const next = { ...cost }
  if (partial) next.partial = true
  else delete next.partial
  return next
}

/**
 * Adds one model request to the reply's cost, like addCacheUsage: `usage`
 * is what the request reported, null when it ended (stopped or failed)
 * before saying. A request without a cost makes the total partial.
 */
export function addRequestCost(total: ReplyCost, usage: ContextUsage | null): ReplyCost {
  const next: ReplyCost = { ...total, requests: total.requests + 1 }
  if (usage?.cost !== undefined) {
    next.costedRequests += 1
    next.modelCost += usage.cost
    next.total += usage.cost
    next.promptTokens += usage.promptTokens
    next.completionTokens += usage.completionTokens
    if (usage.cachedTokens !== undefined) next.cacheReadTokens = (total.cacheReadTokens ?? 0) + usage.cachedTokens
  }
  return withPartial(next)
}

/**
 * Adds a finished tool call to the reply's cost. Only generation tools cost
 * money, and only when they made something: a failed call adds nothing, a
 * successful one without `cost_usd` makes the total partial.
 */
export function addToolCost(total: ReplyCost, toolName: string, result: unknown): ReplyCost {
  if (!COSTED_TOOLS.has(toolName)) return total
  const record = result && typeof result === 'object' ? result as Record<string, unknown> : null
  if (record?.success !== true) return total
  const cost = typeof record.cost_usd === 'number' && Number.isFinite(record.cost_usd) && record.cost_usd >= 0
    ? record.cost_usd
    : undefined
  const previous = total.tools?.[toolName] ?? { calls: 0, costed: 0, cost: 0 }
  const tool = {
    calls: previous.calls + 1,
    costed: previous.costed + (cost !== undefined ? 1 : 0),
    cost: previous.cost + (cost ?? 0)
  }
  return withPartial({
    ...total,
    total: total.total + (cost ?? 0),
    tools: { ...total.tools, [toolName]: tool }
  })
}

/** Rough tokens-per-character ratio for text when the provider reports no usage. */
const ESTIMATED_CHARS_PER_TOKEN = 4
/** Rough flat cost per image part; real costs vary by provider and image size. */
const ESTIMATED_TOKENS_PER_IMAGE = 1000
/**
 * Bytes of audio per token, from Gemini's 32 tokens a second: a 128 kbps file,
 * or for uncompressed formats 16-bit sound between voice and CD quality.
 */
const ESTIMATED_AUDIO_BYTES_PER_TOKEN = 500
const ESTIMATED_RAW_AUDIO_BYTES_PER_TOKEN = 3000
const RAW_AUDIO_FORMATS = new Set(['wav', 'aiff'])
const CONTEXT_LENGTH_CACHE_MS = 10 * 60_000
/**
 * Longest a turn's first request waits on the context window lookup. A slower
 * lookup still fills the cache for the next turn.
 */
const CONTEXT_LENGTH_TIMEOUT_MS = 3_000

/**
 * Readable reasoning a message carries back to the model. Models that keep
 * earlier reasoning in context (recent Claude models) read it as input.
 * Signatures and encrypted blocks aren't counted: their size says little
 * about their tokens.
 */
function reasoningChars(message: LLMMessage): number {
  let chars = (message.reasoning_content?.length ?? 0) + (message.reasoning?.length ?? 0)
  for (const detail of message.reasoning_details ?? []) {
    if (!detail || typeof detail !== 'object') continue
    const record = detail as Record<string, unknown>
    if (typeof record.text === 'string') chars += record.text.length
    if (typeof record.summary === 'string') chars += record.summary.length
  }
  return chars
}

/**
 * Token estimate for a request the provider gave no usage for: the text of
 * every message, tool call, readable reasoning sent back and tool
 * definition, at ~4 characters per token.
 */
export function estimateUsage(messages: LLMMessage[], tools: ToolDefinition[], replyText: string): ContextUsage {
  let chars = JSON.stringify(tools).length
  let mediaTokens = 0

  for (const message of messages) {
    if (typeof message.content === 'string') {
      chars += message.content.length
    } else if (message.content) {
      for (const part of message.content) {
        if (part.type === 'text') chars += part.text.length
        else if (part.type === 'image_url') mediaTokens += ESTIMATED_TOKENS_PER_IMAGE
        else {
          const { data, format } = part.input_audio
          mediaTokens += Math.ceil(data.length * 3 / 4
            / (RAW_AUDIO_FORMATS.has(format) ? ESTIMATED_RAW_AUDIO_BYTES_PER_TOKEN : ESTIMATED_AUDIO_BYTES_PER_TOKEN))
        }
      }
    }
    for (const toolCall of message.tool_calls ?? []) {
      chars += toolCall.function.name.length + toolCall.function.arguments.length
    }
    chars += reasoningChars(message)
  }

  return {
    promptTokens: Math.ceil(chars / ESTIMATED_CHARS_PER_TOKEN) + mediaTokens,
    completionTokens: Math.ceil(replyText.length / ESTIMATED_CHARS_PER_TOKEN),
    contextLength: null,
    estimated: true
  }
}

const TOOL_LIMIT_REACHED_ERROR =
  `Tool call limit reached (${MAX_TOOL_CALLS} this turn). This tool was not run. `
  + 'Answer the user now using the information you already have, and mention anything you could not finish.'

/**
 * Interface for sending stream chunks to the renderer.
 * In production: wraps win.webContents.send(channel, chunk).
 * In tests: a mock.
 */
export interface StreamSink {
  send(chunk: StreamChunk): void
  /**
   * The reply's reasoning blocks so far, after each round that returned any,
   * for saving with the reply (main process only; never sent to the page).
   */
  saveReasoning?(reasoning: SavedReasoning): void
}

/**
 * Domain service for LLM streaming orchestration.
 * Owns provider factory, multi-round tool use loop, and system prompt assembly.
 * No Electron imports — dialogs and window access are injected.
 */
export class LlmService {
  private getSettings: () => Settings
  private getSystemPrompt: (conversationId: string) => string
  private getAttachmentBlob: (blobId: string) => AttachmentBlob | null
  private timeZone: string
  /**
   * In-flight turns by channel (see ActiveStream).
   */
  private activeStreams = new Map<string, ActiveStream>()
  /** Context windows and capabilities by provider + base URL + model, so each turn doesn't refetch model listings. */
  private contextLengthCache = new Map<string, { value: ModelInfo; expiresAt: number }>()

  constructor(deps: {
    getSettings: () => Settings
    /** Builds the system prompt from the conversation's own context profile. */
    getSystemPrompt: (conversationId: string) => string
    /** Bytes of a saved image or recording, which messages refer to by id. */
    getAttachmentBlob?: (blobId: string) => AttachmentBlob | null
    /** IANA time zone for message times; defaults to this computer's. */
    timeZone?: string
  }) {
    this.getSettings = deps.getSettings
    this.getSystemPrompt = deps.getSystemPrompt
    this.getAttachmentBlob = deps.getAttachmentBlob ?? (() => null)
    this.timeZone = deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  }

  /** The per-model Vision switch; 'auto' unless set. */
  private visionMode(settings: Settings, provider: ProviderName, model: string): VisionMode {
    return settings.providers?.[provider]?.modelOptions?.[model]?.vision ?? 'auto'
  }

  /**
   * Whether pictures the user attaches go to the model as images. On Auto,
   * cloud and custom servers get them unless the server says the model takes
   * no images; a local model only when its server says it has vision.
   */
  private acceptsImages(settings: Settings, provider: ProviderName, model: string, info: ModelInfo): boolean {
    const mode = this.visionMode(settings, provider, model)
    if (mode !== 'auto') return mode === 'on'
    return LOCAL_PROVIDERS.has(provider) ? info.capabilities.vision === true : info.capabilities.vision !== false
  }

  /**
   * Whether recordings the user attaches go to the model, by the same rule as
   * images on Auto: unless the server says the model takes no audio, or for a
   * local model only when its server says it does.
   */
  private acceptsAudio(provider: ProviderName, info: ModelInfo): boolean {
    return LOCAL_PROVIDERS.has(provider) ? info.capabilities.audio === true : info.capabilities.audio !== false
  }

  /**
   * Whether the model is shown images its tools made (drawings, generated
   * pictures). Stricter than for attachments: these come unasked, and a model
   * that can't take images would fail the turn, so on Auto only when the
   * server says the model takes images.
   */
  private showsToolImages(settings: Settings, provider: ProviderName, model: string, info: ModelInfo): boolean {
    const mode = this.visionMode(settings, provider, model)
    if (mode !== 'auto') return mode === 'on'
    return info.capabilities.vision === true
  }

  /** A stored tool image as a data: URL for the provider; null when it was removed. */
  private toolImageUrl(image: ToolResultImage): string | null {
    const blob = this.getAttachmentBlob(image.blobId)
    return blob ? `data:${blob.mimeType};base64,${blob.data.toString('base64')}` : null
  }

  /** The context window set for a local model, or undefined (left to its server). */
  private contextWindowSetting(settings: Settings, provider: ProviderName, model: string): number | undefined {
    if (!LOCAL_PROVIDERS.has(provider)) return undefined
    return settings.providers?.[provider]?.modelOptions?.[model]?.contextWindow
  }

  /**
   * The window requests are fitted to. Ollama loads the model with the set
   * window (num_ctx on every request). LM Studio loads with it only when the
   * model isn't loaded yet, so a loaded copy's own window wins.
   */
  private effectiveContextLength(provider: ProviderName, info: ModelInfo, windowSetting: number | undefined): number | null {
    if (provider === 'ollama' && windowSetting) return windowSetting
    return info.contextLength ?? windowSetting ?? null
  }

  /**
   * The tools this model gets. The per-model switch: Off sends none, On all,
   * and Auto (the default) all unless the server says the model can't use them.
   */
  private toolsFor(settings: Settings, provider: ProviderName, model: string, info: ModelInfo): ToolDefinition[] {
    const mode = settings.providers?.[provider]?.modelOptions?.[model]?.tools ?? 'auto'
    if (mode === 'off' || (mode === 'auto' && info.capabilities.tools === false)) return []
    return this.availableTools(settings)
  }

  /** The image or recording as a data: URL, or null if it was removed or is missing. */
  private mediaDataUrl(media: MediaAttachment): string | null {
    if (media.removed) return null
    if (typeof media.dataUrl === 'string' && media.dataUrl.length > 0) return media.dataUrl
    if (!media.blobId) return null
    const blob = this.getAttachmentBlob(media.blobId)
    return blob ? `data:${blob.mimeType};base64,${blob.data.toString('base64')}` : null
  }

  private countLines(content: string): number {
    if (content.length === 0) return 0
    const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const splitLines = normalized.split('\n')
    return normalized.endsWith('\n')
      ? Math.max(1, splitLines.length - 1)
      : splitLines.length
  }

  private escapeTagAttribute(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/'/g, '&#39;')
  }

  /** Each attached text file as a tagged block: name, detected type and size, then the content. */
  private buildTextAttachmentBlocks(attachments: Attachment[]): string[] {
    return attachments
      .filter((attachment) => !isMediaAttachment(attachment))
      .map((attachment) => {
        const name = this.escapeTagAttribute(attachment.name)
        const type = this.escapeTagAttribute(detectFileType(attachment.name))
        const bytes = Buffer.byteLength(attachment.content, 'utf8')
        const lines = this.countLines(attachment.content)
        const content = attachment.content
        const contentWithClosingNewline = content.length > 0 && !content.endsWith('\n') && !content.endsWith('\r')
          ? `${content}\n`
          : content

        return `<attached_file name="${name}" type="${type}" lines="${lines}" bytes="${bytes}">\n${contentWithClosingNewline}</attached_file>`
      })
  }

  private withDynamicToolDescriptions(tools: ToolDefinition[], settings: Settings): ToolDefinition[] {
    return tools.map((tool) => {
      // The chosen video model's clip lengths, shapes and frame options.
      if (tool.function.name === GENERATE_VIDEO_TOOL) {
        return { ...tool, function: { ...tool.function, parameters: videoToolParameters(settings.videoGeneration) } }
      }
      if (tool.function.name !== ORG_SEARCH_TOOL_NAME) return tool

      return {
        ...tool,
        function: {
          ...tool.function,
          description: this.buildOrgSearchToolDescription(settings.orgSite)
        }
      }
    })
  }

  private buildOrgSearchToolDescription(orgSite: string | undefined): string {
    const rawSite = typeof orgSite === 'string'
      ? orgSite.trim().replace(/\s+/g, ' ')
      : ''
    const normalizedSite = this.normalizeOrgSite(orgSite)

    if (!rawSite) {
      return 'Search the web with a user-configured organization site filter. Current org_search site setting: not set. Use this when the user asks for source-scoped web results. Returns titles, URLs and snippets; read the most relevant with fetch_url.'
    }

    if (!normalizedSite) {
      return `Search the web with a user-configured organization site filter. Current org_search site setting: "${rawSite}" (currently not normalized to a valid hostname). Use this when the user asks for this configured source. Returns titles, URLs and snippets; read the most relevant with fetch_url.`
    }

    return `Search the web with a user-configured organization site filter. Current org_search site setting: "${rawSite}" (effective filter: site:${normalizedSite}). Use this when the user asks to search ${normalizedSite} or this configured source. Returns titles, URLs and snippets; read the most relevant with fetch_url.`
  }

  private normalizeOrgSite(orgSite: string | undefined): string | null {
    if (!orgSite) return null

    const trimmed = orgSite.trim()
    if (!trimmed) return null

    const withoutPrefix = trimmed.replace(/^site:/i, '').trim()
    if (!withoutPrefix) return null

    const [firstToken] = withoutPrefix.split(/\s+/)
    if (!firstToken) return null

    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(firstToken)
      ? firstToken
      : `https://${firstToken}`

    try {
      const parsed = new URL(candidate)
      return parsed.hostname.trim().toLowerCase() || null
    } catch {
      const fallbackHost = firstToken.split('/')[0]?.trim().toLowerCase()
      return fallbackHost || null
    }
  }

  /**
   * A user turn in the order models are trained to read: when it was sent,
   * then the attachments (each image after a "Image N: name" label, each
   * recording likewise, then the text files), and the user's own words last.
   * Plain text unless it carries images or audio the model can take; one it
   * can't take leaves a note in its place.
   */
  private buildUserMessageContent(
    content: string,
    attachments: Attachment[] | undefined,
    accepts: { images: boolean; audio: boolean },
    sentAt: string | null,
    withImageIds = false
  ): LLMMessageContent {
    const parts: LLMContentPart[] = []
    let text: string[] = sentAt ? [`<sent_at>${sentAt}</sent_at>`] : []
    const flushText = () => {
      if (text.length > 0) parts.push({ type: 'text', text: text.join('\n\n') })
      text = []
    }

    const images = (attachments ?? []).filter((attachment) => attachment.kind === 'image')
    images.forEach((image, index) => {
      // With generate_image offered, the model can pass an attached picture on to edit.
      const id = withImageIds && image.blobId && !image.removed ? ` (image_id: ${imageIdFor(image.blobId)})` : ''
      const label = `Image ${index + 1}: ${image.name}${id}`
      const url = this.mediaDataUrl(image)
      if (!url) {
        text.push(`${label} [removed by the user to free space]`)
      } else if (!accepts.images) {
        text.push(`${label} [not shown: this model didn't report image support]`)
      } else {
        text.push(label)
        flushText()
        parts.push({ type: 'image_url', image_url: { url } })
      }
    })

    const recordings = (attachments ?? []).filter((attachment) => attachment.kind === 'audio')
    recordings.forEach((recording, index) => {
      const label = `Audio ${index + 1}: ${recording.name}`
      const url = this.mediaDataUrl(recording)
      if (!url) {
        text.push(`${label} [removed by the user to free space]`)
      } else if (!accepts.audio) {
        text.push(`${label} [not sent: this model didn't report audio support]`)
      } else {
        text.push(label)
        flushText()
        parts.push({
          type: 'input_audio',
          input_audio: { data: url.slice(url.indexOf(',') + 1), format: AUDIO_FORMAT_BY_MIME_TYPE[recording.mimeType] }
        })
      }
    })

    text.push(...this.buildTextAttachmentBlocks(attachments ?? []))
    if (content.trim().length > 0) text.push(content)
    flushText()

    if (parts.length === 0) return content
    return parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts
  }

  /**
   * Main streaming orchestration loop.
   * Handles multi-round tool use: when the LLM makes tool calls, we execute
   * them, append the results to the conversation, and re-stream so the LLM
   * can respond to the tool output.
   */
  async orchestrateStream(
    request: LLMRequest,
    channel: string,
    sink: StreamSink,
    toolExecutor: ToolExecutor
  ): Promise<void> {
    const provider = this.createProvider(request.provider)
    const settings = this.getSettings()
    const windowSetting = this.contextWindowSetting(settings, request.provider, request.model)
    let totalToolCalls = 0
    let roundsAfterToolLimit = 0
    // Prompt cache use over the turn's requests, when the provider reports it.
    let cache: CacheUsage | null = null
    // What the turn's requests and tools cost, sent after each addition so a
    // stopped reply keeps what was known.
    let cost = emptyReplyCost()
    const sendCost = () => {
      if (hasReportedCost(cost)) sink.send({ type: 'cost', cost })
    }
    // Each round's reasoning, saved with the reply so later turns replay it unchanged.
    const savedReasoning: SavedReasoning = {
      v: 1,
      provider: request.provider,
      baseUrl: normalizeBaseUrl(settings.providers?.[request.provider]?.baseUrl),
      model: request.model,
      rounds: []
    }

    // Tracked from the start so Stop ends the turn at any point: during the
    // context window lookup below, between rounds, and while tools run.
    const stream = newActiveStream(request.conversationId)
    this.activeStreams.set(channel, stream)

    try {
      // Known before the first request so a long chat is shortened even on its
      // first turn after launch, and so the model only gets tools and images
      // it can use; cached, and capped at a few seconds when not.
      const info = await this.lookupModelInfo(request.provider, request.model)
      if (stream.cancelled) {
        sink.send({ type: 'done' })
        return
      }
      let contextLength = this.effectiveContextLength(request.provider, info, windowSetting)
      const tools = this.toolsFor(settings, request.provider, request.model, info)
      const availableToolNames = new Set(tools.map((tool) => tool.function.name))
      const imagesShownToModel = this.showsToolImages(settings, request.provider, request.model, info)
      // Every tool call id in the request, replayed and live: a model can
      // repeat an id or leave it empty, so live calls get the id replay would
      // give them, and a later turn's replay matches this request exactly.
      const toolCallIds = new Set<string>()
      const messages = this.buildHistory(request, settings, {
        accepts: {
          images: this.acceptsImages(settings, request.provider, request.model, info),
          audio: this.acceptsAudio(request.provider, info)
        },
        showsToolImages: imagesShownToModel,
        imageIds: availableToolNames.has(GENERATE_IMAGE_TOOL) || availableToolNames.has(GENERATE_VIDEO_TOOL)
      }, toolCallIds)

      for (let round = 1; ; round++) {
        // Every round: one turn's own tool results can outgrow the window.
        const shortenedResults = fitToolResultsToContext(messages, tools, contextLength)
        if (shortenedResults > 0) {
          sink.send({
            type: 'notice',
            content: `Shortened ${shortenedResults} older tool result${shortenedResults === 1 ? '' : 's'} so this chat fits the model's context window.`
          })
        }

        const collectedToolCalls: ToolCall[] = []
        let textAccumulated = ''
        let reportedUsage: ContextUsage | null = null
        let reasoningEcho: ReasoningEcho | null = null

        const streamDone = await new Promise<'done' | 'tool_calls' | 'error'>((resolve) => {
          stream.handle = provider.sendStreaming({
            messages,
            model: request.model,
            tools,
            temperature: request.temperature,
            maxTokens: request.maxTokens ?? (settings.maxTokensEnabled ? settings.maxTokens : undefined),
            reasoningEffort: settings.reasoningEffort,
            // Every round resends the chat so far; the provider can serve that prefix from its cache.
            cacheKey: request.conversationId,
            ...(windowSetting ? { contextWindow: windowSetting } : {}),
            onChunk: (chunk: ProviderChunk) => {
              switch (chunk.type) {
                case 'thinking':
                case 'notice':
                  sink.send(chunk)
                  break

                case 'reasoning_echo':
                  // Kept for the tool-call message below; never shown.
                  reasoningEcho = chunk.reasoning
                  break

                case 'usage':
                  // Held back: the renderer gets one figure for the whole turn.
                  if (chunk.usage) reportedUsage = chunk.usage
                  break

                case 'text':
                  textAccumulated += chunk.content || ''
                  sink.send(chunk)
                  break

                case 'tool_call':
                  if (chunk.toolCall) {
                    // Unique before anything stores it: results find their call by id.
                    const toolCall = { ...chunk.toolCall, id: uniqueToolCallId(chunk.toolCall.id, toolCallIds) }
                    collectedToolCalls.push(toolCall)
                    sink.send({ ...chunk, toolCall })
                  } else {
                    sink.send(chunk)
                  }
                  break

                case 'error':
                  sink.send(chunk)
                  resolve('error')
                  break

                case 'done':
                  if (collectedToolCalls.length > 0) {
                    resolve('tool_calls')
                  } else {
                    resolve('done')
                  }
                  break
              }
            }
          })
        })

        stream.handle = null
        const roundUsage = reportedUsage as ContextUsage | null
        if (roundUsage) cache = addCacheUsage(cache, roundUsage)
        cost = addRequestCost(cost, roundUsage)
        sendCost()

        // A local model that wasn't loaded before the first request is now, so
        // its server can say what window it was loaded with.
        if (round === 1 && contextLength === null && streamDone !== 'error' && !stream.cancelled
          && LOCAL_PROVIDERS.has(request.provider)) {
          contextLength = this.effectiveContextLength(
            request.provider,
            await this.lookupModelInfo(request.provider, request.model),
            windowSetting
          )
        }

        // Saved before any tool runs, so a reply stopped mid-round keeps it. A
        // round that ended without tool calls wrote the closing text.
        const roundReasoning = reasoningEcho as ReasoningEcho | null
        if (roundReasoning && streamDone !== 'error') {
          savedReasoning.rounds.push({ round, ...(streamDone === 'done' ? { final: true as const } : {}), reasoning: roundReasoning })
          sink.saveReasoning?.({ ...savedReasoning, rounds: [...savedReasoning.rounds] })
        }

        if (streamDone === 'done' && !stream.cancelled) {
          // The final round's request holds the whole turn, so it is the turn's peak context use.
          const usage = roundUsage ?? estimateUsage(messages, tools, textAccumulated)
          sink.send({ type: 'usage', usage: { ...usage, contextLength, ...(cache ? { cache } : {}) } })
        }

        if (streamDone === 'error' || streamDone === 'done' || stream.cancelled) {
          sink.send({ type: 'done' })
          return
        }

        // streamDone === 'tool_calls' — execute each tool (within budget) and loop.
        // Once the hard limit is hit, further calls get an error result asking the
        // assistant to wrap up; if it keeps calling tools anyway, stop the turn.
        const previousToolCalls = totalToolCalls
        const remainingBudget = Math.max(0, MAX_TOOL_CALLS - totalToolCalls)
        if (remainingBudget === 0) {
          roundsAfterToolLimit += 1
          if (roundsAfterToolLimit > MAX_ROUNDS_AFTER_TOOL_LIMIT) {
            sink.send({
              type: 'error',
              error: `Tool call limit (${MAX_TOOL_CALLS}) reached and the assistant kept calling tools. Stopped this turn.`
            })
            sink.send({ type: 'done' })
            return
          }
        }
        totalToolCalls += Math.min(collectedToolCalls.length, remainingBudget)
        if (previousToolCalls < MAX_TOOL_CALLS && totalToolCalls >= MAX_TOOL_CALLS) {
          sink.send({
            type: 'notice',
            content: `Tool call limit (${MAX_TOOL_CALLS}) reached. The assistant was asked to wrap up with what it has.`
          })
        }

        // Append the assistant's response (with tool_calls) to the conversation,
        // with its reasoning, so the model picks up where it left off.
        const assistantMessage: LLMMessage = {
          role: 'assistant',
          content: textAccumulated || null,
          tool_calls: collectedToolCalls.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments)
            }
          })),
          ...(reasoningEcho ?? {})
        }
        messages.push(assistantMessage)

        // Run the round's calls: stretches of calls that may run alongside
        // each other overlap (within their limits), and every other call runs
        // alone, so they still happen in the order the model asked for them.
        // Results reach the renderer as they finish; the model reads them in
        // call order, which keeps its prompt cache matching on later rounds.
        const budgetNotice = buildToolCallBudgetNotice(previousToolCalls, totalToolCalls)
        // Read now, not at the turn's start: Strict Mode asks before each read.
        const strictMode = this.getSettings().strictMode === true
        const scheduled: ScheduledToolCall[] = collectedToolCalls.map((tc, index) => {
          const runs = index < remainingBudget && availableToolNames.has(tc.name)
          // Calls that don't run answer at once, so they go alongside anything.
          if (!runs) return { tc, index, runs, alone: false, limits: [] }
          const parallel = getToolParallel(tc.name)
          const alone = !parallel || (strictMode && parallel.aloneInStrictMode === true)
          return { tc, index, runs, alone, limits: alone ? [] : parallel.limits?.(tc.arguments ?? {}) ?? [] }
        })

        const executedCalls: ToolCall[] = new Array(collectedToolCalls.length)
        const runCall = async ({ tc, index, runs }: ScheduledToolCall): Promise<void> => {
          const startedAt = Date.now()
          const ran = runs
            ? await runToolUntilStopped(toolExecutor, tc, stream.controller.signal, { imagesShownToModel })
            : null
          const executed: ToolCall = index >= remainingBudget
            ? { ...tc, round, result: { error: TOOL_LIMIT_REACHED_ERROR, code: 'LIMIT_REACHED' } }
            : ran
              ? { ...ran.toolCall, round, durationMs: Date.now() - startedAt }
              : {
                round,
                ...tc,
                result: {
                  error: settings.offlineMode && isNetworkTool(tc.name, settings)
                    ? `Tool "${tc.name}" is unavailable: offline mode is on.`
                    : !settings.searchToolsEnabled && SEARCH_TOOLS_REQUIRING_API_KEYS.has(tc.name)
                    ? `Tool "${tc.name}" is disabled in Settings.`
                    : !hasSearchApiKey(settings) && SEARCH_TOOLS_REQUIRING_API_KEYS.has(tc.name)
                    ? `Tool "${tc.name}" needs a Tavily or SerpAPI key in Settings.`
                    : tc.name === GENERATE_IMAGE_TOOL && imageGenerationProblem(settings)
                    ? imageGenerationProblem(settings)!
                    : tc.name === GENERATE_VIDEO_TOOL && videoGenerationProblem(settings)
                    ? videoGenerationProblem(settings)!
                    : `Tool "${tc.name}" is not available for this request.`,
                  code: 'PERMISSION_DENIED'
                }
              }
          executedCalls[index] = executed
          logToolFailure(executed, request.model)
          sink.send({ type: 'tool_result', toolCall: executed })
          if (ran && COSTED_TOOLS.has(executed.name)) {
            cost = addToolCost(cost, executed.name, executed.result)
            sendCost()
          }
        }

        for (const batch of batchToolCalls(scheduled)) {
          // Stopped while an earlier call ran: start nothing else.
          if (stream.cancelled) break
          await runWithinLimits(batch, (call) => call.limits, MAX_PARALLEL_TOOL_CALLS, runCall, () => stream.cancelled)
        }
        if (stream.cancelled) {
          sink.send({ type: 'done' })
          return
        }

        // Every result for the next round, in call order. The budget notice
        // rides along on the last result so every provider sees it.
        for (const [index, executed] of executedCalls.entries()) {
          const resultContent = formatToolResultForModel(executed.name, executed.result)
          messages.push({
            role: 'tool',
            content: index === executedCalls.length - 1 && budgetNotice
              ? withBudgetNotice(resultContent, budgetNotice)
              : resultContent,
            tool_call_id: collectedToolCalls[index].id
          })
        }

        // Images the round's tools made, for a model that can look at them.
        if (imagesShownToModel) {
          const imagesMessage = buildToolImagesMessage(executedCalls, (image) => this.toolImageUrl(image))
          if (imagesMessage) messages.push(imagesMessage)
        }
      }
    } finally {
      if (this.activeStreams.get(channel) === stream) {
        this.activeStreams.delete(channel)
      }
    }
  }

  /**
   * The conversation as the model sees it: the system prompt, then each
   * message. A compaction summary (a 'system' message in the chat) stands in
   * for everything before it: it joins the system prompt, and earlier
   * messages are left out.
   */
  private buildHistory(
    request: LLMRequest,
    settings: Settings,
    media: { accepts: { images: boolean; audio: boolean }; showsToolImages: boolean; imageIds: boolean },
    toolCallIds: Set<string> = new Set()
  ): LLMMessage[] {
    const summaryIndex = request.messages.map((msg) => msg.role).lastIndexOf('system')
    const summary = summaryIndex >= 0 ? request.messages[summaryIndex].content : null

    // System message first, opened by the request metadata. It names no date,
    // so the system prompt stays identical turn to turn (providers cache it).
    const systemParts = [
      requestMetadata(request.model, request.provider, this.timeZone),
      this.getSystemPrompt(request.conversationId)
    ].filter(Boolean)
    if (summary) systemParts.push(summaryNote(summary))
    const messages: LLMMessage[] = [{ role: 'system', content: systemParts.join('\n\n') }]

    // Each user message carries the local time it was sent. Earlier replies
    // are replayed with their tool calls and full results, in the same shape
    // as the live tool loop. `toolCallIds` collects the ids they use.
    const baseUrl = settings.providers?.[request.provider]?.baseUrl
    const reasoningRequired = needsReasoningReplay(baseUrl)
    for (const msg of request.messages.slice(summaryIndex + 1)) {
      if (msg.role === 'user') {
        const sentAt = formatMessageTime(msg.timestamp, this.timeZone)
        messages.push({
          role: msg.role,
          content: this.buildUserMessageContent(msg.content, msg.attachments, media.accepts, sentAt, media.imageIds)
        })
        continue
      }

      if (msg.role === 'assistant') {
        // Replies saved before 1.8 hold this UI text when the model wrote none.
        const content = msg.content === LEGACY_NO_TEXT_PLACEHOLDER ? '' : msg.content
        // Nothing to replay: no text and no tool calls (e.g. only reasoning).
        if (!content.trim() && !msg.toolCalls?.length) continue
        // Its own saved blocks when they came from this server and model.
        // Otherwise none, except where the server requires reasoning: replies
        // saved before 1.10 rebuild it from their thinking text.
        const saved = msg.savedReasoning && reasoningMatches(msg.savedReasoning, request.provider, baseUrl, request.model)
          ? msg.savedReasoning
          : null
        const reasoning = saved
          ? savedReasoningLookup(saved, reasoningRequired)
          : reasoningRequired ? splitThinkingBlocks(msg.thinking) : undefined
        const toolImages = media.showsToolImages
          ? (round: ToolCall[]) => buildToolImagesMessage(round, (image) => this.toolImageUrl(image))
          : undefined
        messages.push(...buildPastReplyMessages(content, msg.toolCalls, toolCallIds, reasoning, toolImages))
      }
    }
    return messages
  }

  private availableTools(settings: Settings): ToolDefinition[] {
    return this.withDynamicToolDescriptions(getToolDefinitions(), settings).filter((tool) =>
      (!SEARCH_TOOLS_REQUIRING_API_KEYS.has(tool.function.name) || (settings.searchToolsEnabled && hasSearchApiKey(settings)))
      && (tool.function.name !== GENERATE_IMAGE_TOOL || imageGenerationProblem(settings) === null)
      && (tool.function.name !== GENERATE_VIDEO_TOOL || videoGenerationProblem(settings) === null)
      && !(settings.offlineMode && isNetworkTool(tool.function.name, settings))
    )
  }

  /**
   * Compaction: asks the model for a summary of the chat so far, to stand in
   * for it from the next message on. Runs without tools. Returns null when
   * stopped (cancelStream on `channel`). The usage is an estimate of the
   * context the next request starts from. `onCost` hears once whether the
   * summary request reported its cost (undefined when it didn't, or was
   * stopped or failed first).
   */
  async compactConversation(
    request: LLMRequest,
    channel: string,
    onCost?: (cost: number | undefined) => void
  ): Promise<{ summary: string; usage: ContextUsage } | null> {
    const provider = this.createProvider(request.provider)
    const settings = this.getSettings()

    // Tracked from the start so Stop also works during the lookup below.
    const stream = newActiveStream(request.conversationId)
    this.activeStreams.set(channel, stream)
    try {
      const info = await this.lookupModelInfo(request.provider, request.model)
      if (stream.cancelled) return null
      const windowSetting = this.contextWindowSetting(settings, request.provider, request.model)
      const contextLength = this.effectiveContextLength(request.provider, info, windowSetting)
      const tools = this.toolsFor(settings, request.provider, request.model, info)
      // The same history the chat's replies send, so it can be read from the cache.
      const media = {
        accepts: {
          images: this.acceptsImages(settings, request.provider, request.model, info),
          audio: this.acceptsAudio(request.provider, info)
        },
        showsToolImages: this.showsToolImages(settings, request.provider, request.model, info),
        imageIds: tools.some((tool) => tool.function.name === GENERATE_IMAGE_TOOL || tool.function.name === GENERATE_VIDEO_TOOL)
      }

      const messages = this.buildHistory(request, settings, media)
      const instruction: LLMMessage = { role: 'user', content: compactionPrompt() }

      // The chat may already be past the window: shorten old tool results, then
      // leave out the oldest messages until the request fits.
      fitToolResultsToContext(messages, [], contextLength)
      const omitted = dropOldestToFit(messages, [instruction], contextLength)
      if (omitted > 0) {
        instruction.content = `${instruction.content as string}\n\n(The ${omitted} oldest messages were left out to fit the context window; the summary at the top covers what came before them, if there is one.)`
      }
      messages.push(instruction)

      let text = ''
      let requestCost: number | undefined
      let cutOff = false
      const outcome = await new Promise<{ error: string } | null>((resolve) => {
        stream.handle = provider.sendStreaming({
          messages,
          model: request.model,
          tools: [],
          temperature: request.temperature,
          // Not the user's Max Tokens, which is for replies: it could cut the summary off.
          maxTokens: request.maxTokens,
          reasoningEffort: settings.reasoningEffort,
          // The same history the chat's replies sent, so it can be read from the cache.
          cacheKey: request.conversationId,
          ...(windowSetting ? { contextWindow: windowSetting } : {}),
          onChunk: (chunk: ProviderChunk) => {
            if (chunk.type === 'text') text += chunk.content || ''
            else if (chunk.type === 'notice') cutOff ||= chunk.content === TRUNCATED_REPLY_NOTICE || chunk.content === CONTEXT_FULL_NOTICE
            else if (chunk.type === 'usage') requestCost = chunk.usage?.cost ?? requestCost
            else if (chunk.type === 'error') resolve({ error: chunk.error || 'The summary request failed.' })
            else if (chunk.type === 'done') resolve(null)
          }
        })
      }).finally(() => {
        onCost?.(requestCost)
      })
      if (stream.cancelled) return null
      if (outcome) throw new Error(outcome.error)

      // Half a summary would stand in for the whole chat from here on.
      if (cutOff) throw new Error('The summary was cut off before it was finished, so nothing was compacted.')

      const summary = text.trim()
      if (!summary) throw new Error('The model returned an empty summary, so nothing was compacted.')

      const after = this.buildHistory({ ...request, messages: [{ role: 'system', content: summary, timestamp: '' }] }, settings, media)
      return { summary, usage: { ...estimateUsage(after, tools, ''), contextLength } }
    } finally {
      if (this.activeStreams.get(channel) === stream) this.activeStreams.delete(channel)
    }
  }

  cancelStream(channel: string): void {
    const stream = this.activeStreams.get(channel)
    if (!stream) return
    stream.cancelled = true
    stream.controller.abort()
    stream.handle?.abort()
  }

  private contextLengthKey(providerName: ProviderName, model: string): string {
    const config = this.getSettings().providers?.[providerName]
    return `${providerName}|${config?.baseUrl ?? ''}|${model}`
  }

  /**
   * The model's context window (for fitting requests and the meter) and
   * capabilities; unknowns when slow or failing. An expired value is still
   * used while a fresh lookup runs in the background, so a chat left idle
   * doesn't wait on it. Local servers are asked every time: the lookup stays
   * on this computer, and their models are loaded and unloaded (with a new
   * window) at any time.
   */
  private lookupModelInfo(providerName: ProviderName, model: string): Promise<ModelInfo> {
    const key = this.contextLengthKey(providerName, model)
    const cached = this.contextLengthCache.get(key)
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value)

    const unknown: ModelInfo = { contextLength: null, capabilities: {} }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<ModelInfo>((resolve) => {
      timer = setTimeout(() => resolve(cached?.value ?? unknown), CONTEXT_LENGTH_TIMEOUT_MS)
    })
    const lookup = Promise.resolve()
      .then(() => this.createProvider(providerName).getModelInfo(model))
      .then((value) => {
        if (!LOCAL_PROVIDERS.has(providerName)) {
          this.contextLengthCache.set(key, { value, expiresAt: Date.now() + CONTEXT_LENGTH_CACHE_MS })
        }
        return value
      })
      .catch(() => cached?.value ?? unknown)

    if (cached) {
      clearTimeout(timer)
      return Promise.resolve(cached.value)
    }
    return Promise.race([lookup, timeout]).finally(() => clearTimeout(timer))
  }

  async listModels(providerName: ProviderName): Promise<string[]> {
    const provider = this.createProvider(providerName)
    return provider.listModels()
  }

  /**
   * Asks the model for a short chat title. `cutOff` is set when the reply hit
   * the token limit without a usable title (a model that reasons whether asked
   * to or not spends the small budget on that). `onCost` hears whether the
   * request reported its cost (undefined when it didn't).
   */
  async generateTitle(
    request: TitleGenerationRequest,
    onCost?: (cost: number | undefined) => void
  ): Promise<TitleOutcome> {
    const prompt = titlePromptText(request.prompt)
    if (!prompt) return { title: null, cutOff: false }
    const promptCapped = request.prompt.trim().length > prompt.length

    const provider = this.createProvider(request.provider)
    const maxTokens = request.maxTokens && Number.isFinite(request.maxTokens)
      ? Math.max(1, Math.min(Math.floor(request.maxTokens), DEFAULT_TITLE_MAX_TOKENS))
      : DEFAULT_TITLE_MAX_TOKENS
    const extraBody = buildTitleGenerationExtraBody(request.provider)

    let requestCost: number | undefined
    // What the request did, for the log: why a title failed is otherwise invisible.
    const startedAt = Date.now()
    const stats = { textChars: 0, thinkingChars: 0, completionTokens: undefined as number | undefined, truncated: false, notices: [] as string[] }
    const logDetails = (): LogDetails => ({
      provider: request.provider,
      model: request.model,
      maxTokens,
      promptChars: prompt.length,
      promptCapped: promptCapped || undefined,
      reasoningOffRequested: extraBody !== undefined,
      ms: Date.now() - startedAt,
      textChars: stats.textChars,
      thinkingChars: stats.thinkingChars,
      completionTokens: stats.completionTokens,
      truncated: stats.truncated,
      notices: stats.notices.length > 0 ? stats.notices.join(' / ') : undefined,
      cost: requestCost
    })

    const titleText = await new Promise<string>((resolve, reject) => {
      let settled = false
      let titleBuffer = ''

      provider.sendStreaming({
        model: request.model,
        messages: [
          { role: 'system', content: TITLE_GENERATION_SYSTEM_PROMPT },
          { role: 'user', content: `User prompt:\n${prompt}\n\nTitle:` }
        ],
        tools: [],
        temperature: TITLE_TEMPERATURE,
        maxTokens,
        ...(extraBody ? { extraBody } : {}),
        onChunk: (chunk) => {
          if (chunk.type === 'usage') {
            requestCost = chunk.usage?.cost ?? requestCost
            if (chunk.usage && !chunk.usage.estimated) stats.completionTokens = chunk.usage.completionTokens
          }
          if (chunk.type === 'thinking' && chunk.content) stats.thinkingChars += chunk.content.length
          if (chunk.type === 'notice' && chunk.content) {
            if (chunk.content === TRUNCATED_REPLY_NOTICE) stats.truncated = true
            else stats.notices.push(chunk.content)
          }
          if (settled) return

          if (chunk.type === 'text' && chunk.content) {
            titleBuffer += chunk.content
            stats.textChars += chunk.content.length
            return
          }

          if (chunk.type === 'error') {
            settled = true
            reject(new Error(chunk.error || 'Title generation failed'))
            return
          }

          if (chunk.type === 'done') {
            settled = true
            resolve(titleBuffer)
          }
        }
      })
    }).catch((err: unknown) => {
      log.error('title', 'Title request failed', { ...logDetails(), ...describeError(err) })
      throw err
    }).finally(() => onCost?.(requestCost))

    const sanitized = sanitizeGeneratedChatTitle(titleText)
    if (sanitized) {
      log.info('title', 'Title generated', { ...logDetails(), titleChars: sanitized.length })
    } else {
      log.warn('title', `No title: ${describeEmptyTitle(stats)}`, {
        ...logDetails(),
        // How much the model sent (not what), when it was not usable as a title.
        outputChars: titleText.trim().length || undefined
      })
    }
    return { title: sanitized, cutOff: !sanitized && stats.truncated }
  }

  // ─── Provider Factory ─────────────────────────────────────────────────────

  private createProvider(providerName: ProviderName) {
    const settings = this.getSettings()
    const config = settings.providers[providerName]
    return createProvider(providerName, config)
  }
}
