import { useState } from 'react'
import type { ImageGenerationProvider, ImageGenerationSettings } from '@/types'
import {
  DEFAULT_IMAGE_MODELS,
  IMAGE_GENERATION_PROVIDERS,
  IMAGE_GENERATION_PROVIDER_LABELS,
  SUGGESTED_IMAGE_MODELS,
  imageGenerationProblem
} from '@/lib/toolImages'
import { HelpIcon, INLINE_LABEL_CLASS, SectionToggle, ToggleRow, type SettingsSectionProps } from './controls'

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

  const problem = config.enabled ? imageGenerationProblem(settings) : null

  return (
    <>
      <SectionToggle
        label="Images"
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
            <div className="flex items-end gap-2">
              <div className="w-28 shrink-0">
                <div className="mb-1 flex items-center gap-1 whitespace-nowrap">
                  <label htmlFor="image-provider" className={INLINE_LABEL_CLASS}>Provider</label>
                  <HelpIcon
                    title="Uses the API key and base URL set for this provider under Provider."
                    label="Image provider help"
                  />
                </div>
                <select
                  id="image-provider"
                  value={config.provider}
                  onChange={(e) => changeProvider(e.target.value as ImageGenerationProvider)}
                  className="select select-sm w-full"
                >
                  {IMAGE_GENERATION_PROVIDERS.map((provider) => (
                    <option key={provider} value={provider}>{IMAGE_GENERATION_PROVIDER_LABELS[provider]}</option>
                  ))}
                </select>
              </div>
              <div className="flex-1 min-w-0">
                <div className="mb-1 flex items-center gap-1 whitespace-nowrap">
                  <label htmlFor="image-model" className={INLINE_LABEL_CLASS}>Image Model</label>
                  <HelpIcon
                    title="Any image model the provider serves. On OpenRouter, google/gemini-2.5-flash-image is Nano Banana and openai/gpt-5-image is GPT Image."
                    label="Image model help"
                  />
                </div>
                <ImageModelInput
                  key={`${config.provider}|${config.model}`}
                  provider={config.provider}
                  value={config.model}
                  onCommit={(model) => saveConfig({ model })}
                />
              </div>
            </div>
            {problem && <p className="text-[11px] text-warning">{problem}</p>}
          </fieldset>
        </>
      )}
    </>
  )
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
