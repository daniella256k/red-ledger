import type { ReasoningEffort } from '../types'

/**
 * Reasoning effort levels, lowest first: the stops of the effort slider.
 * OpenRouter's `reasoning.effort` and OpenAI's `reasoning_effort` take the
 * same names; OpenRouter maps a level a model lacks to the nearest it has.
 */
export const REASONING_EFFORTS: readonly ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium'

const LABELS: Record<ReasoningEffort, string> = {
  none: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max'
}

export function reasoningEffortLabel(effort: ReasoningEffort): string {
  return LABELS[effort]
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value)
}
