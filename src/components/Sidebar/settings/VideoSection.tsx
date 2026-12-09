import { useEffect, useState } from 'react'
import type { Settings, VideoGenerationSettings, VideoModelInfo } from '@/types'
import {
  DEFAULT_VIDEO_MODEL,
  MAX_VIDEO_SECONDS_LIMIT,
  chosenVideoModelInfo,
  groupVideoModels,
  sameVideoModelInfo,
  videoGenerationProblem,
  videoModelLabel
} from '@/lib/toolVideos'
import { HelpIcon, INLINE_LABEL_CLASS, SMALL_BUTTON_CLASS, ToggleRow, type SettingsSectionProps } from './controls'

/** Chooses "type an id" in the model list. */
const OTHER_MODEL = '\u0000other'
const NO_MODELS: VideoModelInfo[] = []
/** Offered when the model's own resolutions aren't known. */
const COMMON_RESOLUTIONS = ['480p', '720p', '1080p', '4K']

/**
 * The generate_video tool, inside the Images section: on or off, which
 * OpenRouter video model makes the clips, and the settings that set their
 * price (resolution, quality, longest clip, sound), which the chat model
 * doesn't get to choose.
 */
export function VideoSection({ settings, saveSettings }: SettingsSectionProps) {
  const config = settings.videoGeneration
  const saveConfig = (patch: Partial<VideoGenerationSettings>) =>
    saveSettings({ ...settings, videoGeneration: { ...config, ...patch } })

  const listing = useVideoModels(settings, settings.imagesSectionExpanded && config.enabled)
  const [typing, setTyping] = useState(false)
  const showInput = typing || listing.failed || (!listing.loading && listing.models.length === 0)
  const listed = listing.models.find((model) => model.id === config.model) ?? null

  // Keep what the chosen model takes up to date with the listing: it shapes the tool's options.
  useEffect(() => {
    if (listing.loading || listing.failed || listing.models.length === 0) return
    if (!sameVideoModelInfo(config.modelInfo, listed)) {
      saveSettings({ ...settings, videoGeneration: { ...config, modelInfo: listed } })
    }
    // Only when a listing arrives or the model changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listing.models, config.model])

  const info = chosenVideoModelInfo(config) ?? listed
  const resolutions = info?.resolutions ?? (info ? [] : COMMON_RESOLUTIONS)
  const qualities = info?.qualities ?? []
  const problem = config.enabled ? videoGenerationProblem(settings) : null

  return (
    <>
      <ToggleRow
        label="Video Generation"
        help="Offer the generate_video tool, so the chat model can make short clips with the OpenRouter video model below, from a prompt or starting from a picture. Clips are billed by the second and take a few minutes. Models with Vision get to look at stills from each clip."
        helpLabel="Video generation help"
        checked={config.enabled}
        onChange={(enabled) => saveConfig({ enabled })}
      />

      <fieldset disabled={!config.enabled} className="space-y-3 disabled:opacity-45">
        <div>
          <div className="mb-1 flex items-center justify-between">
            <div className="flex items-center gap-1 whitespace-nowrap">
              <label htmlFor="video-model" className={INLINE_LABEL_CLASS}>Video Model</label>
              <HelpIcon
                title="OpenRouter's video models that can make a clip from a prompt. Uses the OpenRouter API key set under Provider."
                label="Video model help"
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
              <span className="text-xs text-soft-charcoal/40">Loading video models...</span>
            </div>
          ) : showInput ? (
            <VideoModelInput
              key={config.model}
              value={config.model}
              onCommit={(model) => saveConfig({ model, modelInfo: listing.models.find((item) => item.id === model) ?? null })}
            />
          ) : (
            <select
              id="video-model"
              value={config.model}
              title={listed?.name ? `${listed.name} | ${listed.id}` : config.model}
              onChange={(e) => {
                if (e.target.value === OTHER_MODEL) {
                  setTyping(true)
                  return
                }
                const model = e.target.value
                saveConfig({ model, modelInfo: listing.models.find((item) => item.id === model) ?? null, resolution: '', quality: '' })
              }}
              className="select select-sm w-full pr-8"
            >
              {!listed && <option value={config.model}>{config.model}</option>}
              {groupVideoModels(listing.models).map(({ vendor, models }) => (
                <optgroup key={vendor} label={vendor}>
                  {models.map((model) => (
                    <option key={model.id} value={model.id}>{videoModelLabel(model)}</option>
                  ))}
                </optgroup>
              ))}
              <option value={OTHER_MODEL}>Other model id</option>
            </select>
          )}

          {listing.failed && !listing.loading && (
            <p className="mt-1 text-[10px] text-soft-charcoal/45">Could not list video models. Type a model id.</p>
          )}
          {!showInput && !listing.loading && (
            <p className="mt-1 truncate text-[10px] text-soft-charcoal/45" title={config.model}>{config.model}</p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div>
            <div className="mb-1 flex items-center gap-1 whitespace-nowrap">
              <label htmlFor="video-resolution" className={INLINE_LABEL_CLASS}>Resolution</label>
              <HelpIcon title="Higher resolutions cost more per second. Default leaves it to the model." label="Video resolution help" />
            </div>
            <select
              id="video-resolution"
              value={config.resolution}
              onChange={(e) => saveConfig({ resolution: e.target.value })}
              className="select select-sm w-full pr-8"
            >
              <option value="">Default</option>
              {config.resolution && !resolutions.includes(config.resolution) && (
                <option value={config.resolution}>{config.resolution}</option>
              )}
              {resolutions.map((resolution) => <option key={resolution} value={resolution}>{resolution}</option>)}
            </select>
          </div>

          <div>
            <div className="mb-1 flex items-center gap-1 whitespace-nowrap">
              <label htmlFor="video-max-duration" className={INLINE_LABEL_CLASS}>Longest Clip</label>
              <HelpIcon title="The longest clip the chat model may ask for, in seconds. Clips are billed by the second." label="Longest clip help" />
            </div>
            <input
              id="video-max-duration"
              type="number"
              min={1}
              max={MAX_VIDEO_SECONDS_LIMIT}
              value={config.maxDuration}
              onChange={(e) => {
                const seconds = parseInt(e.target.value, 10)
                if (Number.isFinite(seconds)) saveConfig({ maxDuration: Math.min(MAX_VIDEO_SECONDS_LIMIT, Math.max(1, seconds)) })
              }}
              className="input input-sm w-full"
            />
          </div>
        </div>

        {qualities.length > 0 && (
          <div>
            <div className="mb-1 flex items-center gap-1 whitespace-nowrap">
              <label htmlFor="video-quality" className={INLINE_LABEL_CLASS}>Quality</label>
              <HelpIcon title="Higher quality costs more and takes longer. Default leaves it to the model." label="Video quality help" />
            </div>
            <select
              id="video-quality"
              value={qualities.includes(config.quality) ? config.quality : ''}
              onChange={(e) => saveConfig({ quality: e.target.value })}
              className="select select-sm w-full pr-8"
            >
              <option value="">Default</option>
              {qualities.map((quality) => <option key={quality} value={quality}>{quality}</option>)}
            </select>
          </div>
        )}

        {info?.audio !== false && (
          <ToggleRow
            label="Sound"
            help="Ask for sound with each clip, for models that can make it. Some models charge more for clips with sound."
            helpLabel="Video sound help"
            checked={config.audio}
            onChange={(audio) => saveConfig({ audio })}
          />
        )}

        {problem && <p className="text-[11px] text-warning">{problem}</p>}
      </fieldset>
    </>
  )
}

/**
 * OpenRouter's video model list, fetched while the section is open and on
 * Refresh. The key and base URL are saved first when they changed, so the
 * main process lists with what's on screen.
 */
function useVideoModels(settings: Settings, active: boolean) {
  const providerConfig = settings.providers.openrouter
  const [nonce, setNonce] = useState(0)
  const [fetched, setFetched] = useState<{ key: string; models: VideoModelInfo[]; failed: boolean } | null>(null)
  const requestKey = `${nonce}|${providerConfig.baseUrl}|${providerConfig.apiKey}`
  const current = fetched?.key === requestKey ? fetched : null

  useEffect(() => {
    if (!active || !window.redLedger) return
    let cancelled = false
    const timer = setTimeout(() => {
      window.redLedger.saveSettings(settings)
        .then(() => window.redLedger.listVideoModels())
        .then((models) => { if (!cancelled) setFetched({ key: requestKey, models, failed: false }) })
        .catch(() => { if (!cancelled) setFetched({ key: requestKey, models: NO_MODELS, failed: true }) })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
    // Refetch only when the key or base URL changes, or Refresh asks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, active])

  return {
    models: current?.models ?? NO_MODELS,
    loading: active && current === null,
    failed: current?.failed ?? false,
    refresh: () => setNonce((n) => n + 1)
  }
}

/** Typed freely, saved on Enter or leaving the field; an empty field goes back to FLUX 3.1 Video. */
function VideoModelInput({ value, onCommit }: { value: string; onCommit: (model: string) => void }) {
  const [draft, setDraft] = useState(value)
  const commit = () => {
    const model = draft.trim() || DEFAULT_VIDEO_MODEL
    setDraft(model)
    if (model !== value) onCommit(model)
  }

  return (
    <input
      id="video-model"
      type="text"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') commit() }}
      placeholder={DEFAULT_VIDEO_MODEL}
      className="input input-sm w-full"
    />
  )
}
