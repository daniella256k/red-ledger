import type { Settings } from '../types'
import { PROVIDERS_ALLOW_BLANK_MODEL, PROVIDER_PREFERRED_MODELS } from '../components/Sidebar/settings/providerDefaults'

/** The model new chats use: the active provider's pick, or its preferred model. */
export function activeModelOf(settings: Settings): string {
  const selected = settings.providers[settings.activeProvider].selectedModel
  return selected !== undefined ? selected : (PROVIDER_PREFERRED_MODELS[settings.activeProvider] || '')
}

/**
 * Settings with `model` as the active provider's model, or null when the
 * provider needs a model and none was given. Settings and the picker under
 * the message box both save through this, so they always agree.
 */
export function withActiveModel(settings: Settings, model: string): Settings | null {
  const trimmed = model.trim()
  if (!trimmed && !PROVIDERS_ALLOW_BLANK_MODEL.has(settings.activeProvider)) return null
  const provider = settings.providers[settings.activeProvider]
  return {
    ...settings,
    ...(trimmed ? { defaultModel: trimmed } : {}),
    providers: {
      ...settings.providers,
      [settings.activeProvider]: { ...provider, selectedModel: trimmed }
    }
  }
}
