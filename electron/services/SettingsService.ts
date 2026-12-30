import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { sep } from 'path'
import type {
  Settings,
  ProviderName,
  ProviderSettings,
  ModelOptions,
  ImageGenerationSettings,
  VideoGenerationSettings,
  VideoModelInfo,
  McpServerConfig
} from '../../src/types'
import {
  expandMcpVariables,
  normalizeMcpTransport,
  sanitizeMcpOAuth,
  sanitizeStringArray,
  sanitizeStringRecord
} from '../../src/lib/mcpConfig'
import { DEFAULT_MODEL, DEFAULT_PROVIDER, PROVIDER_NAMES, isProviderName } from '../../src/lib/providers'
import { MAX_CONTEXT_WINDOW, MIN_CONTEXT_WINDOW } from '../../src/lib/modelOptions'
import { DEFAULT_IMAGE_MODELS, isImageGenerationProvider } from '../../src/lib/toolImages'
import { DEFAULT_MAX_VIDEO_SECONDS, DEFAULT_VIDEO_MODEL, MAX_VIDEO_SECONDS_LIMIT } from '../../src/lib/toolVideos'
import { DEFAULT_REASONING_EFFORT, isReasoningEffort } from '../../src/lib/reasoningEffort'
import { describeError, log } from '../lib/log'
import { SerialQueue } from '../lib/serialQueue'

const DEFAULT_SETTINGS: Settings = {
  activeProvider: DEFAULT_PROVIDER,
  providers: {
    openai: {
      apiKey: '',
      baseUrl: 'https://api.openai.com/v1',
      models: []
    },
    openrouter: {
      apiKey: '',
      baseUrl: 'https://openrouter.ai/api/v1',
      models: [],
      selectedModel: DEFAULT_MODEL
    },
    ollama: {
      apiKey: '',
      baseUrl: 'http://localhost:11434',
      models: []
    },
    lmstudio: {
      apiKey: '',
      baseUrl: 'http://localhost:1234',
      models: []
    },
    custom: {
      apiKey: '',
      baseUrl: 'http://localhost:8080/v1',
      models: []
    }
  },
  defaultModel: DEFAULT_MODEL,
  reasoningEffort: DEFAULT_REASONING_EFFORT,
  temperatureEnabled: false,
  temperature: 1.0,
  maxTokensEnabled: false,
  maxTokens: 8192,
  strictMode: false,
  darkMode: false,
  tavilyApiKey: '',
  serpApiKey: '',
  orgSite: '',
  searchToolsEnabled: true,
  offlineMode: false,
  autoCompact: true,
  lastWorkspacePath: null,
  providerSectionExpanded: true,
  searchSectionExpanded: true,
  advancedSectionExpanded: false,
  connectionsSectionExpanded: false,
  customToolsSectionExpanded: false,
  imagesSectionExpanded: false,
  imageGeneration: {
    enabled: false,
    provider: 'openrouter',
    model: DEFAULT_IMAGE_MODELS.openrouter
  },
  videoGeneration: {
    enabled: false,
    model: DEFAULT_VIDEO_MODEL,
    modelInfo: null,
    resolution: '',
    quality: '',
    maxDuration: DEFAULT_MAX_VIDEO_SECONDS,
    audio: true
  },
  mcpServers: []
}

const MAX_MCP_SERVERS = 50
const MAX_MCP_NAME_LENGTH = 64


/**
 * Write to a temp file, then rename it over the target, so a crash or power
 * loss mid-save can't leave a half-written settings.json (and lost API keys).
 */
function writeFileAtomic(path: string, content: string): void {
  const tempPath = `${path}.tmp`
  writeFileSync(tempPath, content, 'utf-8')
  try {
    renameSync(tempPath, path)
  } catch {
    // Windows refuses to replace a file another process holds open (antivirus,
    // sync clients). Fall back to a direct write rather than failing the save.
    writeFileSync(path, content, 'utf-8')
    rmSync(tempPath, { force: true })
  }
}

// ─── API keys ───────────────────────────────────────────────────────────────

/** Encrypts API keys at rest; in the app, Electron's safeStorage (DPAPI on Windows). */
export interface SecretCodec {
  /** False when the system has no keychain to encrypt with. */
  encrypted: boolean
  encode(text: string): string | Promise<string>
  decode(data: string): string | Promise<string>
  /** For a codec that can't encrypt: reads a key file saved encrypted earlier, when possible here. */
  decodeEncrypted?(data: string): string | Promise<string>
}

interface SecretField {
  id: string
  get: (settings: Settings) => string
  set: (settings: Settings, value: string) => void
}

/** Every API key in settings, by a stable id for the key file. */
const SECRET_FIELDS: SecretField[] = [
  ...PROVIDER_NAMES.map((name): SecretField => ({
    id: `provider:${name}`,
    get: (settings) => settings.providers[name].apiKey,
    set: (settings, value) => { settings.providers[name].apiKey = value }
  })),
  {
    id: 'search:tavily',
    get: (settings) => settings.tavilyApiKey,
    set: (settings, value) => { settings.tavilyApiKey = value }
  },
  {
    id: 'search:serpapi',
    get: (settings) => settings.serpApiKey,
    set: (settings, value) => { settings.serpApiKey = value }
  }
]

/**
 * A key field holding `${env:NAME}` (or any `${...}` reference) names where the
 * key lives instead of holding it, so it stays readable in settings.json.
 */
export function isApiKeyReference(value: string): boolean {
  return value.includes('${')
}

/** Where a key file that couldn't be read is kept (see readSecrets). */
function asidePath(secretsPath: string): string {
  return `${secretsPath}.unreadable`
}

function cloneSettings(settings: Settings): Settings {
  return JSON.parse(JSON.stringify(settings)) as Settings
}

export interface SettingsServiceOptions {
  /** Where encrypted API keys are kept; without it (or a codec) keys stay in settings.json. */
  secretsPath?: string
  /** Called on each save and load, since the keychain may only be ready after app start. */
  getCodec?: () => SecretCodec | Promise<SecretCodec>
  /** Environment for `${env:NAME}` key references; defaults to process.env. */
  env?: Record<string, string | undefined>
}

/**
 * Domain service for application settings.
 * Owns load/save/sanitize logic. No Electron imports.
 *
 * API keys are written to a separate key file, encrypted, when a codec that
 * can encrypt is available; settings.json then holds them blank. Keys written
 * as `${env:NAME}` stay in settings.json and are read from the environment.
 *
 * Encrypting takes a moment, so files are read and written one after another,
 * in order. A save applies to the running app at once, before it is written.
 *
 * The caller (IPC handler) is responsible for applying side effects
 * like setting the workspace path — this service just manages data.
 */
export class SettingsService {
  private settingsPath: string
  private options: SettingsServiceOptions
  private currentSettings: Settings
  private resolvedSettings: Settings
  /** The key file exists but couldn't be read on the last load. */
  private keyFileUnreadable = false
  /** Keys from a file set aside earlier are among the current ones, so it can go once they are saved. */
  private asideKeysMerged = false
  /** Set once a corrupt settings file has been copied aside, so repeat loads don't copy it again. */
  private keptCorruptCopy = false
  private files = new SerialQueue()
  /** Counts saves, so a load that was already reading doesn't undo a newer one. */
  private saves = 0

  private constructor(settingsPath: string, options: SettingsServiceOptions) {
    this.settingsPath = settingsPath
    this.options = options
    this.currentSettings = sanitizeSettings(undefined)
    this.resolvedSettings = this.currentSettings
  }

  static async open(settingsPath: string, options: SettingsServiceOptions = {}): Promise<SettingsService> {
    const service = new SettingsService(settingsPath, options)
    await service.load()
    return service
  }

  /** Settings as the user entered them, `${env:NAME}` key references included (for the Settings panel). */
  getCurrent(): Settings {
    return this.currentSettings
  }

  /** Settings with key references replaced by their values, for the code that uses the keys. */
  getResolved(): Settings {
    return this.resolvedSettings
  }

  /** Whether API keys are saved encrypted rather than as plain text. */
  async keysEncrypted(): Promise<boolean> {
    return await this.secretStorage() !== null
  }

  load(): Promise<Settings> {
    const savesBefore = this.saves
    return this.files.run(async () => {
      const loaded = await this.loadFromDisk()
      if (this.saves === savesBefore) this.apply(loaded)
      return this.currentSettings
    })
  }

  /** Applies the settings at once; resolves when they are on disk. */
  save(settings: Settings): Promise<Settings> {
    const sanitized = sanitizeSettings(settings)
    this.saves += 1
    this.apply(sanitized)
    return this.files.run(async () => {
      await this.write(sanitized)
      return sanitized
    })
  }

  /** Resolves once every save so far has been written (or has failed). */
  saved(): Promise<void> {
    return this.files.idle()
  }

  private apply(settings: Settings): void {
    this.currentSettings = settings
    this.resolvedSettings = this.resolveKeys(settings)
  }

  /** Only from inside the `files` queue. */
  private async write(sanitized: Settings): Promise<void> {
    const storage = await this.secretStorage()
    if (storage) {
      const onDisk = cloneSettings(sanitized)
      const secrets: Record<string, string> = {}
      for (const field of SECRET_FIELDS) {
        const value = field.get(sanitized)
        if (!value || isApiKeyReference(value)) continue
        secrets[field.id] = value
        field.set(onDisk, '')
      }
      // Encrypted before any file is touched, in case that fails.
      const data = await storage.codec.encode(JSON.stringify(secrets))
      this.setAsideUnreadableKeys(storage.path)
      // Keys first: if the settings write then fails, the old file still has them.
      writeFileAtomic(storage.path, JSON.stringify({ encrypted: true, data }))
      if (this.asideKeysMerged) {
        rmSync(asidePath(storage.path), { force: true })
        this.asideKeysMerged = false
      }
      writeFileAtomic(this.settingsPath, JSON.stringify(onDisk, null, 2))
    } else {
      writeFileAtomic(this.settingsPath, JSON.stringify(sanitized, null, 2))
      // A key file this system can read was merged on load, so its keys are
      // in settings.json now; left behind, it would put back keys cleared
      // since. One it can't read (another session's keychain) is kept.
      if (this.options.secretsPath && await this.canReadOldKeyFile()) {
        rmSync(this.options.secretsPath, { force: true })
      }
    }
  }

  private async secretStorage(): Promise<{ path: string; codec: SecretCodec } | null> {
    const { secretsPath, getCodec } = this.options
    if (!secretsPath || !getCodec) return null
    try {
      const codec = await getCodec()
      return codec.encrypted ? { path: secretsPath, codec } : null
    } catch {
      return null
    }
  }

  /** Whether a codec that can't encrypt can still read a key file saved encrypted earlier. */
  private async canReadOldKeyFile(): Promise<boolean> {
    try {
      return typeof (await this.options.getCodec?.())?.decodeEncrypted === 'function'
    } catch {
      return false
    }
  }

  /**
   * Keys from the encrypted key file, and from one set aside earlier that can
   * be read again; empty when there is none or it can't be read here.
   */
  private async readSecrets(): Promise<Record<string, string>> {
    const { secretsPath, getCodec } = this.options
    this.keyFileUnreadable = false
    this.asideKeysMerged = false
    if (!secretsPath || !getCodec) return {}

    let secrets: Record<string, string> = {}
    if (existsSync(secretsPath)) {
      try {
        secrets = await this.decodeSecrets(secretsPath, await getCodec())
      } catch (err) {
        // The keychain is not available right now, or it is another computer's
        // or user's (a copied portable folder, say): the keys have to be
        // entered again, and the file is set aside on save.
        log.warn('SettingsService', 'Could not read saved API keys', describeError(err))
        this.keyFileUnreadable = true
      }
    }
    if (existsSync(asidePath(secretsPath))) {
      try {
        secrets = { ...await this.decodeSecrets(asidePath(secretsPath), await getCodec()), ...secrets }
        this.asideKeysMerged = true
      } catch {
        // Still not readable here; it stays for when it is.
      }
    }
    return secrets
  }

  private async decodeSecrets(path: string, codec: SecretCodec): Promise<Record<string, string>> {
    const decode = codec.encrypted
      ? (data: string) => codec.decode(data)
      : codec.decodeEncrypted ? (data: string) => codec.decodeEncrypted!(data) : null
    if (!decode) throw new Error('Encryption is not available')
    const file = JSON.parse(readFileSync(path, 'utf-8')) as { data?: unknown }
    if (typeof file.data !== 'string') return {}
    const parsed = JSON.parse(await decode(file.data)) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    )
  }

  /** Keeps a key file that couldn't be read, which a save would otherwise replace for good. */
  private setAsideUnreadableKeys(secretsPath: string): void {
    if (!this.keyFileUnreadable) return
    try {
      copyFileSync(secretsPath, asidePath(secretsPath))
    } catch (err) {
      log.warn('SettingsService', 'Could not keep the unreadable API key file', describeError(err))
    }
    this.keyFileUnreadable = false
  }

  private resolveKeys(settings: Settings): Settings {
    if (!SECRET_FIELDS.some((field) => isApiKeyReference(field.get(settings)))) return settings
    const resolved = cloneSettings(settings)
    const context = { workspaceFolder: null, userHome: homedir(), pathSeparator: sep, env: this.options.env ?? process.env }
    for (const field of SECRET_FIELDS) {
      const value = field.get(settings)
      if (!isApiKeyReference(value)) continue
      try {
        field.set(resolved, expandMcpVariables(value, context).trim())
      } catch {
        // An unset variable reads as no key, so the request fails as a missing key would.
        field.set(resolved, '')
      }
    }
    return resolved
  }

  /** Only from inside the `files` queue: it may move keys to where they belong. */
  private async loadFromDisk(): Promise<Settings> {
    try {
      if (existsSync(this.settingsPath)) {
        // Notepad and PowerShell can save a byte order mark, which JSON doesn't allow.
        const raw = readFileSync(this.settingsPath, 'utf-8').replace(/^\uFEFF/, '')
        const parsed = JSON.parse(raw) as Partial<Settings>
        const settings = sanitizeSettings(parsed)

        // Keys saved as plain text (before 1.9, or without a keychain) move
        // into the encrypted key file the first time it can be written.
        const hasPlainKeys = SECRET_FIELDS.some((field) => {
          const value = field.get(settings)
          return value.length > 0 && !isApiKeyReference(value)
        })
        const keysFromFile = await this.addSavedKeys(settings)
        const encrypting = await this.secretStorage() !== null
        // Or the other way: a key file that can be read but no longer
        // written encrypted (see safeStorageCodec) moves into settings.json.
        if (((hasPlainKeys || this.asideKeysMerged) && encrypting) || (keysFromFile > 0 && !encrypting)) {
          try {
            await this.write(settings)
          } catch (err) {
            log.warn('SettingsService', 'Could not move API keys to their storage', describeError(err))
          }
        }
        return settings
      }
    } catch (err) {
      // Corrupted settings file: use defaults, but keep a copy first, since the
      // next save overwrites it and it may hold the only copy of API keys.
      if (!this.keptCorruptCopy) {
        try {
          const keptPath = `${this.settingsPath}.corrupt-${Date.now()}`
          copyFileSync(this.settingsPath, keptPath)
          this.keptCorruptCopy = true
          log.warn('SettingsService', `Could not read settings; kept a copy at ${keptPath}`, describeError(err))
        } catch {
          // Nothing more we can do; fall back to defaults.
        }
      }
    }
    // Saved keys still apply, so the next save doesn't drop them from the key file.
    const defaults = sanitizeSettings(undefined)
    await this.addSavedKeys(defaults)
    return defaults
  }

  /** Fills blank key fields from the encrypted key file; returns how many it filled. */
  private async addSavedKeys(settings: Settings): Promise<number> {
    const secrets = await this.readSecrets()
    let filled = 0
    for (const field of SECRET_FIELDS) {
      const saved = secrets[field.id]
      if (saved && !field.get(settings)) {
        field.set(settings, saved)
        filled += 1
      }
    }
    return filled
  }
}

// ─── Sanitization (exported for testing) ────────────────────────────────────

function sanitizeProviderSettings(value: unknown, defaults: ProviderSettings): ProviderSettings {
  const raw = value && typeof value === 'object'
    ? value as Partial<ProviderSettings>
    : {}

  const models = Array.isArray(raw.models)
    ? raw.models.filter((m): m is string => typeof m === 'string')
    : defaults.models

  const favoriteModels = Array.isArray(raw.favoriteModels)
    ? Array.from(new Set(
      raw.favoriteModels
        .filter((m): m is string => typeof m === 'string')
        .map((m) => m.trim())
        .filter((m) => m.length > 0)
    ))
    : []

  return {
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : defaults.apiKey,
    baseUrl: typeof raw.baseUrl === 'string' && raw.baseUrl.trim().length > 0
      ? raw.baseUrl
      : defaults.baseUrl,
    models,
    selectedModel: typeof raw.selectedModel === 'string'
      ? raw.selectedModel
      : defaults.selectedModel,
    favoriteModels,
    ...sanitizeModelOptionsField(raw.modelOptions)
  }
}

/** One model's settings, keeping only valid fields; null when none are left (the defaults apply). */
export function sanitizeModelOptions(value: unknown): ModelOptions | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const options: ModelOptions = {}
  if (typeof raw.contextWindow === 'number' && Number.isInteger(raw.contextWindow)
    && raw.contextWindow >= MIN_CONTEXT_WINDOW && raw.contextWindow <= MAX_CONTEXT_WINDOW) {
    options.contextWindow = raw.contextWindow
  }
  if (raw.tools === 'on' || raw.tools === 'off') options.tools = raw.tools
  if (raw.vision === 'on' || raw.vision === 'off') options.vision = raw.vision
  return Object.keys(options).length > 0 ? options : null
}

function sanitizeModelOptionsField(value: unknown): Pick<ProviderSettings, 'modelOptions'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([model, options]) => [model.trim(), sanitizeModelOptions(options)] as const)
    .filter((entry): entry is readonly [string, ModelOptions] => entry[0].length > 0 && entry[1] !== null)
  return entries.length > 0 ? { modelOptions: Object.fromEntries(entries) } : {}
}

/** Image generation settings, each field falling back to its default; a blank model takes the provider's default. */
export function sanitizeImageGeneration(value: unknown): ImageGenerationSettings {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  const provider = isImageGenerationProvider(raw.provider) ? raw.provider : DEFAULT_SETTINGS.imageGeneration.provider
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.imageGeneration.enabled,
    provider,
    model: model || DEFAULT_IMAGE_MODELS[provider]
  }
}

function stringList(value: unknown, limit = 40): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list = [...new Set(value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && item.length <= 40).map((item) => item.trim()))]
  return list.length > 0 ? list.slice(0, limit) : undefined
}

/** A stored video model listing entry, kept to known fields and sane values; null when it isn't one. */
export function sanitizeVideoModelInfo(value: unknown): VideoModelInfo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) return null
  const durations = Array.isArray(raw.durations)
    ? [...new Set(raw.durations.filter((item): item is number => Number.isInteger(item) && item > 0 && item <= 600))].sort((a, b) => a - b)
    : []
  const frameImages = Array.isArray(raw.frameImages)
    ? raw.frameImages.filter((item): item is 'first_frame' | 'last_frame' => item === 'first_frame' || item === 'last_frame')
    : []
  const aspectRatios = stringList(raw.aspectRatios)
  const resolutions = stringList(raw.resolutions)
  const qualities = stringList(raw.qualities)
  return {
    id,
    ...(typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name.trim().slice(0, 200) } : {}),
    ...(durations.length > 0 ? { durations } : {}),
    ...(aspectRatios ? { aspectRatios } : {}),
    ...(resolutions ? { resolutions } : {}),
    ...(qualities ? { qualities } : {}),
    ...(frameImages.length > 0 ? { frameImages: [...new Set(frameImages)] } : {}),
    ...(typeof raw.audio === 'boolean' ? { audio: raw.audio } : {})
  }
}

/** Video generation settings, each field falling back to its default; a blank model takes FLUX 3.1 Video. */
export function sanitizeVideoGeneration(value: unknown): VideoGenerationSettings {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  const defaults = DEFAULT_SETTINGS.videoGeneration
  const model = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : defaults.model
  const modelInfo = sanitizeVideoModelInfo(raw.modelInfo)
  const maxDuration = typeof raw.maxDuration === 'number' && Number.isFinite(raw.maxDuration)
    ? Math.min(MAX_VIDEO_SECONDS_LIMIT, Math.max(1, Math.round(raw.maxDuration)))
    : defaults.maxDuration
  const shortText = (item: unknown) => (typeof item === 'string' && item.length <= 40 ? item.trim() : '')
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    model,
    modelInfo: modelInfo?.id === model ? modelInfo : null,
    resolution: shortText(raw.resolution),
    quality: shortText(raw.quality),
    maxDuration,
    audio: typeof raw.audio === 'boolean' ? raw.audio : defaults.audio
  }
}

function sanitizeMcpServer(value: unknown, index: number): McpServerConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>

  const command = typeof raw.command === 'string' ? raw.command.trim() : ''
  const url = typeof raw.url === 'string' ? raw.url.trim() : ''
  const transport = normalizeMcpTransport(raw.transport, url.length > 0)
  if (transport === 'stdio' ? !command : !url) return null

  const rawName = typeof raw.name === 'string' ? raw.name.trim().slice(0, MAX_MCP_NAME_LENGTH) : ''
  const id = typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id.trim() : `mcp-${index + 1}`

  const server: McpServerConfig = {
    id,
    name: rawName || `Server ${index + 1}`,
    transport,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true
  }
  const disabledTools = sanitizeStringArray(raw.disabledTools)
  if (disabledTools) server.disabledTools = [...new Set(disabledTools)]

  if (transport === 'stdio') {
    server.command = command
    const args = sanitizeStringArray(raw.args)
    const env = sanitizeStringRecord(raw.env)
    if (args) server.args = args
    if (env) server.env = env
    if (typeof raw.cwd === 'string' && raw.cwd.trim()) server.cwd = raw.cwd.trim()
  } else {
    server.url = url
    const headers = sanitizeStringRecord(raw.headers)
    const oauth = sanitizeMcpOAuth(raw.oauth)
    if (headers) server.headers = headers
    if (oauth) server.oauth = oauth
  }

  return server
}

/**
 * Keep well-formed MCP servers only: each needs a command (stdio) or a URL
 * (http). Fields for the other transport are dropped, and ids are made unique.
 */
export function sanitizeMcpServers(value: unknown): McpServerConfig[] {
  if (!Array.isArray(value)) return []

  const seenIds = new Set<string>()
  const servers: McpServerConfig[] = []
  for (const [index, entry] of value.slice(0, MAX_MCP_SERVERS).entries()) {
    const server = sanitizeMcpServer(entry, index)
    if (!server) continue
    let id = server.id
    for (let n = 2; seenIds.has(id); n++) id = `${server.id}-${n}`
    seenIds.add(id)
    servers.push({ ...server, id })
  }
  return servers
}

export function sanitizeSettings(settings: Partial<Settings> | undefined): Settings {
  const s = settings ?? {}

  const providers = PROVIDER_NAMES.reduce((acc, providerName) => {
    acc[providerName] = sanitizeProviderSettings(
      s.providers?.[providerName],
      DEFAULT_SETTINGS.providers[providerName]
    )
    return acc
  }, {} as Record<ProviderName, ProviderSettings>)

  const activeProvider = isProviderName(s.activeProvider)
    ? s.activeProvider
    : DEFAULT_SETTINGS.activeProvider

  const defaultModel = typeof s.defaultModel === 'string' && s.defaultModel.trim().length > 0
    ? s.defaultModel
    : DEFAULT_SETTINGS.defaultModel

  const activeRawSelectedModel = typeof s.providers?.[activeProvider]?.selectedModel === 'string'

  // Backward compatibility: migrate legacy global defaultModel into the
  // active provider's selectedModel when no explicit per-provider value exists.
  if (!activeRawSelectedModel) {
    providers[activeProvider] = {
      ...providers[activeProvider],
      selectedModel: defaultModel
    }
  }

  // Clamp temperature: 0–2
  const temperature = typeof s.temperature === 'number' && !isNaN(s.temperature)
    ? Math.round(Math.max(0, Math.min(2, s.temperature)) * 10) / 10
    : DEFAULT_SETTINGS.temperature

  const temperatureEnabled = typeof s.temperatureEnabled === 'boolean'
    ? s.temperatureEnabled
    : DEFAULT_SETTINGS.temperatureEnabled

  // Settings from before effort levels had an on/off switch: off becomes 'none'.
  const legacyReasoningOff = (s as { reasoningEnabled?: unknown }).reasoningEnabled === false
  const reasoningEffort = isReasoningEffort(s.reasoningEffort)
    ? s.reasoningEffort
    : legacyReasoningOff ? 'none' : DEFAULT_SETTINGS.reasoningEffort

  // Clamp maxTokens: 1–128000
  const maxTokens = typeof s.maxTokens === 'number' && !isNaN(s.maxTokens)
    ? Math.max(1, Math.min(128000, Math.floor(s.maxTokens)))
    : DEFAULT_SETTINGS.maxTokens

  const maxTokensEnabled = typeof s.maxTokensEnabled === 'boolean'
    ? s.maxTokensEnabled
    : DEFAULT_SETTINGS.maxTokensEnabled

  return {
    activeProvider,
    providers,
    defaultModel,
    reasoningEffort,
    temperatureEnabled,
    temperature,
    maxTokensEnabled,
    maxTokens,
    strictMode: typeof s.strictMode === 'boolean' ? s.strictMode : DEFAULT_SETTINGS.strictMode,
    darkMode: typeof s.darkMode === 'boolean' ? s.darkMode : DEFAULT_SETTINGS.darkMode,
    tavilyApiKey: typeof s.tavilyApiKey === 'string' ? s.tavilyApiKey : DEFAULT_SETTINGS.tavilyApiKey,
    serpApiKey: typeof s.serpApiKey === 'string' ? s.serpApiKey : DEFAULT_SETTINGS.serpApiKey,
    orgSite: typeof s.orgSite === 'string' ? s.orgSite : DEFAULT_SETTINGS.orgSite,
    searchToolsEnabled: typeof s.searchToolsEnabled === 'boolean'
      ? s.searchToolsEnabled
      : DEFAULT_SETTINGS.searchToolsEnabled,
    offlineMode: typeof s.offlineMode === 'boolean' ? s.offlineMode : DEFAULT_SETTINGS.offlineMode,
    autoCompact: typeof s.autoCompact === 'boolean' ? s.autoCompact : DEFAULT_SETTINGS.autoCompact,
    lastWorkspacePath: typeof s.lastWorkspacePath === 'string'
      ? s.lastWorkspacePath
      : null,
    providerSectionExpanded: typeof s.providerSectionExpanded === 'boolean'
      ? s.providerSectionExpanded
      : DEFAULT_SETTINGS.providerSectionExpanded,
    searchSectionExpanded: typeof s.searchSectionExpanded === 'boolean'
      ? s.searchSectionExpanded
      : DEFAULT_SETTINGS.searchSectionExpanded,
    advancedSectionExpanded: typeof s.advancedSectionExpanded === 'boolean'
      ? s.advancedSectionExpanded
      : DEFAULT_SETTINGS.advancedSectionExpanded,
    connectionsSectionExpanded: typeof s.connectionsSectionExpanded === 'boolean'
      ? s.connectionsSectionExpanded
      : DEFAULT_SETTINGS.connectionsSectionExpanded,
    customToolsSectionExpanded: typeof s.customToolsSectionExpanded === 'boolean'
      ? s.customToolsSectionExpanded
      : DEFAULT_SETTINGS.customToolsSectionExpanded,
    imagesSectionExpanded: typeof s.imagesSectionExpanded === 'boolean'
      ? s.imagesSectionExpanded
      : DEFAULT_SETTINGS.imagesSectionExpanded,
    imageGeneration: sanitizeImageGeneration(s.imageGeneration),
    videoGeneration: sanitizeVideoGeneration(s.videoGeneration),
    mcpServers: sanitizeMcpServers(s.mcpServers)
  }
}

/**
 * Resolve the settings.json path, checking for portable mode first.
 */
export function resolveSettingsPath(resourcesPath: string, userDataPath: string): string {
  const portablePath = `${resourcesPath}/settings.json`
  if (existsSync(portablePath)) {
    return portablePath
  }
  return `${userDataPath}/settings.json`
}

/**
 * Resolve the database path, checking for portable mode first.
 */
export function resolveDbPath(resourcesPath: string, userDataPath: string): string {
  const settingsPath = `${resourcesPath}/settings.json`
  if (existsSync(settingsPath)) {
    return `${resourcesPath}/conversations.db`
  }
  return `${userDataPath}/conversations.db`
}
