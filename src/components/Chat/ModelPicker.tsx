import { Lock } from 'lucide-react'
import { useConversationStore, useSettingsStore } from '@/store'
import { activeModelOf, withActiveModel } from '@/lib/activeModel'
import { EffortSlider } from '@/components/ui/EffortSlider'

/**
 * Model and effort under the message box. The model is the one in Settings
 * (changing either changes both) until the chat's first message, which fixes
 * its model: from then on it shows that model, grayed out. Effort applies to
 * each next reply, so it stays adjustable.
 */
export function ModelPicker() {
  const settings = useSettingsStore((s) => s.settings)
  const saveSettings = useSettingsStore((s) => s.saveSettings)
  const lockedModel = useConversationStore((s) => {
    if (!s.activeConversationId || s.messages.length === 0) return null
    return s.conversations.find((c) => c.id === s.activeConversationId)?.model ?? null
  })

  if (!settings) return null

  const provider = settings.providers[settings.activeProvider]
  const model = activeModelOf(settings)
  const models = provider.models ?? []
  const favorites = models.filter((m) => (provider.favoriteModels ?? []).includes(m))
  const choices = favorites.length > 0 ? [...favorites, ...models.filter((m) => !favorites.includes(m))] : models

  return (
    <div className="flex min-w-0 items-center gap-2">
      {lockedModel !== null ? (
        <span
          className="inline-flex min-w-0 items-center gap-1 text-soft-charcoal/30 cursor-default"
          title={`${lockedModel}\nThis chat's model was set by its first message. Start a new chat to use another.`}
        >
          <Lock size={10} className="shrink-0" />
          <span className="truncate">{lockedModel}</span>
        </span>
      ) : (
        <select
          value={model}
          onChange={(e) => {
            const next = withActiveModel(settings, e.target.value)
            if (next) saveSettings(next)
          }}
          disabled={choices.length === 0}
          title={choices.length === 0 ? `${model}\nPick models in Settings once the list loads.` : model}
          aria-label="Model"
          className="field-sizing-content min-w-0 max-w-[16rem] truncate bg-transparent [&_option]:bg-base-100 [&_option]:text-base-content [&_optgroup]:bg-base-100 [&_optgroup]:text-base-content text-soft-charcoal/60 hover:text-soft-charcoal cursor-pointer disabled:cursor-default focus:outline-hidden"
        >
          {!choices.includes(model) && <option value={model}>{model || 'No model'}</option>}
          {favorites.length > 0 && (
            <optgroup label="Favorites">
              {favorites.map((m) => <option key={`fav-${m}`} value={m}>{m}</option>)}
            </optgroup>
          )}
          {favorites.length > 0 ? (
            <optgroup label="All models">
              {models.map((m) => <option key={m} value={m}>{m}</option>)}
            </optgroup>
          ) : (
            models.map((m) => <option key={m} value={m}>{m}</option>)
          )}
        </select>
      )}
      <span className="text-soft-charcoal/20" aria-hidden>|</span>
      <EffortSlider
        compact
        value={settings.reasoningEffort}
        onChange={(reasoningEffort) => saveSettings({ ...settings, reasoningEffort })}
      />
    </div>
  )
}
