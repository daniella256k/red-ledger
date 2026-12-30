import '@red-ledger/electron/preload'
import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import App from '@/App'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { RedLedgerLogo } from '@/components/ui/RedLedgerLogo'
import { DARK_THEME } from '@/hooks/useDarkMode'
import { useConversationStore, useSettingsStore } from '@/store'
import type { TurnEvent } from '@/types'
import 'temml/dist/Temml-Local.css'
import './mobile.css'
import './asks'
import './effortLevel'
import { openAttachMenu } from './attach'
import { device } from './device'
import { HostDialogs } from './HostDialogs'
import { keepPlace } from './place'
import { receiveShare } from './receive'
import { connect, onWire } from './transport'

window.addEventListener('unhandledrejection', (event) => {
  console.error('Unhandled promise rejection:', event.reason)
})

// ─── The phone follows the app's theme ──────────────────────────────────────

function applyTheme(): void {
  const theme = document.documentElement.getAttribute('data-theme') ?? ''
  localStorage.setItem('theme', theme)
  device.setTheme({ dark: theme === DARK_THEME }).catch(() => {})
}
applyTheme()
new MutationObserver(applyTheme).observe(document.documentElement, { attributeFilter: ['data-theme'] })

// ─── Links open in the phone's browser ──────────────────────────────────────

document.addEventListener('click', (event) => {
  const link = event.target instanceof Element ? event.target.closest('a[href]') : null
  if (!(link instanceof HTMLAnchorElement) || link.download || link.origin === location.origin) return
  event.preventDefault()
  if (/^(https?|mailto):$/.test(link.protocol)) device.openUrl({ url: link.href }).catch(() => {})
}, true)

// ─── Enter starts a new line, as in any phone app; the button sends ─────────

window.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.ctrlKey || event.isComposing) return
  if (event.target instanceof HTMLTextAreaElement && event.target.closest('.mobile-chat')) event.stopPropagation()
}, true)

// ─── A reply under way keeps the app running in the background ──────────────

window.redLedger.onTurnEvent((event: TurnEvent) => {
  if (event.type === 'started') device.keepAlive().catch(() => {})
})

// ─── The last chat and unsent text come back after Android ends the page ────

const place = keepPlace(useConversationStore, localStorage)
document.addEventListener('visibilitychange', () => { if (document.hidden) place.flush() })
// Opening a chat also opens its workspace, which needs the settings.
const settled = new Promise<void>((done) => {
  const stopWaiting = useSettingsStore.subscribe(({ settings }) => {
    if (!settings) return
    stopWaiting()
    done()
  })
}).then(async () => {
  // Something shared to the closed app starts a new chat; otherwise it goes to the chat on screen.
  const { waiting } = await device.isShareWaiting().catch(() => ({ waiting: false }))
  await place.restore(() => window.redLedger.listConversations(), { openLast: !waiting })
    .catch((err) => console.error('Could not go back to the last chat:', err))
  if (waiting) await receiveShare(true)
})
device.addListener('shared', () => void settled.then(() => receiveShare(false))).catch(() => {})

// ─── The + button asks where to look first ──────────────────────────────────

Object.assign(window.redLedger, { openAttachmentFiles: openAttachMenu })

// ─── Start ──────────────────────────────────────────────────────────────────

type Start = { ready: false; error?: string } | { ready: true }
let startState: Start = { ready: false }
let onStart: (state: Start) => void = () => {}
onWire((message) => {
  if (message.t !== 'state') return
  startState = message.ready ? { ready: true } : { ready: false, error: message.error }
  onStart(startState)
})

function Root() {
  const [state, setState] = useState(startState)
  useEffect(() => {
    onStart = setState
    setState(startState)
  }, [])

  if (!state.ready) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 bg-paper p-6 text-center">
        <RedLedgerLogo className="h-16 w-auto" />
        {state.error
          ? <p className="select-text break-words text-sm text-soft-charcoal">Red Ledger could not start: {state.error}</p>
          : <span className="loading loading-spinner text-rca-red" aria-label="Starting" />}
      </div>
    )
  }
  return (
    <>
      <App />
      <HostDialogs />
    </>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <Root />
    </ErrorBoundary>
  </StrictMode>
)

connect().catch((err: unknown) => {
  onStart({ ready: false, error: err instanceof Error ? err.message : String(err) })
})
