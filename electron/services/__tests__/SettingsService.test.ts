/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { DEFAULT_MODEL } from '../../../src/lib/providers'
import { resetLogForTests, setLogForwarder, type ForwardedLogEntry } from '../../lib/log'
import { SettingsService, isApiKeyReference, sanitizeSettings, type SecretCodec } from '../SettingsService'

describe('sanitizeSettings', () => {
  it('returns defaults for undefined input', () => {
    const result = sanitizeSettings(undefined)
    expect(result.activeProvider).toBe('openrouter')
    expect(result.reasoningEffort).toBe('medium')
    expect(result.temperatureEnabled).toBe(false)
    expect(result.temperature).toBe(1.0)
    expect(result.maxTokensEnabled).toBe(false)
    expect(result.maxTokens).toBe(8192)
    expect(result.strictMode).toBe(false)
    expect(result.darkMode).toBe(false)
    expect(result.orgSite).toBe('')
    expect(result.searchToolsEnabled).toBe(true)
    expect(result.defaultModel).toBe(DEFAULT_MODEL)
    expect(result.providers.openrouter.selectedModel).toBe(DEFAULT_MODEL)
    expect(result.providerSectionExpanded).toBe(true)
    expect(result.searchSectionExpanded).toBe(true)
    expect(result.advancedSectionExpanded).toBe(false)
  })

  it('returns defaults for empty object', () => {
    const result = sanitizeSettings({})
    expect(result.activeProvider).toBe('openrouter')
    expect(result.reasoningEffort).toBe('medium')
    expect(result.temperatureEnabled).toBe(false)
    expect(result.maxTokensEnabled).toBe(false)
    expect(result.providers.openai.baseUrl).toBe('https://api.openai.com/v1')
    expect(result.providers.openrouter.baseUrl).toBe('https://openrouter.ai/api/v1')
    expect(result.providers.ollama.baseUrl).toBe('http://localhost:11434')
    expect(result.providers.lmstudio.baseUrl).toBe('http://localhost:1234')
    expect(result.providers.openrouter.selectedModel).toBe(DEFAULT_MODEL)
    expect(result.searchToolsEnabled).toBe(true)
    expect(result.providerSectionExpanded).toBe(true)
    expect(result.searchSectionExpanded).toBe(true)
    expect(result.advancedSectionExpanded).toBe(false)
  })

  it('preserves valid temperatureEnabled value', () => {
    expect(sanitizeSettings({ temperatureEnabled: true } as any).temperatureEnabled).toBe(true)
    expect(sanitizeSettings({ temperatureEnabled: false } as any).temperatureEnabled).toBe(false)
  })

  it('preserves a valid reasoningEffort', () => {
    expect(sanitizeSettings({ reasoningEffort: 'xhigh' } as any).reasoningEffort).toBe('xhigh')
    expect(sanitizeSettings({ reasoningEffort: 'none' } as any).reasoningEffort).toBe('none')
  })

  it('defaults reasoningEffort to medium for invalid input', () => {
    expect(sanitizeSettings({ reasoningEffort: 'turbo' } as any).reasoningEffort).toBe('medium')
  })

  it('turns the old reasoning switch into an effort', () => {
    expect(sanitizeSettings({ reasoningEnabled: false } as any).reasoningEffort).toBe('none')
    expect(sanitizeSettings({ reasoningEnabled: true } as any).reasoningEffort).toBe('medium')
    expect(sanitizeSettings({ reasoningEnabled: false, reasoningEffort: 'high' } as any).reasoningEffort).toBe('high')
    expect(sanitizeSettings({ reasoningEnabled: false } as any)).not.toHaveProperty('reasoningEnabled')
  })

  it('defaults temperatureEnabled for invalid input', () => {
    expect(sanitizeSettings({ temperatureEnabled: 'yes' as any } as any).temperatureEnabled).toBe(false)
  })

  it('preserves valid maxTokensEnabled value', () => {
    expect(sanitizeSettings({ maxTokensEnabled: true } as any).maxTokensEnabled).toBe(true)
    expect(sanitizeSettings({ maxTokensEnabled: false } as any).maxTokensEnabled).toBe(false)
  })

  it('defaults maxTokensEnabled for invalid input', () => {
    expect(sanitizeSettings({ maxTokensEnabled: 'yes' as any } as any).maxTokensEnabled).toBe(false)
  })

  it('defaults favoriteModels to an empty list per provider', () => {
    const result = sanitizeSettings(undefined)
    expect(result.providers.openrouter.favoriteModels).toEqual([])
    expect(result.providers.ollama.favoriteModels).toEqual([])
  })

  it('dedupes favoriteModels and drops non-string or blank entries', () => {
    const result = sanitizeSettings({
      providers: {
        openrouter: { favoriteModels: ['a/model', ' a/model ', '', 42, 'b/model'] }
      }
    } as any)
    expect(result.providers.openrouter.favoriteModels).toEqual(['a/model', 'b/model'])
  })

  it('drops the legacy maxToolCalls key', () => {
    expect('maxToolCalls' in sanitizeSettings({ maxToolCalls: 20 } as any)).toBe(false)
  })

  it('preserves valid darkMode value', () => {
    expect(sanitizeSettings({ darkMode: true } as any).darkMode).toBe(true)
    expect(sanitizeSettings({ darkMode: false } as any).darkMode).toBe(false)
  })

  it('defaults darkMode for invalid input', () => {
    expect(sanitizeSettings({ darkMode: 'yes' as any } as any).darkMode).toBe(false)
  })

  it('clamps temperature to 0–2 range', () => {
    expect(sanitizeSettings({ temperature: -1 } as any).temperature).toBe(0)
    expect(sanitizeSettings({ temperature: 5 } as any).temperature).toBe(2)
    expect(sanitizeSettings({ temperature: 1.5 } as any).temperature).toBe(1.5)
  })

  it('rounds temperature to one decimal', () => {
    expect(sanitizeSettings({ temperature: 0.77 } as any).temperature).toBe(0.8)
    expect(sanitizeSettings({ temperature: 0.14 } as any).temperature).toBe(0.1)
  })

  it('clamps maxTokens to 1–128000', () => {
    expect(sanitizeSettings({ maxTokens: 0 } as any).maxTokens).toBe(1)
    expect(sanitizeSettings({ maxTokens: 200000 } as any).maxTokens).toBe(128000)
    expect(sanitizeSettings({ maxTokens: 1000 } as any).maxTokens).toBe(1000)
  })

  it('floors maxTokens to integer', () => {
    expect(sanitizeSettings({ maxTokens: 1000.7 } as any).maxTokens).toBe(1000)
  })

  it('rejects NaN temperature', () => {
    expect(sanitizeSettings({ temperature: NaN } as any).temperature).toBe(1.0)
  })

  it('rejects NaN maxTokens', () => {
    expect(sanitizeSettings({ maxTokens: NaN } as any).maxTokens).toBe(8192)
  })

  it('accepts the custom provider and fills its defaults', () => {
    const result = sanitizeSettings({ activeProvider: 'custom' } as any)
    expect(result.activeProvider).toBe('custom')
    expect(result.providers.custom.baseUrl).toBe('http://localhost:8080/v1')
    expect(result.providers.custom.apiKey).toBe('')
  })

  it('rejects invalid activeProvider', () => {
    expect(sanitizeSettings({ activeProvider: 'invalid' } as any).activeProvider).toBe('openrouter')
  })

  it('preserves valid provider settings', () => {
    const result = sanitizeSettings({
      providers: {
        openai: { apiKey: 'sk-test', baseUrl: 'https://custom.api.com', models: ['gpt-4'] },
        openrouter: { apiKey: '', baseUrl: '', models: [] },
        ollama: { apiKey: '', baseUrl: '', models: [] }
      }
    } as any)
    expect(result.providers.openai.apiKey).toBe('sk-test')
    expect(result.providers.openai.baseUrl).toBe('https://custom.api.com')
    expect(result.providers.openai.models).toEqual(['gpt-4'])
  })

  it('falls back to default baseUrl for empty string', () => {
    const result = sanitizeSettings({
      providers: {
        openai: { apiKey: '', baseUrl: '', models: [] },
        openrouter: { apiKey: '', baseUrl: '  ', models: [] },
        ollama: { apiKey: '', baseUrl: '', models: [] }
      }
    } as any)
    expect(result.providers.openai.baseUrl).toBe('https://api.openai.com/v1')
    expect(result.providers.openrouter.baseUrl).toBe('https://openrouter.ai/api/v1')
  })

  it('filters non-string model entries', () => {
    const result = sanitizeSettings({
      providers: {
        openai: { apiKey: '', baseUrl: 'https://api.openai.com/v1', models: ['gpt-4', 42, null, 'gpt-3.5'] },
        openrouter: { apiKey: '', baseUrl: '', models: [] },
        ollama: { apiKey: '', baseUrl: '', models: [] },
        lmstudio: { apiKey: '', baseUrl: '', models: [] }
      }
    } as any)
    expect(result.providers.openai.models).toEqual(['gpt-4', 'gpt-3.5'])
  })

  it('drops the removed LM Studio compatibility mode', () => {
    const result = sanitizeSettings({
      providers: {
        lmstudio: { apiKey: '', baseUrl: 'http://localhost:1234/api/v1', models: [], compatibility: 'lmstudio' }
      }
    } as any)
    expect(result.providers.lmstudio).not.toHaveProperty('compatibility')
  })

  it('migrates legacy defaultModel into active provider selectedModel', () => {
    const result = sanitizeSettings({
      activeProvider: 'openai',
      defaultModel: 'gpt-4o-mini'
    } as any)

    expect(result.providers.openai.selectedModel).toBe('gpt-4o-mini')
  })

  it('preserves intentionally blank selectedModel values', () => {
    const result = sanitizeSettings({
      providers: {
        openai: { apiKey: '', baseUrl: 'https://api.openai.com/v1', models: [], selectedModel: '' },
        openrouter: { apiKey: '', baseUrl: 'https://openrouter.ai/api/v1', models: [], selectedModel: '' }
      }
    } as any)

    expect(result.providers.openai.selectedModel).toBe('')
    expect(result.providers.openrouter.selectedModel).toBe('')
  })

  it('preserves lastWorkspacePath when string', () => {
    const result = sanitizeSettings({ lastWorkspacePath: '/home/user/project' } as any)
    expect(result.lastWorkspacePath).toBe('/home/user/project')
  })

  it('nulls lastWorkspacePath for non-string', () => {
    expect(sanitizeSettings({ lastWorkspacePath: 42 } as any).lastWorkspacePath).toBeNull()
    expect(sanitizeSettings({ lastWorkspacePath: undefined } as any).lastWorkspacePath).toBeNull()
  })

  it('preserves orgSite when string', () => {
    const result = sanitizeSettings({ orgSite: 'news.example.com' } as any)
    expect(result.orgSite).toBe('news.example.com')
  })

  it('defaults orgSite for non-string input', () => {
    expect(sanitizeSettings({ orgSite: 42 as any } as any).orgSite).toBe('')
  })

  it('preserves searchToolsEnabled when boolean', () => {
    expect(sanitizeSettings({ searchToolsEnabled: true } as any).searchToolsEnabled).toBe(true)
    expect(sanitizeSettings({ searchToolsEnabled: false } as any).searchToolsEnabled).toBe(false)
  })

  it('defaults searchToolsEnabled for invalid input', () => {
    expect(sanitizeSettings({ searchToolsEnabled: 'yes' as any } as any).searchToolsEnabled).toBe(true)
  })

  it('preserves section visibility preferences when boolean', () => {
    const result = sanitizeSettings({
      providerSectionExpanded: false,
      searchSectionExpanded: false,
      advancedSectionExpanded: true
    } as any)

    expect(result.providerSectionExpanded).toBe(false)
    expect(result.searchSectionExpanded).toBe(false)
    expect(result.advancedSectionExpanded).toBe(true)
  })

  it('defaults section visibility preferences for invalid input', () => {
    const result = sanitizeSettings({
      providerSectionExpanded: 'yes',
      searchSectionExpanded: 1,
      advancedSectionExpanded: null
    } as any)

    expect(result.providerSectionExpanded).toBe(true)
    expect(result.searchSectionExpanded).toBe(true)
    expect(result.advancedSectionExpanded).toBe(false)
  })
})

describe('sanitizeSettings mcpServers', () => {
  it('defaults to no servers and a collapsed Connections section', () => {
    const result = sanitizeSettings(undefined)
    expect(result.mcpServers).toEqual([])
    expect(result.connectionsSectionExpanded).toBe(false)
  })

  it('preserves connectionsSectionExpanded when boolean', () => {
    expect(sanitizeSettings({ connectionsSectionExpanded: true } as any).connectionsSectionExpanded).toBe(true)
    expect(sanitizeSettings({ connectionsSectionExpanded: 'yes' } as any).connectionsSectionExpanded).toBe(false)
  })

  it('keeps valid stdio and http servers', () => {
    const result = sanitizeSettings({
      mcpServers: [
        {
          id: 'a',
          name: '  Everything  ',
          transport: 'stdio',
          command: ' npx ',
          args: ['-y', '@modelcontextprotocol/server-everything'],
          env: { DEBUG: '1' },
          enabled: true
        },
        {
          id: 'b',
          name: 'Remote',
          transport: 'http',
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer x' },
          enabled: false
        }
      ]
    } as any)

    expect(result.mcpServers).toEqual([
      {
        id: 'a',
        name: 'Everything',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-everything'],
        env: { DEBUG: '1' },
        enabled: true
      },
      {
        id: 'b',
        name: 'Remote',
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer x' },
        enabled: false
      }
    ])
  })

  it('drops non-array values and malformed entries', () => {
    expect(sanitizeSettings({ mcpServers: 'nope' } as any).mcpServers).toEqual([])
    const result = sanitizeSettings({
      mcpServers: [
        null,
        'string',
        [],
        { id: 'no-command', name: 'x', transport: 'stdio' },
        { id: 'no-url', name: 'y', transport: 'http' },
        { id: 'ok', name: 'ok', command: 'node' }
      ]
    } as any)
    expect(result.mcpServers.map((s) => s.id)).toEqual(['ok'])
  })

  it('infers transport from url and defaults enabled to true', () => {
    const [server] = sanitizeSettings({
      mcpServers: [{ id: 'r', name: 'r', url: 'http://localhost:3000/mcp' }]
    } as any).mcpServers
    expect(server.transport).toBe('http')
    expect(server.enabled).toBe(true)
  })

  it('drops fields that belong to the other transport', () => {
    const [server] = sanitizeSettings({
      mcpServers: [{
        id: 's',
        name: 's',
        transport: 'stdio',
        command: 'node',
        url: 'https://example.com',
        headers: { a: 'b' }
      }]
    } as any).mcpServers
    expect(server.url).toBeUndefined()
    expect(server.headers).toBeUndefined()
  })

  it('filters bad args/env/header values and stringifies numbers', () => {
    const [stdio, http] = sanitizeSettings({
      mcpServers: [
        { id: 's', name: 's', command: 'node', args: ['a', 2, null, {}], env: { A: 'x', B: 5, C: {}, ' ': 'y' } },
        { id: 'h', name: 'h', transport: 'http', url: 'https://x', headers: 'nope' }
      ]
    } as any).mcpServers
    expect(stdio.args).toEqual(['a', '2'])
    expect(stdio.env).toEqual({ A: 'x', B: '5' })
    expect(http.headers).toBeUndefined()
  })

  it('fills in missing names and ids and makes ids unique', () => {
    const result = sanitizeSettings({
      mcpServers: [
        { command: 'node' },
        { id: 'dup', name: 'One', command: 'node' },
        { id: 'dup', name: 'Two', command: 'node' }
      ]
    } as any)
    expect(result.mcpServers.map((s) => s.id)).toEqual(['mcp-1', 'dup', 'dup-2'])
    expect(result.mcpServers[0].name).toBe('Server 1')
  })

  it('accepts common transport spellings', () => {
    const result = sanitizeSettings({
      mcpServers: [
        { id: 'a', name: 'a', transport: 'streamable-http', url: 'https://x' },
        { id: 'b', name: 'b', transport: 'garbage', command: 'node' }
      ]
    } as any)
    expect(result.mcpServers.map((s) => s.transport)).toEqual(['http', 'stdio'])
  })

  it('keeps a working folder for local commands and OAuth options for remote servers', () => {
    const [stdio, http] = sanitizeSettings({
      mcpServers: [
        { id: 's', name: 's', command: 'node', cwd: ' ${workspaceFolder} ', oauth: { clientId: 'x' } },
        { id: 'h', name: 'h', transport: 'http', url: 'https://x', cwd: '/tmp', oauth: { clientId: 'app', callbackPort: 'bad' } }
      ]
    } as any).mcpServers
    expect(stdio.cwd).toBe('${workspaceFolder}')
    expect(stdio.oauth).toBeUndefined()
    expect(http.cwd).toBeUndefined()
    expect(http.oauth).toEqual({ clientId: 'app' })
  })

  it('keeps switched-off tools as a list of unique names', () => {
    const [server] = sanitizeSettings({
      mcpServers: [{ id: 's', name: 's', command: 'node', disabledTools: ['a', 'a', 3, null, 'b'] }]
    } as any).mcpServers
    expect(server.disabledTools).toEqual(['a', '3', 'b'])
  })
})

describe('SettingsService on disk', () => {
  async function withTempDir(fn: (dir: string) => Promise<void>) {
    const dir = mkdtempSync(join(tmpdir(), 'rl-settings-'))
    try {
      await fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  it('saves through a temp file and leaves only settings.json behind', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const service = await SettingsService.open(path)
      await service.save({ ...service.getCurrent(), tavilyApiKey: 'tvly-key' })

      expect(JSON.parse(readFileSync(path, 'utf-8')).tavilyApiKey).toBe('tvly-key')
      expect(existsSync(`${path}.tmp`)).toBe(false)
      expect((await SettingsService.open(path)).getCurrent().tavilyApiKey).toBe('tvly-key')
    })
  })

  it('keeps one copy of a corrupt file before falling back to defaults', async () => {
    await withTempDir(async (dir) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const path = join(dir, 'settings.json')
        writeFileSync(path, '{"tavilyApiKey": "tvly-key", ')

        const service = await SettingsService.open(path)
        await service.load()
        expect(service.getCurrent().tavilyApiKey).toBe('')

        const kept = readdirSync(dir).filter((name) => name.startsWith('settings.json.corrupt-'))
        expect(kept).toHaveLength(1)
        expect(readFileSync(join(dir, kept[0]), 'utf-8')).toContain('tvly-key')
      } finally {
        warn.mockRestore()
      }
    })
  })

  /** Stands in for safeStorage: reversible, and never the plain text. */
  const fakeCodec = (encrypted = true): SecretCodec => ({
    encrypted,
    encode: (text) => Buffer.from(`sealed:${text}`).toString('base64'),
    decode: (data) => {
      const text = Buffer.from(data, 'base64').toString()
      if (!text.startsWith('sealed:')) throw new Error('not ours')
      return text.slice('sealed:'.length)
    }
  })

  it('keeps API keys out of settings.json when they can be encrypted', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const secretsPath = join(dir, 'api-keys.json')
      const service = await SettingsService.open(path, { secretsPath, getCodec: () => fakeCodec() })
      const current = service.getCurrent()
      await service.save({
        ...current,
        tavilyApiKey: 'tvly-secret',
        providers: { ...current.providers, openai: { ...current.providers.openai, apiKey: 'sk-secret' } }
      })

      expect(readFileSync(path, 'utf-8')).not.toContain('secret')
      expect(readFileSync(secretsPath, 'utf-8')).not.toContain('secret')
      const reopened = await SettingsService.open(path, { secretsPath, getCodec: () => fakeCodec() })
      expect(reopened.getCurrent().tavilyApiKey).toBe('tvly-secret')
      expect(reopened.getCurrent().providers.openai.apiKey).toBe('sk-secret')
      expect(await reopened.keysEncrypted()).toBe(true)
    })
  })

  it('moves plain-text keys from an older settings.json into the key file', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const secretsPath = join(dir, 'api-keys.json')
      writeFileSync(path, JSON.stringify({ serpApiKey: 'serp-old' }))

      const service = await SettingsService.open(path, { secretsPath, getCodec: () => fakeCodec() })

      expect(service.getCurrent().serpApiKey).toBe('serp-old')
      expect(readFileSync(path, 'utf-8')).not.toContain('serp-old')
      expect(existsSync(secretsPath)).toBe(true)
    })
  })

  it('stores keys as plain text when there is no keychain', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const secretsPath = join(dir, 'api-keys.json')
      const service = await SettingsService.open(path, { secretsPath, getCodec: () => fakeCodec(false) })
      await service.save({ ...service.getCurrent(), tavilyApiKey: 'tvly-plain' })

      expect(JSON.parse(readFileSync(path, 'utf-8')).tavilyApiKey).toBe('tvly-plain')
      expect(existsSync(secretsPath)).toBe(false)
      expect(await service.keysEncrypted()).toBe(false)
    })
  })

  it('moves keys out of a key file that can be read but no longer written encrypted', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const secretsPath = join(dir, 'api-keys.json')
      // Saved when encryption counted as available (Linux basic_text before this fix).
      const before = await SettingsService.open(path, { secretsPath, getCodec: () => fakeCodec() })
      await before.save({ ...before.getCurrent(), tavilyApiKey: 'tvly-old' })

      // Now it counts as plain, but the old file can still be decrypted.
      const plainButReads = (): SecretCodec => ({ ...fakeCodec(false), decodeEncrypted: fakeCodec().decode })
      const service = await SettingsService.open(path, { secretsPath, getCodec: plainButReads })

      expect(service.getCurrent().tavilyApiKey).toBe('tvly-old')
      expect(await service.keysEncrypted()).toBe(false)
      expect(JSON.parse(readFileSync(path, 'utf-8')).tavilyApiKey).toBe('tvly-old')
      expect(existsSync(secretsPath)).toBe(false)

      // A key cleared later stays cleared.
      await service.save({ ...service.getCurrent(), tavilyApiKey: '' })
      expect((await SettingsService.open(path, { secretsPath, getCodec: plainButReads })).getCurrent().tavilyApiKey).toBe('')
    })
  })

  it('keeps a key file it cannot read when saving without a keychain', async () => {
    await withTempDir(async (dir) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const path = join(dir, 'settings.json')
        const secretsPath = join(dir, 'api-keys.json')
        writeFileSync(path, '{}')
        writeFileSync(secretsPath, JSON.stringify({ encrypted: true, data: 'b3RoZXI=' }))

        const service = await SettingsService.open(path, { secretsPath, getCodec: () => fakeCodec(false) })
        await service.save({ ...service.getCurrent(), darkMode: true })

        expect(existsSync(secretsPath)).toBe(true)
      } finally {
        warn.mockRestore()
      }
    })
  })

  it('keeps ${env:NAME} keys as written and reads them from the environment', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const secretsPath = join(dir, 'api-keys.json')
      const env = { MY_TAVILY: 'tvly-from-env' }
      const service = await SettingsService.open(path, { secretsPath, getCodec: () => fakeCodec(), env })
      await service.save({ ...service.getCurrent(), tavilyApiKey: '${env:MY_TAVILY}', serpApiKey: '${env:UNSET_KEY}' })

      expect(JSON.parse(readFileSync(path, 'utf-8')).tavilyApiKey).toBe('${env:MY_TAVILY}')
      expect(service.getCurrent().tavilyApiKey).toBe('${env:MY_TAVILY}')
      expect(service.getResolved().tavilyApiKey).toBe('tvly-from-env')
      expect(service.getResolved().serpApiKey).toBe('')
      expect(isApiKeyReference('sk-abc')).toBe(false)
    })
  })

  it('gets the keys back when the keychain is only unavailable for one start', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const secretsPath = join(dir, 'api-keys.json')
      let available = true
      const codec = fakeCodec()
      const open = () => SettingsService.open(path, {
        secretsPath,
        getCodec: () => ({
          ...codec,
          decode: (data: string) => {
            if (!available) throw new Error('Keychain unavailable')
            return codec.decode(data)
          }
        })
      })
      await (await open()).save({ ...sanitizeSettings(undefined), tavilyApiKey: 'tavily-secret', serpApiKey: 'old-serp' })

      available = false
      const locked = await open()
      expect(locked.getCurrent().tavilyApiKey).toBe('')
      await locked.save({ ...locked.getCurrent(), serpApiKey: 'new-serp', darkMode: true })

      available = true
      const back = (await open()).getCurrent()
      expect([back.tavilyApiKey, back.serpApiKey, back.darkMode]).toEqual(['tavily-secret', 'new-serp', true])
      // Saved with the rest again, so a key cleared from now on stays cleared.
      expect(readdirSync(dir).sort()).toEqual(['api-keys.json', 'settings.json'])
      const service = await open()
      await service.save({ ...service.getCurrent(), tavilyApiKey: '' })
      expect((await open()).getCurrent().tavilyApiKey).toBe('')
    })
  })

  it('reads settings saved with a byte order mark', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      writeFileSync(path, '\uFEFF' + JSON.stringify({ ...sanitizeSettings(undefined), orgSite: 'example.org' }))
      expect((await SettingsService.open(path)).getCurrent().orgSite).toBe('example.org')
    })
  })

  it('starts without keys when the key file belongs to another keychain', async () => {
    await withTempDir(async (dir) => {
      const entries: ForwardedLogEntry[] = []
      setLogForwarder((entry) => entries.push(entry))
      try {
        const path = join(dir, 'settings.json')
        const secretsPath = join(dir, 'api-keys.json')
        writeFileSync(path, '{}')
        writeFileSync(secretsPath, JSON.stringify({ encrypted: true, data: 'b3RoZXI=' }))

        const service = await SettingsService.open(path, { secretsPath, getCodec: () => fakeCodec() })

        expect(service.getCurrent().tavilyApiKey).toBe('')
        expect(entries).toEqual([expect.objectContaining({ level: 'warn', scope: 'SettingsService', message: 'Could not read saved API keys' })])
      } finally {
        resetLogForTests()
      }
    })
  })

  /** Like fakeCodec, but each call finishes later, and later still the earlier it was made. */
  const slowCodec = () => {
    const codec = fakeCodec()
    let calls = 0
    const later = async <T>(work: () => T | Promise<T>): Promise<T> => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, 25 - 8 * calls++)))
      return work()
    }
    return async (): Promise<SecretCodec> => ({
      encrypted: true,
      encode: (text) => later(() => codec.encode(text)),
      decode: (data) => later(() => codec.decode(data))
    })
  }

  it('uses a saved key at once and writes quick saves in order', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const options = { secretsPath: join(dir, 'api-keys.json'), getCodec: slowCodec() }
      const service = await SettingsService.open(path, options)
      const writes = ['one', 'two', 'three'].map((key) => service.save({ ...service.getCurrent(), tavilyApiKey: key, orgSite: key }))

      expect(service.getResolved().tavilyApiKey).toBe('three')
      expect(existsSync(options.secretsPath)).toBe(false)
      await Promise.all(writes)

      const reopened = (await SettingsService.open(path, options)).getCurrent()
      expect([reopened.tavilyApiKey, reopened.orgSite]).toEqual(['three', 'three'])
    })
  })

  it('waits for saves in progress when asked, as on quit', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const options = { secretsPath: join(dir, 'api-keys.json'), getCodec: slowCodec() }
      const service = await SettingsService.open(path, options)
      void service.save({ ...service.getCurrent(), tavilyApiKey: 'last-moment' })
      await service.saved()

      expect(existsSync(options.secretsPath)).toBe(true)
      expect((await SettingsService.open(path, options)).getCurrent().tavilyApiKey).toBe('last-moment')
    })
  })

  it('does not let a load already in progress undo a newer save', async () => {
    await withTempDir(async (dir) => {
      const options = { secretsPath: join(dir, 'api-keys.json'), getCodec: slowCodec() }
      const service = await SettingsService.open(join(dir, 'settings.json'), options)
      await service.save({ ...service.getCurrent(), tavilyApiKey: 'older' })

      const loading = service.load()
      const saving = service.save({ ...service.getCurrent(), tavilyApiKey: 'newer' })

      expect((await loading).tavilyApiKey).toBe('newer')
      await saving
      expect(service.getCurrent().tavilyApiKey).toBe('newer')
    })
  })

  it('leaves the saved files alone when encrypting fails, and saves again after', async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, 'settings.json')
      const secretsPath = join(dir, 'api-keys.json')
      const codec = fakeCodec()
      let working = true
      const options = {
        secretsPath,
        getCodec: () => ({ ...codec, encode: async (text: string) => {
          if (!working) throw new Error('Keychain locked')
          return codec.encode(text)
        } })
      }
      const service = await SettingsService.open(path, options)
      await service.save({ ...service.getCurrent(), tavilyApiKey: 'tvly-kept' })
      const before = [readFileSync(path, 'utf-8'), readFileSync(secretsPath, 'utf-8')]

      working = false
      await expect(service.save({ ...service.getCurrent(), serpApiKey: 'serp-new' })).rejects.toThrow('Keychain locked')
      expect([readFileSync(path, 'utf-8'), readFileSync(secretsPath, 'utf-8')]).toEqual(before)
      expect(before[0]).not.toContain('serp-new')

      working = true
      await service.save(service.getCurrent())
      const reopened = (await SettingsService.open(path, options)).getCurrent()
      expect([reopened.tavilyApiKey, reopened.serpApiKey]).toEqual(['tvly-kept', 'serp-new'])
    })
  })
})
