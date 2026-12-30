/** Android apps can't start other programs, so local (stdio) MCP servers say so instead of failing oddly. */
export class StdioClientTransport {
  pid = null
  stderr = null
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: unknown) => void
  async start(): Promise<void> {
    throw new Error('Local (stdio) MCP servers cannot run on Android. Use a server with a web address instead.')
  }
  async send(): Promise<void> {}
  async close(): Promise<void> {}
}
export function getDefaultEnvironment(): Record<string, string> {
  return {}
}
