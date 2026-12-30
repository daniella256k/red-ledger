import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowLeft, Check, ChevronDown, ChevronRight, Star, X } from 'lucide-react'
import { groupModels, searchModels, shortModelNames } from '@/lib/modelList'
import { cn } from '@/lib/utils'

/** Up and Down move between the entries. */
function moveFocus(event: KeyboardEvent<HTMLElement>): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-model-item]')]
  if (items.length === 0) return
  event.preventDefault()
  const at = items.indexOf(document.activeElement as HTMLElement)
  const next = event.key === 'ArrowDown' ? Math.min(items.length - 1, at + 1) : Math.max(0, at - 1)
  items[next].focus()
}

const ITEM_CLASS = 'model-item flex min-h-8 w-full items-center gap-2 px-3 text-left text-xs hover:bg-base-200 focus:outline-hidden focus-visible:bg-base-200'

/** The short list over the message box: favorites, a few recent models, and the way to all of them. */
export function ModelMenu({ models, chosen, hasMore, onPick, onBrowse }: {
  models: string[]
  chosen: string
  hasMore: boolean
  onPick: (model: string) => void
  onBrowse: () => void
}) {
  const list = useRef<HTMLDivElement>(null)
  const names = shortModelNames(models)

  useEffect(() => {
    const items = list.current
    const first = items?.querySelector<HTMLElement>('[aria-current="true"]') ?? items?.querySelector<HTMLElement>('[data-model-item]')
    first?.focus()
  }, [])

  return (
    <div
      ref={list}
      role="dialog"
      aria-label="Model"
      onKeyDown={moveFocus}
      className="model-menu absolute bottom-full left-4 z-40 mb-1 max-h-[min(24rem,50vh)] w-64 max-w-[calc(100%-2rem)] overflow-y-auto rounded-lg border border-weathered bg-paper py-1 text-soft-charcoal shadow-lg"
    >
      {models.map((model) => (
        <button
          key={model}
          type="button"
          data-model-item
          aria-current={model === chosen}
          title={model}
          onClick={() => onPick(model)}
          className={cn(ITEM_CLASS, model === chosen && 'font-medium text-rca-red')}
        >
          <span className="min-w-0 flex-1 truncate">{names.get(model)}</span>
          {model === chosen && <Check size={13} className="shrink-0" />}
        </button>
      ))}
      {hasMore && (
        <button type="button" data-model-item onClick={onBrowse} className={cn(ITEM_CLASS, 'text-soft-charcoal/60', models.length > 0 && 'border-t border-weathered/70')}>
          <span className="flex-1">All models</span>
          <ChevronRight size={13} className="shrink-0" />
        </button>
      )}
    </div>
  )
}

/** Every model the provider has, by maker, with a search box. The phone app shows it as a full page. */
export function ModelBrowser({ models, favorites, chosen, onPick, onToggleFavorite, onBack, onClose }: {
  models: string[]
  favorites: string[]
  chosen: string
  onPick: (model: string) => void
  onToggleFavorite: (model: string) => void
  /** Back to the short list, if it was opened from there. */
  onBack?: () => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const groups = useMemo(() => groupModels(models, favorites), [models, favorites])
  // Open where the chosen model is; starring one doesn't move anything.
  const [openGroups, setOpenGroups] = useState<ReadonlySet<string>>(() => {
    const at = groups.length === 1 ? groups[0] : groups.find((group) => group.models.includes(chosen))
    return new Set(at ? [at.key] : [])
  })
  const page = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const found = query.trim() ? searchModels(models, query) : null

  useEffect(() => {
    page.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'center' })
    // On a phone this would bring up the keyboard, over half the list.
    if (window.matchMedia('(hover: hover)').matches) search.current?.focus({ preventScroll: true })
  }, [])

  const toggleGroup = (key: string) => {
    setOpenGroups((current) => {
      const next = new Set(current)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }

  const row = (model: string, name: string, nested: boolean) => {
    const isFavorite = favorites.includes(model)
    return (
      <div key={model} className="flex items-center">
        <button
          type="button"
          data-model-item
          aria-current={model === chosen}
          title={model}
          onClick={() => onPick(model)}
          className={cn(ITEM_CLASS, 'min-w-0 flex-1', nested && 'pl-8', model === chosen && 'font-medium text-rca-red')}
        >
          <span className="min-w-0 truncate">{name}</span>
          {model === chosen && <Check size={13} className="shrink-0" />}
        </button>
        <button
          type="button"
          onClick={() => onToggleFavorite(model)}
          aria-pressed={isFavorite}
          aria-label={`Favorite ${model}`}
          title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
          className={cn('model-star flex size-8 shrink-0 items-center justify-center', isFavorite ? 'text-rca-red' : 'text-soft-charcoal/25 hover:text-soft-charcoal/70')}
        >
          <Star size={13} fill={isFavorite ? 'currentColor' : 'none'} />
        </button>
      </div>
    )
  }

  return (
    <div
      ref={page}
      role="dialog"
      aria-label="All models"
      onKeyDown={moveFocus}
      className="model-browser absolute bottom-full left-4 z-40 mb-1 flex h-[min(28rem,60vh)] w-80 max-w-[calc(100%-2rem)] flex-col overflow-hidden rounded-lg border border-weathered bg-paper text-soft-charcoal shadow-lg"
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-weathered px-1.5 py-1.5">
        {onBack && (
          <button type="button" onClick={onBack} className="model-star flex size-7 shrink-0 items-center justify-center text-soft-charcoal/60 hover:text-soft-charcoal" title="Back" aria-label="Back">
            <ArrowLeft size={15} />
          </button>
        )}
        <input
          ref={search}
          type="text"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && found && found.length > 0) {
              event.preventDefault()
              onPick(found[0])
            }
          }}
          placeholder={`Search ${models.length} models`}
          aria-label="Search models"
          spellCheck={false}
          autoCapitalize="none"
          className="input input-xs min-w-0 flex-1 text-xs focus:outline-hidden focus:border-soft-charcoal/40"
        />
        <button type="button" onClick={onClose} className="model-star flex size-7 shrink-0 items-center justify-center text-soft-charcoal/60 hover:text-soft-charcoal" title="Close" aria-label="Close">
          <X size={15} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {found !== null ? (
          found.length > 0
            ? found.map((model) => row(model, model, false))
            : <p className="px-3 py-6 text-center text-xs text-soft-charcoal/45">No matching models</p>
        ) : groups.map((group) => {
          const isOpen = openGroups.has(group.key)
          const isMaker = group.key !== 'favorites' && group.key !== 'maker:'
          return (
            <section key={group.key}>
              <button
                type="button"
                data-model-item
                aria-expanded={isOpen}
                onClick={() => toggleGroup(group.key)}
                className={cn(ITEM_CLASS, 'font-medium')}
              >
                {isOpen ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
                <span className="min-w-0 flex-1 truncate">{group.label}</span>
                <span className="font-normal text-soft-charcoal/40">{group.models.length}</span>
              </button>
              {isOpen && group.models.map((model) => row(model, isMaker ? model.slice(model.indexOf('/') + 1) : model, true))}
            </section>
          )
        })}
      </div>
    </div>
  )
}
