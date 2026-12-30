import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Lock } from 'lucide-react'
import { useConversationStore, useSettingsStore } from '@/store'
import { activeModelOf, withActiveModel } from '@/lib/activeModel'
import { quickModels, recentModels, shortModelName } from '@/lib/modelList'
import { EffortSlider } from '@/components/ui/EffortSlider'
import { ModelBrowser, ModelMenu } from './ModelMenu'

/**
 * Model and effort, in the message box. The model is the one in Settings
 * (changing either changes both) until the chat's first message, which fixes
 * its model: from then on it shows that model, grayed out. Effort applies to
 * each next reply, so it stays adjustable.
 *
 * The model's name opens a short menu; "All models" there opens the full list.
 */
export function ModelPicker() {
  const settings = useSettingsStore((s) => s.settings)
  const saveSettings = useSettingsStore((s) => s.saveSettings)
  const lockedModel = useConversationStore((s) => {
    if (!s.activeConversationId || s.messages.length === 0) return null
    return s.conversations.find((c) => c.id === s.activeConversationId)?.model ?? null
  })

  const conversations = useConversationStore((s) => s.conversations)
  const [view, setView] = useState<'closed' | 'menu' | 'all'>('closed')
  const container = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  const providerName = settings?.activeProvider
  const provider = settings && providerName ? settings.providers[providerName] : undefined
  const model = settings ? activeModelOf(settings) : ''
  const models = useMemo(() => provider?.models ?? [], [provider?.models])
  const favorites = useMemo(() => provider?.favoriteModels ?? [], [provider?.favoriteModels])
  const quick = useMemo(() => quickModels({
    models,
    favorites,
    recent: providerName ? recentModels(conversations, providerName, models) : [],
    chosen: model
  }), [models, favorites, conversations, providerName, model])
  // With nothing else to offer, the short menu would only be in the way.
  const skipsMenu = quick.hasMore && quick.models.length < 2

  const isOpen = view !== 'closed'
  useEffect(() => {
    if (!isOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      if (!container.current?.contains(event.target as Node)) setView('closed')
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setView((current) => (current === 'all' && !skipsMenu ? 'menu' : 'closed'))
      trigger.current?.focus()
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, skipsMenu])

  if (!settings || !provider) return null

  const close = () => {
    setView('closed')
    trigger.current?.focus()
  }
  const pick = (picked: string) => {
    const next = withActiveModel(settings, picked)
    if (next) saveSettings(next)
    close()
  }
  const toggleFavorite = (toggled: string) => {
    saveSettings({
      ...settings,
      providers: {
        ...settings.providers,
        [settings.activeProvider]: {
          ...provider,
          favoriteModels: favorites.includes(toggled) ? favorites.filter((m) => m !== toggled) : [...favorites, toggled]
        }
      }
    })
  }

  return (
    <div ref={container} className="flex min-w-0 items-center gap-2">
      {lockedModel !== null ? (
        <span
          className="inline-flex min-w-0 items-center gap-1 text-soft-charcoal/50 cursor-default"
          data-help
          title={`${lockedModel}\nThis chat's model was set by its first message. Start a new chat to use another.`}
        >
          <Lock size={10} className="shrink-0" />
          <span className="truncate">{shortModelName(lockedModel)}</span>
        </span>
      ) : (
        <button
          ref={trigger}
          type="button"
          onClick={() => setView(isOpen ? 'closed' : skipsMenu ? 'all' : 'menu')}
          disabled={models.length === 0}
          title={models.length === 0 ? `${model}\nPick models in Settings once the list loads.` : model}
          aria-label={`Model: ${model || 'none'}`}
          aria-haspopup="dialog"
          aria-expanded={isOpen}
          className="model-trigger inline-flex min-w-0 max-w-[16rem] items-center gap-1 text-soft-charcoal/70 hover:text-soft-charcoal cursor-pointer disabled:cursor-default"
        >
          <span className="truncate">{model ? shortModelName(model) : 'No model'}</span>
          <ChevronDown size={11} className="shrink-0" />
        </button>
      )}
      {lockedModel === null && view === 'menu' && (
        <ModelMenu models={quick.models} chosen={model} hasMore={quick.hasMore} onPick={pick} onBrowse={() => setView('all')} />
      )}
      {lockedModel === null && view === 'all' && (
        <ModelBrowser
          models={models}
          favorites={favorites}
          chosen={model}
          onPick={pick}
          onToggleFavorite={toggleFavorite}
          onBack={skipsMenu ? undefined : () => setView('menu')}
          onClose={close}
        />
      )}
      <span className="composer-divider text-soft-charcoal/20" aria-hidden>|</span>
      <EffortSlider
        compact
        value={settings.reasoningEffort}
        onChange={(reasoningEffort) => saveSettings({ ...settings, reasoningEffort })}
      />
    </div>
  )
}
