import {
  CONTEXT_WARNING_RATIO,
  contextRatio,
  contextTokensUsed,
  describeCacheUsage,
  formatTokenCount
} from '@/lib/contextUsage'
import type { ContextUsage } from '@/types'

/** "12.4k of 128k tokens used (10%)", or without the limit when the model's window is unknown. */
function buildTooltip(usage: ContextUsage, ratio: number | null): string {
  const used = `${usage.estimated ? '~' : ''}${formatTokenCount(contextTokensUsed(usage))}`
  const fill = usage.contextLength && ratio !== null
    ? `${used} of ${formatTokenCount(usage.contextLength)} tokens used (${Math.round(ratio * 100)}%)`
    : `${used} tokens used (context limit unknown)`
  const lines = [fill]
  if (usage.estimated) lines.push('Estimated')
  if (usage.cache) lines.push(describeCacheUsage(usage.cache))
  return lines.join('\n')
}

/** Radius of the ring; its length is 2 * pi * this. */
const RING_RADIUS = 8
const RING_LENGTH = 2 * Math.PI * RING_RADIUS

/**
 * A small ring under the message box: how full the model's context window was
 * at the end of this chat's last reply. The numbers are in its tooltip. It is
 * empty until a chat has a reply.
 */
export function ContextMeter({ usage }: { usage: ContextUsage | null }) {
  const ratio = usage && contextRatio(usage)
  const isNearLimit = ratio !== null && ratio >= CONTEXT_WARNING_RATIO
  const tooltip = usage ? buildTooltip(usage, ratio) : 'Shows how full the context window is, once this chat has a reply.'

  return (
    <div className="shrink-0 cursor-default" title={tooltip} aria-label={tooltip} role="img" data-help>
      <svg viewBox="0 0 20 20" className="block h-5 w-5 -rotate-90" fill="none" strokeWidth={3} aria-hidden>
        <circle cx={10} cy={10} r={RING_RADIUS} className="stroke-soft-charcoal/15" />
        {ratio !== null && (
          <circle
            cx={10}
            cy={10}
            r={RING_RADIUS}
            className={isNearLimit ? 'stroke-rca-red' : 'stroke-soft-charcoal/55'}
            strokeDasharray={`${Math.min(1, Math.max(ratio, 0.02)) * RING_LENGTH} ${RING_LENGTH}`}
          />
        )}
      </svg>
    </div>
  )
}
