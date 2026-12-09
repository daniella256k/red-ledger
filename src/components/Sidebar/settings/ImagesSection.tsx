import { useEffect, useState } from 'react'
import type { ImageGenerationProvider, ImageGenerationSettings, ImageModelInfo, Settings } from '@/types'
import {
  DEFAULT_IMAGE_MODELS,
  IMAGE_GENERATION_PROVIDERS,
  IMAGE_GENERATION_PROVIDER_LABELS,
  SUGGESTED_IMAGE_MODELS,
  groupImageModels,
  imageGenerationProblem,
  imageModelLabel
} from '@/lib/toolImages'
import { VideoSection } from './VideoSection'
import { HelpIcon, INLINE_LABEL_CLASS, SMALL_BUTTON_CLASS, SectionToggle, ToggleRow, type SettingsSectionProps } from './controls'

/** Chooses "type an id" in the model list. */
const OTHER_MODEL = '\u0000other'
const NO_MODELS: ImageModelInfo[] = []

/**
 * The generate_image tool: on or off, and which image model makes the
 * pictures. It uses the API key and base URL set for that provider above.
 */
export function ImagesSection({ settings, saveSettings }: SettingsSectionProps) {
  const config = settings.imageGeneration
  const saveConfig = (patch: Partial<ImageGenerationSettings>) =>
    saveSettings({ ...settings, imageGeneration: { ...config, ...patch } })

  const changeProvider = (provider: ImageGenerationProvider) => {
    if (provider === config.provider) return
    saveConfig({ provider, model: DEFAULT_IMAGE_MODELS[provider] })
  }

  const listing = useImageModels(settings, settings.imagesSectionExpanded && config.enabled)
  // Typing an id the list doesn't have; also used when the list can't be had.
  const [typing, setTyping] = useState(false)
  const showInput = typing || listing.failed || (!listing.loading && listing.models.length === 0)
  const selected = listing.models.find((model) => model.id === config.model)

  const problem = config.enabled ? imageGenerationProblem(settings) : null

  return (
    <>
      <SectionToggle
        label="Images and Video"
        expanded={settings.imagesSectionExpanded}
        onToggle={() => saveSettings({ ...settings, imagesSectionExpanded: !settings.imagesSectionExpanded })}
      />

      {settings.imagesSectionExpanded && (
        <>
          <ToggleRow
            label="Image Generation"
            help="Offer the generate_image tool, so the chat model can make and edit pictures with the image model below. Each picture is billed by the provider. Models with Vision get to look at what they made."
            helpLabel="Image generation help"
            checked={config.enabled}
            onChange={(enabled) => saveConfig({ enabled })}
          />

          <fieldset disabled={!config.enabled} className="space-y-3 disabled:opacity-45">
            <div>
              <div className="mb-1 flex items-center gap-1 whitespace-nowrap">
                <label htmlFor="image-provider" className={INLINE_LABEL_CLASS}>Image Provider</label>
                <HelpIcon
                  title="Uses the API key and base URL set for this provider under Provider."
                  label="Image provider help"
                />
              </div>
              <select
                id="image-provider"
                value={config.provider}
                onChange={(e) => { setTyping(false); changeProvider(e.target.value as ImageGenerationProvider) }}
                className="select select-sm w-full"
              >
                {IMAGE_GENERATION_PROVIDERS.map((provider) => (
                  <option key={provider} value={provider}>{IMAGE_GENERATION_PROVIDER_LABELS[provider]}</option>
                ))}
              </select>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <div className="flex items-center gap-1 whitespace-nowrap">
                  <label htmlFor="image-model" className={INLINE_LABEL_CLASS}>Image Model</label>
                  <HelpIcon
                    title="The models the provider lists for making images. Ones marked no edits can't take source images, so the chat model can't use them to change a picture."
                    label="Image model help"
                  />
                </div>
                <div className="flex items-center gap-1">
                  {typing && listing.models.length > 0 && (
                    <button type="button" onClick={() => setTyping(false)} className={SMALL_BUTTON_CLASS}>List</button>
                  )}
                  <button
                    type="button"
                    onClick={() => { setTyping(false); listing.refresh() }}
                    disabled={listing.loading}
                    className={SMALL_BUTTON_CLASS}
                  >
                    Refresh
                  </button>
                </div>
              </div>

              {listing.loading ? (
                <div className="flex items-center gap-2 h-8">
                  <span className="loading loading-spinner loading-xs text-rca-red" />
                  <span className="text-xs text-soft-charcoal/40">Loading image models...</span>
                </div>
              ) : showInput ? (
                <ImageModelInput
                  key={`${config.provider}|${config.model}`}
                  provider={config.provider}
                  value={config.model}
                  onCommit={(model) => saveConfig({ model })}
                />
              ) : (
                <select
                  id="image-model"
                  value={config.model}
                  title={selected?.name ? `${selected.name} | ${selected.id}` : config.model}
                  onChange={(e) => {
                    if (e.target.value === OTHER_MODEL) setTyping(true)
                    else saveConfig({ model: e.target.value })
                  }}
                  className="select select-sm w-full pr-8"
                >
                  {!selected && <option value={config.model}>{config.model}</option>}
                  {groupImageModels(listing.models).map(({ vendor, models }) => (
                    <optgroup key={vendor} label={vendor}>
                      {models.map((model) => (
                        <option key={model.id} value={model.id}>{imageModelLabel(model)}</option>
                      ))}
                    </optgroup>
                  ))}
                  <option value={OTHER_MODEL}>Other model id</option>
                </select>
              )}

              {listing.failed && !listing.loading && (
                <p className="mt-1 text-[10px] text-soft-charcoal/45">Could not list image models. Type a model id.</p>
              )}
              {!showInput && !listing.loading && (
                <p className="mt-1 truncate text-[10px] text-soft-charcoal/45" title={config.model}>{config.model}</p>
              )}
            </div>
            {problem && <p className="text-[11px] text-warning">{problem}</p>}
          </fieldset>

          <div className="border-t border-soft-charcoal/10 pt-3 space-y-3">
            <VideoSection settings={settings} saveSettings={saveSettings} />
          </div>
        </>
      )}
    </>
  )
}

/**
 * The image provider's model list, fetched while the section is open and on
 * Refresh. The provider's key and base URL are saved first when they changed,
 * so the main process lists with what's on screen.
 */
function useImageModels(settings: Settings, active: boolean) {
  const provider = settings.imageGeneration.provider
  const providerConfig = settings.providers[provider]
  const [nonce, setNonce] = useState(0)
  const [fetched, setFetched] = useState<{ key: string; models: ImageModelInfo[]; failed: boolean } | null>(null)
  const configKey = `${provider}|${providerConfig.baseUrl}|${providerConfig.apiKey}`
  const requestKey = `${nonce}|${configKey}`
  const current = fetched?.key === requestKey ? fetched : null

  useEffect(() => {
    if (!active || !window.redLedger) return
    let cancelled = false
    const timer = setTimeout(() => {
      window.redLedger.saveSettings(settings)
        .then(() => window.redLedger.listImageModels(provider))
        .then((models) => { if (!cancelled) setFetched({ key: requestKey, models, failed: false }) })
        .catch(() => { if (!cancelled) setFetched({ key: requestKey, models: NO_MODELS, failed: true }) })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
    // Refetch only when the provider, its key or base URL, or Refresh asks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, active])

  return {
    models: current?.models ?? NO_MODELS,
    loading: active && current === null,
    failed: current?.failed ?? false,
    refresh: () => setNonce((n) => n + 1)
  }
}

/**
 * Typed freely, saved on Enter or leaving the field; an empty field goes
 * back to the provider's default model. The parent's key resets it when the
 * saved value changes.
 */
function ImageModelInput({ provider, value, onCommit }: {
  provider: ImageGenerationProvider
  value: string
  onCommit: (model: string) => void
}) {
  const [draft, setDraft] = useState(value)
  const commit = () => {
    const model = draft.trim() || DEFAULT_IMAGE_MODELS[provider]
    setDraft(model)
    if (model !== value) onCommit(model)
  }

  return (
    <>
      <input
        id="image-model"
        type="text"
        list="image-model-suggestions"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') commit() }}
        placeholder={DEFAULT_IMAGE_MODELS[provider]}
        className="input input-sm w-full"
      />
      <datalist id="image-model-suggestions">
        {SUGGESTED_IMAGE_MODELS[provider].map((model) => (
          <option key={model} value={model} />
        ))}
      </datalist>
    </>
  )
}
