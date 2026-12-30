import type { ReasoningEffort } from '@/types'
import { REASONING_EFFORTS, reasoningEffortLabel } from '@/lib/reasoningEffort'

export const EFFORT_HELP = 'How hard reasoning models think before answering. Off switches reasoning off. '
  + 'A level a model lacks goes to the nearest one it has, or to its own default.'

interface EffortSliderProps {
  value: ReasoningEffort
  onChange: (effort: ReasoningEffort) => void
  /** The small version in the message box: narrower, label beside it. */
  compact?: boolean
  id?: string
}

/** A stepped slider over the effort levels, Off to Max. */
export function EffortSlider({ value, onChange, compact = false, id }: EffortSliderProps) {
  const index = Math.max(0, REASONING_EFFORTS.indexOf(value))
  const label = reasoningEffortLabel(value)

  const slider = (
    <input
      id={id}
      type="range"
      min={0}
      max={REASONING_EFFORTS.length - 1}
      step={1}
      value={index}
      onChange={(e) => onChange(REASONING_EFFORTS[Number(e.target.value)])}
      aria-label="Reasoning effort"
      aria-valuetext={label}
      title={compact ? `Effort: ${label}\n${EFFORT_HELP}` : undefined}
      className={`range range-xs range-primary ${compact ? 'w-16' : 'w-full'}`}
    />
  )

  if (compact) {
    return (
      <div className="effort-compact flex items-center gap-1.5 shrink-0">
        <span>Effort</span>
        {slider}
        <span className="effort-level w-12 tabular-nums text-soft-charcoal/60">{label}</span>
      </div>
    )
  }

  return (
    <>
      {slider}
      <div className="mt-0.5 flex justify-between text-[9px] text-soft-charcoal/40" aria-hidden>
        {REASONING_EFFORTS.map((effort) => (
          <span key={effort} className={effort === value ? 'text-rca-red' : ''}>{reasoningEffortLabel(effort)}</span>
        ))}
      </div>
    </>
  )
}
