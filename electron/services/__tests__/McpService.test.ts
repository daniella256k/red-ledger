import { describe, it, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  McpService,
  flattenMcpToolResult,
  resolveStdioLaunch,
  resolveWorkingFolder,
  shouldFallBackToSse,
  MAX_MCP_RESULT_CHARS,
  type McpServiceDeps
} from '../McpService'
import { McpSignInRequiredError, createMemoryAuthStore } from '../mcpOAuth'
import type { ToolEntry } from '../../lib/tools/registry'
import type { DialogAdapter } from '../WorkspaceService'
import type { McpServerConfig, McpServerStatus, Settings } from '../../../src/types'

// ─── Fakes ──────────────────────────────────────────────────────────────────

const ECHO_SCHEMA = {
  type: 'object',
  properties: {
    message: { type: 'string', description: 'Text to echo' },
    options: {
      type: 'object',
      properties: { loud: { type: 'boolean' } },
      additionalProperties: false
    }
  },
  required: ['message'],
  additionalProperties: false,
  $defs: { unused: { type: 'number' } }
}

interface FakeServer {
  server: Server
  tools: Tool[]
  calls: Array<{ name: string; args: unknown }>
}

/**
 * A real MCP server over an in-memory transport pair. Each connect gets a
 * fresh server, like spawning a new process would.
 */
function createFakeServerFactory(initialTools?: Tool[]) {
  const servers: FakeServer[] = []
  const transports: InMemoryTransport[] = []

  const createTransport = vi.fn((config: McpServerConfig) => {
    if (config.command === 'fail') throw new Error('spawn fail ENOENT')

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const fake: FakeServer = {
      server: new Server(
        { name: `fake-${config.name}`, version: '1.0.0' },
        { capabilities: { tools: { listChanged: true } } }
      ),
      tools: initialTools ?? [
        { name: 'echo', description: 'Echo a message', inputSchema: ECHO_SCHEMA as Tool['inputSchema'] },
        { name: 'fail', description: 'Always fails', inputSchema: { type: 'object' } }
      ],
      calls: []
    }

    fake.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: fake.tools }))
    fake.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      fake.calls.push({ name: request.params.name, args: request.params.arguments })
      if (request.params.name === 'fail') {
        return { isError: true, content: [{ type: 'text', text: 'Something broke' }] }
      }
      return { content: [{ type: 'text', text: `echo: ${String(request.params.arguments?.message)}` }] }
    })
    void fake.server.connect(serverTransport)

    servers.push(fake)
    transports.push(clientTransport)
    return clientTransport
  })

  return { createTransport, servers, transports }
}

function makeSettings(overrides: Partial<Settings> = {}): Settings {
  return { strictMode: false, mcpServers: [], ...overrides } as Settings
}

function stdioServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'srv-1',
    name: 'Everything',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-everything'],
    enabled: true,
    ...overrides
  }
}

function setup(options: {
  settings?: Partial<Settings>
  dialog?: DialogAdapter | null
  tools?: Tool[]
  deps?: Partial<McpServiceDeps>
} = {}) {
  const registry = new Map<string, ToolEntry>()
  const statuses: McpServerStatus[][] = []
  const settings = makeSettings(options.settings)
  const factory = createFakeServerFactory(options.tools)
  const getDialog = vi.fn(() => (options.dialog === undefined ? null : options.dialog))

  const service = new McpService({
    getSettings: () => settings,
    getDialog,
    registerTool: (entry) => registry.set(entry.definition.function.name, entry),
    unregisterTool: (name) => registry.delete(name),
    onStatusChange: (next) => statuses.push(next),
    createTransport: factory.createTransport,
    ...options.deps
  })

  return { service, registry, statuses, settings, factory, getDialog }
}

async function waitForState(service: McpService, id: string, state: McpServerStatus['state']) {
  await vi.waitFor(() => {
    expect(service.getStatuses().find((s) => s.id === id)?.state).toBe(state)
  })
}

let activeService: McpService | null = null
afterEach(async () => {
  await activeService?.closeAll()
  activeService = null
})

// ─── Connections ────────────────────────────────────────────────────────────

describe('McpService connections', () => {
  it('connects enabled servers and registers <server>__<tool> names', async () => {
    const { service, registry } = setup()
    activeService = service
    service.applyServers([stdioServer()])

    expect(service.getStatuses()).toEqual([{ id: 'srv-1', state: 'connecting', toolCount: 0 }])
    await waitForState(service, 'srv-1', 'connected')

    expect([...registry.keys()].sort()).toEqual(['everything__echo', 'everything__fail'])
    expect(service.getStatuses()).toEqual([{
      id: 'srv-1',
      state: 'connected',
      toolCount: 2,
      tools: [{ name: 'echo', description: 'Echo a message' }, { name: 'fail', description: 'Always fails' }]
    }])
  })

  it('stops listing tools when a server keeps sending the same page', async () => {
    const { service, registry, factory: { servers } } = setup()
    activeService = service
    let pages = 0
    service.applyServers([stdioServer()])
    servers[0].server.setRequestHandler(ListToolsRequestSchema, async () => {
      pages += 1
      return { tools: pages === 1 ? servers[0].tools : [], nextCursor: 'again' }
    })
    await waitForState(service, 'srv-1', 'connected')

    expect(pages).toBe(2)
    expect([...registry.keys()].sort()).toEqual(['everything__echo', 'everything__fail'])
  })

  it('passes the server JSON Schema through unchanged', async () => {
    const { service, registry } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')

    const definition = registry.get('everything__echo')!.definition
    expect(definition.type).toBe('function')
    expect(definition.function.description).toBe('Echo a message')
    expect(definition.function.parameters).toEqual(ECHO_SCHEMA)
    // Schemas without properties still get an (empty) properties object.
    expect(registry.get('everything__fail')!.definition.function.parameters)
      .toEqual({ type: 'object', properties: {} })
  })

  it('does not connect disabled servers', () => {
    const { service, factory, registry } = setup()
    activeService = service
    service.applyServers([stdioServer({ enabled: false })])

    expect(factory.createTransport).not.toHaveBeenCalled()
    expect(registry.size).toBe(0)
    expect(service.getStatuses()).toEqual([{ id: 'srv-1', state: 'disabled', toolCount: 0 }])
  })

  it('leaves unchanged servers alone when settings are re-applied', async () => {
    const { service, factory } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')

    service.applyServers([stdioServer()])
    service.applyServers([stdioServer()])
    expect(factory.createTransport).toHaveBeenCalledTimes(1)
  })

  it('reconnects when launch settings change', async () => {
    const { service, factory } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')

    service.applyServers([stdioServer({ args: ['-y', 'other-package'] })])
    await waitForState(service, 'srv-1', 'connected')
    expect(factory.createTransport).toHaveBeenCalledTimes(2)
  })

  it('re-registers tools under the new prefix on rename without reconnecting', async () => {
    const { service, registry, factory } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')

    service.applyServers([stdioServer({ name: 'My Tools' })])
    expect([...registry.keys()].sort()).toEqual(['my-tools__echo', 'my-tools__fail'])
    expect(factory.createTransport).toHaveBeenCalledTimes(1)
  })

  it('unregisters tools and closes the transport when a server is disabled or removed', async () => {
    const { service, registry, factory } = setup()
    activeService = service
    service.applyServers([stdioServer(), stdioServer({ id: 'srv-2', name: 'Second' })])
    await waitForState(service, 'srv-1', 'connected')
    await waitForState(service, 'srv-2', 'connected')
    const closeSpy = vi.spyOn(factory.transports[0], 'close')

    service.applyServers([stdioServer({ enabled: false }), stdioServer({ id: 'srv-2', name: 'Second' })])
    expect([...registry.keys()].sort()).toEqual(['second__echo', 'second__fail'])
    await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled())

    service.applyServers([])
    expect(registry.size).toBe(0)
    expect(service.getStatuses()).toEqual([])
  })

  it('gives servers with the same name unique prefixes', async () => {
    const { service, registry } = setup()
    activeService = service
    service.applyServers([stdioServer(), stdioServer({ id: 'srv-2' })])
    await waitForState(service, 'srv-1', 'connected')
    await waitForState(service, 'srv-2', 'connected')

    expect([...registry.keys()].sort()).toEqual([
      'everything-2__echo', 'everything-2__fail', 'everything__echo', 'everything__fail'
    ])
  })

  it('reports connection failures as an error status', async () => {
    const { service, registry } = setup()
    activeService = service
    service.applyServers([stdioServer({ command: 'fail' })])

    await waitForState(service, 'srv-1', 'error')
    expect(service.getStatuses()[0].error).toMatch(/spawn fail/)
    expect(registry.size).toBe(0)
  })

  it('marks the server as errored when the connection drops', async () => {
    const { service, registry, factory } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')

    await factory.servers[0].server.close()
    await waitForState(service, 'srv-1', 'error')
    expect(service.getStatuses()[0].error).toMatch(/Connection closed/)
    expect(registry.size).toBe(0)
  })

  it('reconnect() opens a fresh connection', async () => {
    const { service, factory } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')
    await factory.servers[0].server.close()
    await waitForState(service, 'srv-1', 'error')

    await service.reconnect('srv-1')
    await waitForState(service, 'srv-1', 'connected')
    expect(factory.createTransport).toHaveBeenCalledTimes(2)
  })

  it('refreshes tools when the server sends tools/list_changed', async () => {
    const { service, registry, factory } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')

    factory.servers[0].tools = [{ name: 'new_tool', inputSchema: { type: 'object' } }]
    await factory.servers[0].server.sendToolListChanged()

    await vi.waitFor(() => expect([...registry.keys()]).toEqual(['everything__new_tool']))
    expect(service.getStatuses()[0].toolCount).toBe(1)
    expect(registry.get('everything__new_tool')!.definition.function.description)
      .toBe('Tool "new_tool" from the "Everything" connection.')
  })

  it('pushes status changes', async () => {
    const { service, statuses } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')

    const states = statuses.map((list) => list[0]?.state)
    expect(states).toContain('connecting')
    expect(states[states.length - 1]).toBe('connected')
  })

  it('closeAll() closes every transport and unregisters every tool', async () => {
    const { service, registry, factory } = setup()
    service.applyServers([stdioServer(), stdioServer({ id: 'srv-2', name: 'Two' })])
    await waitForState(service, 'srv-1', 'connected')
    await waitForState(service, 'srv-2', 'connected')
    const spies = factory.transports.map((transport) => vi.spyOn(transport, 'close'))

    await service.closeAll()
    expect(registry.size).toBe(0)
    for (const spy of spies) expect(spy).toHaveBeenCalled()
  })
})

// ─── Tool calls ─────────────────────────────────────────────────────────────

/** MCP tools only use the window (for Strict Mode); they never touch the workspace. */
function toolContext(win: unknown = null, workspacePath: string | null = null) {
  return { win, workspace: { getWorkspacePath: () => workspacePath } } as never
}

describe('McpService tool calls', () => {
  it('calls the original tool name and flattens text results', async () => {
    const { service, registry, factory } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')

    const result = await registry.get('everything__echo')!.execute({ message: 'hi' }, toolContext())
    expect(result).toEqual({ content: 'echo: hi' })
    expect(factory.servers[0].calls).toEqual([{ name: 'echo', args: { message: 'hi' } }])
  })

  it('returns { error, code } when the tool reports isError', async () => {
    const { service, registry } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')

    const result = await registry.get('everything__fail')!.execute({}, toolContext())
    expect(result).toEqual({ error: 'Something broke', code: 'MCP_ERROR' })
  })

  it('throws MCP_ERROR when the connection is gone', async () => {
    const { service, registry, factory } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')
    const entry = registry.get('everything__echo')!

    await factory.servers[0].server.close()
    await waitForState(service, 'srv-1', 'error')
    await expect(entry.execute({ message: 'x' }, toolContext())).rejects.toMatchObject({ code: 'MCP_ERROR' })
  })

  describe('Strict Mode', () => {
    function dialogAnswering(response: number) {
      return { showMessageBox: vi.fn(async () => ({ response })) }
    }

    it('asks before every call and runs the tool when allowed', async () => {
      const dialog = dialogAnswering(1)
      const { service, registry, factory } = setup({ settings: { strictMode: true }, dialog })
      activeService = service
      service.applyServers([stdioServer()])
      await waitForState(service, 'srv-1', 'connected')

      const win = { id: 'window' }
      await registry.get('everything__echo')!.execute({ message: 'a' }, toolContext(win))
      await registry.get('everything__echo')!.execute({ message: 'b' }, toolContext(win))

      expect(dialog.showMessageBox).toHaveBeenCalledTimes(2)
      const options = (dialog.showMessageBox.mock.calls[0] as unknown[])[0] as Record<string, unknown>
      expect(options.buttons).toEqual(['Deny', 'Allow'])
      expect(options.message).toBe('The assistant wants to use "echo" from Everything')
      expect(String(options.detail)).toContain('"message": "a"')
      expect(factory.servers[0].calls).toHaveLength(2)
    })

    it('returns USER_DENIED without calling the server when denied', async () => {
      const dialog = dialogAnswering(0)
      const { service, registry, factory } = setup({ settings: { strictMode: true }, dialog })
      activeService = service
      service.applyServers([stdioServer()])
      await waitForState(service, 'srv-1', 'connected')

      await expect(registry.get('everything__echo')!.execute({ message: 'a' }, toolContext()))
        .rejects.toMatchObject({ code: 'USER_DENIED' })
      expect(factory.servers[0].calls).toHaveLength(0)
    })

    it('denies when no window is available to ask', async () => {
      const { service, registry, factory } = setup({ settings: { strictMode: true }, dialog: null })
      activeService = service
      service.applyServers([stdioServer()])
      await waitForState(service, 'srv-1', 'connected')

      await expect(registry.get('everything__echo')!.execute({ message: 'a' }, toolContext()))
        .rejects.toMatchObject({ code: 'USER_DENIED' })
      expect(factory.servers[0].calls).toHaveLength(0)
    })

    it('does not call the server once the reply is stopped', async () => {
      const { service, registry, factory } = setup({ settings: { strictMode: false } })
      activeService = service
      service.applyServers([stdioServer()])
      await waitForState(service, 'srv-1', 'connected')

      const stopped = new AbortController()
      stopped.abort()
      const context = { win: null, workspace: { getWorkspacePath: () => null }, signal: stopped.signal } as never
      await expect(registry.get('everything__echo')!.execute({ message: 'a' }, context))
        .rejects.toMatchObject({ code: 'CANCELLED' })
      expect(factory.servers[0].calls).toHaveLength(0)
    })

    it('does not ask when Strict Mode is off', async () => {
      const dialog = dialogAnswering(0)
      const { service, registry } = setup({ settings: { strictMode: false }, dialog })
      activeService = service
      service.applyServers([stdioServer()])
      await waitForState(service, 'srv-1', 'connected')

      await registry.get('everything__echo')!.execute({ message: 'a' }, toolContext())
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
    })
  })
})

// ─── Legacy SSE fallback ────────────────────────────────────────────────────

/** Stands in for a Streamable HTTP transport whose initialize POST gets an HTTP error. */
class RejectingHttpTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: Transport['onmessage']
  closed = false

  constructor(private status: number) {}

  async start(): Promise<void> {}

  async send(): Promise<void> {
    throw new StreamableHTTPError(this.status, `Error POSTing to endpoint: HTTP ${this.status}`)
  }

  async close(): Promise<void> {
    this.closed = true
    this.onclose?.()
  }
}

function remoteServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: 'remote-1',
    name: 'Remote',
    transport: 'http',
    url: 'https://example.com/mcp',
    headers: { Authorization: 'Bearer t' },
    enabled: true,
    ...overrides
  }
}

/**
 * Remote server fake: Streamable HTTP attempts fail with `streamableStatus`,
 * legacy SSE attempts fail with `sseStatus` or reach a real in-memory server.
 */
function setupRemote(options: { streamableStatus?: number; sseStatus?: number } = {}) {
  const base = setup()
  const realCreate = base.factory.createTransport
  const rejected: RejectingHttpTransport[] = []
  const createTransport = vi.fn((config: McpServerConfig, _onStderr: unknown, { legacySse }: { legacySse: boolean }) => {
    const status = legacySse ? options.sseStatus : options.streamableStatus
    if (status !== undefined) {
      const transport = new RejectingHttpTransport(status)
      rejected.push(transport)
      return transport
    }
    return realCreate(config)
  })

  const service = new McpService({
    getSettings: () => base.settings,
    getDialog: () => null,
    registerTool: (entry) => base.registry.set(entry.definition.function.name, entry),
    unregisterTool: (name) => base.registry.delete(name),
    createTransport
  })
  return { service, registry: base.registry, createTransport, rejected }
}

describe('McpService legacy SSE fallback', () => {
  it('retries a remote server over legacy SSE when Streamable HTTP is rejected', async () => {
    const { service, registry, createTransport, rejected } = setupRemote({ streamableStatus: 405 })
    activeService = service
    service.applyServers([remoteServer()])

    await waitForState(service, 'remote-1', 'connected')
    expect(createTransport.mock.calls.map((call) => call[2])).toEqual([{ legacySse: false }, { legacySse: true }])
    expect(rejected[0].closed).toBe(true)
    expect([...registry.keys()].sort()).toEqual(['remote__echo', 'remote__fail'])

    const result = await registry.get('remote__echo')!.execute({ message: 'over sse' }, toolContext())
    expect(result).toEqual({ content: 'echo: over sse' })
  })

  it('stays connected after the rejected first attempt closes', async () => {
    const { service } = setupRemote({ streamableStatus: 404 })
    activeService = service
    service.applyServers([remoteServer()])
    await waitForState(service, 'remote-1', 'connected')

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(service.getStatuses()[0]).toMatchObject({ id: 'remote-1', state: 'connected', toolCount: 2 })
    expect(service.getStatuses()[0].error).toBeUndefined()
  })

  it('does not fall back on auth errors', async () => {
    const { service, createTransport } = setupRemote({ streamableStatus: 401 })
    activeService = service
    service.applyServers([remoteServer()])

    await waitForState(service, 'remote-1', 'error')
    expect(createTransport).toHaveBeenCalledTimes(1)
    expect(service.getStatuses()[0].error).toMatch(/HTTP 401/)
  })

  it('reports both errors when legacy SSE fails too', async () => {
    const { service, createTransport } = setupRemote({ streamableStatus: 404, sseStatus: 404 })
    activeService = service
    service.applyServers([remoteServer()])

    await waitForState(service, 'remote-1', 'error')
    expect(createTransport).toHaveBeenCalledTimes(2)
    expect(service.getStatuses()[0].error).toMatch(/HTTP 404\nLegacy SSE also failed: .*HTTP 404$/)
  })

  it('never tries SSE for local commands', async () => {
    const { service, createTransport } = setupRemote()
    activeService = service
    service.applyServers([stdioServer()])

    await waitForState(service, 'srv-1', 'connected')
    expect(createTransport).toHaveBeenCalledTimes(1)
    expect(createTransport.mock.calls[0][2]).toEqual({ legacySse: false })
  })
})

describe('shouldFallBackToSse', () => {
  it('falls back on 4xx responses other than auth failures', () => {
    for (const code of [400, 404, 405]) expect(shouldFallBackToSse(new StreamableHTTPError(code, 'x'))).toBe(true)
    for (const code of [401, 403, 500, -1]) expect(shouldFallBackToSse(new StreamableHTTPError(code, 'x'))).toBe(false)
  })

  it('ignores errors that are not HTTP responses', () => {
    expect(shouldFallBackToSse(new Error('fetch failed'))).toBe(false)
    expect(shouldFallBackToSse(new StreamableHTTPError(undefined, 'x'))).toBe(false)
  })
})

// ─── Pure helpers ───────────────────────────────────────────────────────────

describe('flattenMcpToolResult', () => {
  it('joins text blocks and summarizes non-text content', () => {
    const result = flattenMcpToolResult({
      content: [
        { type: 'text', text: 'first' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'resource', resource: { uri: 'file:///a.txt', text: 'file body' } },
        { type: 'resource', resource: { uri: 'file:///b.bin', blob: 'AAAA', mimeType: 'application/octet-stream' } },
        { type: 'resource_link', uri: 'file:///c', name: 'c' }
      ]
    })
    expect(result).toEqual({
      content: [
        'first',
        '[image (image/png) not shown]',
        '[resource file:///a.txt]\nfile body',
        '[binary resource file:///b.bin (application/octet-stream) not shown]',
        '[resource link: c file:///c]'
      ].join('\n\n')
    })
  })

  it('falls back to structuredContent only when there is no text', () => {
    expect(flattenMcpToolResult({ content: [], structuredContent: { a: 1 } })).toEqual({ content: '{"a":1}' })
    expect(flattenMcpToolResult({ content: [{ type: 'text', text: 'x' }], structuredContent: { a: 1 } }))
      .toEqual({ content: 'x' })
  })

  it('maps isError to { error, code }', () => {
    expect(flattenMcpToolResult({ isError: true, content: [] }))
      .toEqual({ error: 'The tool reported an error.', code: 'MCP_ERROR' })
  })

  it('supports legacy toolResult and clips huge output', () => {
    expect(flattenMcpToolResult({ toolResult: { ok: true } })).toEqual({ content: '{"ok":true}' })
    const big = flattenMcpToolResult({ content: [{ type: 'text', text: 'x'.repeat(MAX_MCP_RESULT_CHARS + 10) }] })
    expect(String(big.content)).toMatch(/\[truncated: 10 more characters\]$/)
  })
})

// ─── Tool selection ─────────────────────────────────────────────────────────

describe('McpService tool selection', () => {
  it('registers only tools that are switched on, but lists them all', async () => {
    const { service, registry, factory } = setup()
    activeService = service
    service.applyServers([stdioServer({ disabledTools: ['fail'] })])
    await waitForState(service, 'srv-1', 'connected')

    expect([...registry.keys()]).toEqual(['everything__echo'])
    expect(service.getStatuses()[0]).toMatchObject({
      toolCount: 1,
      tools: [{ name: 'echo', description: 'Echo a message' }, { name: 'fail', description: 'Always fails' }]
    })
    expect(factory.createTransport).toHaveBeenCalledTimes(1)
  })

  it('switches tools on and off without reconnecting', async () => {
    const { service, registry, factory } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    await waitForState(service, 'srv-1', 'connected')
    expect(registry.size).toBe(2)

    service.applyServers([stdioServer({ disabledTools: ['echo', 'fail'] })])
    expect(registry.size).toBe(0)
    expect(service.getStatuses()[0]).toMatchObject({ state: 'connected', toolCount: 0 })

    service.applyServers([stdioServer({ disabledTools: ['fail'] })])
    expect([...registry.keys()]).toEqual(['everything__echo'])
    expect(factory.createTransport).toHaveBeenCalledTimes(1)
  })

  it('leaves tools out of the status until connected', () => {
    const { service } = setup()
    activeService = service
    service.applyServers([stdioServer()])
    expect(service.getStatuses()[0].tools).toBeUndefined()
  })
})

// ─── Variables and working folder ───────────────────────────────────────────

describe('McpService variables and working folder', () => {
  const variableContext = () => ({ userHome: tmpdir(), pathSeparator: '/', env: { MY_KEY: 'from-env' } })

  it('fills in variables before launching', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'mcp-ws-'))
    try {
      const { service, factory } = setup({ deps: { variableContext } })
      activeService = service
      service.applyServers([stdioServer({
        args: ['--root', '${workspaceFolder}'],
        env: { API_KEY: '${env:MY_KEY}' },
        cwd: '${workspaceFolder}'
      })], workspace)

      await waitForState(service, 'srv-1', 'connected')
      const launched = factory.createTransport.mock.calls[0][0]
      expect(launched.args).toEqual(['--root', workspace])
      expect(launched.env).toEqual({ API_KEY: 'from-env' })
      expect(launched.cwd).toBe(workspace)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('reports a missing workspace or variable without launching', async () => {
    const { service, factory } = setup({ deps: { variableContext } })
    activeService = service
    service.applyServers([
      stdioServer({ args: ['${workspaceFolder}'] }),
      stdioServer({ id: 'srv-2', name: 'Two', env: { K: '${NOPE}' } })
    ], null)

    await waitForState(service, 'srv-1', 'error')
    await waitForState(service, 'srv-2', 'error')
    expect(service.getStatuses()[0].error).toMatch(/no workspace folder is open/)
    expect(service.getStatuses()[1].error).toMatch(/NOPE is not set/)
    expect(factory.createTransport).not.toHaveBeenCalled()
  })

  it('reports a working folder that does not exist', async () => {
    const { service, factory } = setup({ deps: { variableContext } })
    activeService = service
    service.applyServers([stdioServer({ cwd: join(tmpdir(), 'definitely-missing-mcp-folder') })])

    await waitForState(service, 'srv-1', 'error')
    expect(service.getStatuses()[0].error).toMatch(/does not exist/)
    expect(factory.createTransport).not.toHaveBeenCalled()
  })

  it('restarts only servers that use the workspace folder when it changes', async () => {
    const first = mkdtempSync(join(tmpdir(), 'mcp-ws-'))
    const second = mkdtempSync(join(tmpdir(), 'mcp-ws-'))
    try {
      const { service, factory } = setup({ deps: { variableContext } })
      activeService = service
      const servers = [
        stdioServer({ cwd: '${workspaceFolder}' }),
        stdioServer({ id: 'srv-2', name: 'Plain' })
      ]
      service.applyServers(servers, first)
      await waitForState(service, 'srv-1', 'connected')
      await waitForState(service, 'srv-2', 'connected')
      expect(factory.createTransport).toHaveBeenCalledTimes(2)

      service.applyServers(servers, second)
      await waitForState(service, 'srv-1', 'connected')
      expect(factory.createTransport).toHaveBeenCalledTimes(3)
      expect(factory.createTransport.mock.calls[2][0].cwd).toBe(second)
    } finally {
      rmSync(first, { recursive: true, force: true })
      rmSync(second, { recursive: true, force: true })
    }
  })

  it('refuses tool calls from a chat in another workspace folder', async () => {
    const first = mkdtempSync(join(tmpdir(), 'mcp-ws-'))
    const second = mkdtempSync(join(tmpdir(), 'mcp-ws-'))
    try {
      const { service, registry } = setup({ deps: { variableContext } })
      activeService = service
      service.applyServers([stdioServer({ cwd: '${workspaceFolder}' })], second)
      await waitForState(service, 'srv-1', 'connected')

      const echo = registry.get('everything__echo')!
      await expect(echo.execute({ message: 'a' }, toolContext(null, first))).rejects.toThrow(/different workspace folder/)
      await expect(echo.execute({ message: 'b' }, toolContext(null, second))).resolves.toBeDefined()
    } finally {
      rmSync(first, { recursive: true, force: true })
      rmSync(second, { recursive: true, force: true })
    }
  })
})

describe('resolveWorkingFolder', () => {
  it('defaults to the home folder and expands ~', () => {
    expect(resolveWorkingFolder(undefined, '/home/me')).toBe('/home/me')
    expect(resolveWorkingFolder('  ', '/home/me')).toBe('/home/me')
    expect(resolveWorkingFolder('~', '/home/me')).toBe('/home/me')
    expect(resolveWorkingFolder('~/code', '/home/me')).toBe(join('/home/me', 'code'))
    expect(resolveWorkingFolder('/srv/app', '/home/me')).toBe('/srv/app')
  })
})

// ─── OAuth state ────────────────────────────────────────────────────────────

describe('McpService OAuth', () => {
  it('gives remote servers an auth provider unless they send their own Authorization header', async () => {
    const { service, factory } = setup({ deps: { authStore: createMemoryAuthStore() } })
    activeService = service
    service.applyServers([
      remoteServer({ headers: undefined }),
      remoteServer({ id: 'remote-2', name: 'Keyed', headers: { authorization: 'Bearer k' } })
    ])
    await waitForState(service, 'remote-1', 'connected')
    await waitForState(service, 'remote-2', 'connected')

    const options = factory.createTransport.mock.calls.map((call) => (call as unknown[])[2] as { authProvider?: unknown })
    expect(options[0].authProvider).toBeDefined()
    expect(options[1].authProvider).toBeUndefined()
  })

  it('shows needs_auth instead of an error when the server wants a sign-in', async () => {
    const createTransport = vi.fn((): Transport => {
      throw new McpSignInRequiredError('Sign in to use this server.')
    })
    const { service } = setup({ deps: { authStore: createMemoryAuthStore(), createTransport } })
    activeService = service
    service.applyServers([remoteServer({ headers: undefined })])

    await waitForState(service, 'remote-1', 'needs_auth')
    expect(service.getStatuses()[0]).toMatchObject({ error: 'Sign in to use this server.', toolCount: 0 })
  })

  it('forgets sign-ins of removed servers', () => {
    const store = createMemoryAuthStore()
    store.set('gone', { binding: 'x' })
    store.set('remote-1', { binding: 'y' })
    const { service } = setup({ deps: { authStore: store } })
    activeService = service
    service.applyServers([remoteServer()])
    expect(store.ids()).toEqual(['remote-1'])
  })
})

describe('McpService log secrets', () => {
  it('lists resolved env and header values, client secrets and saved OAuth tokens', async () => {
    const store = createMemoryAuthStore()
    store.set('remote-1', {
      binding: 'b',
      tokens: { access_token: 'oauth-access-q7Zr2mPx', refresh_token: 'oauth-refresh-N8bYh3Jd', token_type: 'Bearer' },
      codeVerifier: 'verifier-Lp2Xz6Hc1R',
      clientInformation: { client_id: 'id', client_secret: 'dyn-client-secret-77' }
    })
    const variableContext = () => ({ userHome: tmpdir(), pathSeparator: '/', env: { MY_KEY: 'resolved-env-Wq4nT8vL' } })
    const { service } = setup({ deps: { authStore: store, variableContext } })
    activeService = service
    service.applyServers([
      stdioServer({ env: { API_KEY: '${env:MY_KEY}' } }),
      remoteServer({ headers: { 'X-Api-Key': 'header-value-Rb5mK2' }, oauth: { clientId: 'c', clientSecret: 'static-client-secret-9' } })
    ], null)
    await waitForState(service, 'srv-1', 'connected')

    const secrets = service.logSecrets()
    for (const value of [
      'resolved-env-Wq4nT8vL', '${env:MY_KEY}', 'header-value-Rb5mK2', 'static-client-secret-9',
      'oauth-access-q7Zr2mPx', 'oauth-refresh-N8bYh3Jd', 'verifier-Lp2Xz6Hc1R', 'dyn-client-secret-77'
    ]) {
      expect(secrets).toContain(value)
    }
  })
})

describe('resolveStdioLaunch', () => {
  it('uses the .cmd shim for npx on Windows and keeps PATHEXT', () => {
    const launch = resolveStdioLaunch(
      { command: 'npx', args: ['-y', 'pkg'], env: { API_KEY: 'k' } },
      'win32',
      { PATHEXT: '.COM;.EXE;.CMD' }
    )
    expect(launch.command).toBe('npx.cmd')
    expect(launch.args).toEqual(['-y', 'pkg'])
    expect(launch.env.API_KEY).toBe('k')
    expect(launch.env.PATHEXT).toBe('.COM;.EXE;.CMD')
  })

  it('leaves other commands and explicit extensions alone', () => {
    expect(resolveStdioLaunch({ command: 'node' }, 'win32').command).toBe('node')
    expect(resolveStdioLaunch({ command: 'npx.cmd' }, 'win32').command).toBe('npx.cmd')
    expect(resolveStdioLaunch({ command: 'npx' }, 'darwin').command).toBe('npx')
  })

  it('adds common install locations to PATH on macOS/Linux', () => {
    const launch = resolveStdioLaunch({ command: 'npx' }, 'darwin')
    expect(launch.env.PATH.split(':')).toContain('/opt/homebrew/bin')
  })

  it('lets the server env override the defaults', () => {
    expect(resolveStdioLaunch({ command: 'x', env: { PATH: '/custom' } }, 'linux').env.PATH).toBe('/custom')
  })
})
