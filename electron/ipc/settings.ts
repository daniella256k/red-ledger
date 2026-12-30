import { dirname, join } from 'path'
import { handleIpc } from './typedIpc'
import { assertObject } from './validate'
import { SettingsService } from '../services/SettingsService'
import { safeStorageCodec } from './safeStorageCodec'
import type { Settings } from '../../src/types'

/**
 * Thin IPC adapter for settings.
 * All business logic lives in SettingsService.
 *
 * Side effects (like setting workspace path) are wired by the caller
 * via the onSettingsChanged callback.
 */

let service: SettingsService

/** Settings for main-process use, with `${env:NAME}` API keys read from the environment. */
export function getCurrentSettings(): Settings {
  if (!service) {
    throw new Error('SettingsService not initialized')
  }
  return service.getResolved()
}

/** Settings as entered, `${env:NAME}` key references included (for keeping them out of the log). */
export function getEnteredSettings(): Settings {
  if (!service) {
    throw new Error('SettingsService not initialized')
  }
  return service.getCurrent()
}

/** Resolves once saved settings and API keys are on disk (before the app quits). */
export async function settingsSaved(): Promise<void> {
  await service?.saved()
}

export async function registerSettingsHandlers(
  settingsPath: string,
  onSettingsChanged: (settings: Settings) => void
): Promise<void> {
  // API keys are encrypted into a file beside settings.json (so portable mode keeps them together).
  service = await SettingsService.open(settingsPath, {
    secretsPath: join(dirname(settingsPath), 'api-keys.json'),
    getCodec: safeStorageCodec
  })

  // Apply side effects for initial settings
  onSettingsChanged(service.getCurrent())

  handleIpc('settings:load', async () => {
    const settings = await service.load()
    onSettingsChanged(settings)
    return settings
  })

  handleIpc('settings:keyStorage', async () => (await service.keysEncrypted() ? 'encrypted' : 'plain'))

  handleIpc('settings:save', async (_e, settings) => {
    assertObject(settings, 'settings')
    // Applied before the write, so whatever the page asks for next already uses them.
    const written = service.save(settings)
    try {
      onSettingsChanged(service.getCurrent())
    } finally {
      await written
    }
  })
}
