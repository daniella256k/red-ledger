import { describe, expect, it, vi } from 'vitest'

type RequestHandler = (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void
type PermissionHandler = (webContents: unknown, permission: string, callback: (granted: boolean) => void) => void

const fake = vi.hoisted(() => ({
  partitions: [] as Array<{ partition: string; options: unknown }>,
  onBeforeRequest: null as RequestHandler | null,
  permissionHandler: null as PermissionHandler | null
}))

vi.mock('electron', () => ({
  session: {
    fromPartition: (partition: string, options: unknown) => {
      fake.partitions.push({ partition, options })
      return {
        webRequest: { onBeforeRequest: (handler: RequestHandler) => { fake.onBeforeRequest = handler } },
        setPermissionRequestHandler: (handler: PermissionHandler) => { fake.permissionHandler = handler }
      }
    }
  }
}))

const { blockNavigation, isOfflineRequestAllowed, offlineSession } = await import('../offlineSession')

function decide(url: string): boolean {
  let cancel: boolean | undefined
  fake.onBeforeRequest!({ url }, (response) => { cancel = response.cancel })
  return cancel!
}

describe('offlineSession', () => {
  it('is one in-memory session, made once', () => {
    const first = offlineSession()
    expect(offlineSession()).toBe(first)
    expect(fake.partitions).toEqual([{ partition: 'red-ledger-offline', options: { cache: false } }])
    // A persist: partition would write to disk.
    expect(fake.partitions[0].partition.startsWith('persist:')).toBe(false)
  })

  it('cancels every request but data: URLs', () => {
    offlineSession()
    expect(decide('data:text/html;charset=utf-8,%3Cp%3Ehi')).toBe(false)
    for (const url of [
      'http://127.0.0.1:47123/x', 'http://192.168.0.1/router.png', 'https://example.com/a.css',
      'file:///C:/Users/me/secret.txt', 'ws://localhost/socket', 'blob:null/1234', 'about:blank'
    ]) {
      expect(decide(url), url).toBe(true)
      expect(isOfflineRequestAllowed(url), url).toBe(false)
    }
  })

  it('denies every permission', () => {
    offlineSession()
    const callback = vi.fn()
    fake.permissionHandler!({}, 'media', callback)
    expect(callback).toHaveBeenCalledWith(false)
  })
})

describe('blockNavigation', () => {
  it('denies new windows and prevents navigation', () => {
    let openHandler: ((details: { url: string }) => unknown) | undefined
    const listeners = new Map<string, (event: { preventDefault(): void }) => void>()
    blockNavigation({
      setWindowOpenHandler: (handler: (details: { url: string }) => unknown) => { openHandler = handler },
      on: (name: string, listener: (event: { preventDefault(): void }) => void) => { listeners.set(name, listener) }
    } as never)

    expect(openHandler?.({ url: 'https://example.com' })).toEqual({ action: 'deny' })
    const event = { preventDefault: vi.fn() }
    listeners.get('will-navigate')?.(event)
    expect(event.preventDefault).toHaveBeenCalledOnce()
  })
})
