import { session, type Session, type WebContents } from 'electron'

/**
 * Lockdown for hidden windows that render untrusted content (Mermaid
 * diagrams, write_pdf's Markdown): an in-memory session of their own that
 * refuses every request but data: URLs, and no navigation or new windows.
 * Belt and braces on top of each page's own CSP, and kept apart from the
 * app's default session, its cookies and its request handlers.
 */

const OFFLINE_PARTITION = 'red-ledger-offline'

let offline: Session | null = null

/** Whether the offline session lets a request through: data: URLs only. */
export function isOfflineRequestAllowed(url: string): boolean {
  return url.startsWith('data:')
}

/** The shared offline session, made on first use. */
export function offlineSession(): Session {
  if (!offline) {
    offline = session.fromPartition(OFFLINE_PARTITION, { cache: false })
    offline.webRequest.onBeforeRequest((details, callback) => {
      callback({ cancel: !isOfflineRequestAllowed(details.url) })
    })
    offline.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  }
  return offline
}

/**
 * Nothing in the page may navigate or open a window. A meta refresh
 * navigates even under a strict CSP, so this is needed as well as the CSP.
 */
export function blockNavigation(webContents: WebContents): void {
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  webContents.on('will-navigate', (event) => event.preventDefault())
}
