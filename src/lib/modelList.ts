import type { Conversation, ProviderName } from '../types'

/** Up to this many models, the short menu simply shows them all. */
const SHORT_LIST = 8
const MAX_RECENT = 3

const MAKER_LABELS: Record<string, string> = {
  'ai21': 'AI21',
  'aion-labs': 'AionLabs',
  'allenai': 'AllenAI',
  'bytedance': 'ByteDance',
  'deepseek': 'DeepSeek',
  'ibm-granite': 'IBM',
  'meta-llama': 'Meta',
  'minimax': 'MiniMax',
  'mistralai': 'Mistral',
  'moonshotai': 'MoonshotAI',
  'nousresearch': 'Nous Research',
  'nvidia': 'NVIDIA',
  'openai': 'OpenAI',
  'openrouter': 'OpenRouter',
  'x-ai': 'xAI',
  'z-ai': 'Z.ai'
}

export interface ModelGroup {
  key: string
  label: string
  models: string[]
}

/**
 * The part of an id like "google/gemini" before the first slash; empty when it has none.
 * OpenRouter marks its "latest" shortcuts with a ~, as in "~google/gemini-latest".
 */
function makerOf(model: string): string {
  return model.slice(0, Math.max(0, model.indexOf('/'))).replace(/^~/, '')
}

function makerLabel(maker: string): string {
  return MAKER_LABELS[maker.toLowerCase()]
    ?? maker.split(/[-_ ]+/).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

/** "gemini" for "google/gemini". */
export function shortModelName(model: string): string {
  return model.slice(model.lastIndexOf('/') + 1) || model
}

/** Short names for a list, in full where two would look the same. */
export function shortModelNames(models: string[]): Map<string, string> {
  const uses = new Map<string, number>()
  for (const model of models) uses.set(shortModelName(model), (uses.get(shortModelName(model)) ?? 0) + 1)
  return new Map(models.map((model) => [model, uses.get(shortModelName(model)) === 1 ? shortModelName(model) : model]))
}

/** The provider's models used by the latest chats, newest first. */
export function recentModels(
  conversations: Pick<Conversation, 'model' | 'provider' | 'updatedAt'>[],
  provider: ProviderName,
  models: string[]
): string[] {
  const known = new Set(models)
  const newestFirst = conversations
    .filter((chat) => chat.provider === provider && known.has(chat.model))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  return [...new Set(newestFirst.map((chat) => chat.model))]
}

/**
 * What the short menu offers: favorites, then a few recent ones, and always
 * the chosen model. A provider with few models just has them all here.
 */
export function quickModels(list: { models: string[]; favorites: string[]; recent: string[]; chosen: string }): {
  models: string[]
  hasMore: boolean
} {
  const { models, chosen } = list
  const missing = chosen && !models.includes(chosen) ? [chosen] : []
  if (models.length <= SHORT_LIST) return { models: [...missing, ...models], hasMore: false }

  const favorites = models.filter((model) => list.favorites.includes(model))
  const recent = list.recent.filter((model) => !favorites.includes(model)).slice(0, MAX_RECENT)
  const quick = [...favorites, ...recent]
  return { models: chosen && !quick.includes(chosen) ? [chosen, ...quick] : quick, hasMore: true }
}

/** All models by maker, after the favorites. One group when the names have no makers. */
export function groupModels(models: string[], favorites: string[]): ModelGroup[] {
  const byMaker = new Map<string, string[]>()
  for (const model of models) byMaker.set(makerOf(model), [...(byMaker.get(makerOf(model)) ?? []), model])

  const makers = [...byMaker]
    .map(([maker, list]) => ({ key: `maker:${maker}`, label: maker ? makerLabel(maker) : 'Other', models: list }))
    .sort((a, b) => Number(a.key === 'maker:') - Number(b.key === 'maker:') || a.label.localeCompare(b.label))
  if (makers.length === 1) makers[0].label = 'All models'

  const starred = models.filter((model) => favorites.includes(model))
  return starred.length > 0 ? [{ key: 'favorites', label: 'Favorites', models: starred }, ...makers] : makers
}

/** Models whose name has every word typed, in any order. */
export function searchModels(models: string[], query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return models.filter((model) => words.every((word) => model.toLowerCase().includes(word)))
}
