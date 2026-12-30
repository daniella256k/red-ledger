import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import { FilePlus, Menu, MoreVertical, SquarePen } from 'lucide-react'
import { Sidebar } from '@/components/Sidebar'
import { ChatPanel } from '@/components/Chat/ChatPanel'
import { ContextPanel } from '@/components/Context/ContextPanel'
import { useStreaming } from '@/hooks/useStreaming'
import { useConversationStore, useUIStore } from '@/store'
import { notify } from '@/lib/notify'
import { formatError } from '@/lib/errors'
import { APP_NAME, APP_VERSION } from '@/lib/appInfo'
import { emitLocal, ipcRenderer } from './electron'
import { AttachSheet } from './AttachSheet'
import { closeAttachMenu, useAttachMenu } from './attach'
import { useBackLayer } from './back'
import { ChatMenu, useChatHold } from './ChatMenu'
import { JumpToLatest } from './JumpToLatest'
import { useShares } from './receive'
import { ShareNotice } from './ShareNotice'
import { MenuItem, SheetFrame } from './Sheet'
import { usePanelSwipe } from './swipe'
import mobilePackage from '../package.json'

type Sheet = 'menu' | 'log' | { chatId: string } | { help: string } | null

async function addFiles(): Promise<void> {
  try {
    const added = await ipcRenderer.invoke('mobile:addFiles') as string[]
    if (added.length === 0) return
    useUIStore.getState().bumpFileTree()
    notify({ type: 'success', message: added.length === 1 ? `Added ${added[0]}` : `Added ${added.length} files` })
  } catch (err) {
    notify({ type: 'warning', message: formatError(err) })
  }
}

/** Takes the place of the desktop's three side-by-side panes (see scripts/build-web.mjs). */
export function Layout() {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const [sheet, setSheet] = useState<Sheet>(null)
  const closeDrawer = useCallback(() => setDrawerOpen(false), [])
  const closeContext = useCallback(() => setContextOpen(false), [])
  const closeSheet = useCallback(() => setSheet(null), [])
  useBackLayer(drawerOpen, closeDrawer)
  useBackLayer(contextOpen, closeContext)
  useBackLayer(sheet !== null, closeSheet)
  const attachOpen = useAttachMenu((s) => s.answer !== null)
  useBackLayer(attachOpen, closeAttachMenu)
  const sheetOpen = sheet !== null || attachOpen

  const root = useRef<HTMLDivElement>(null)
  const contextPanel = useRef<HTMLElement>(null)
  const contextBackdrop = useRef<HTMLDivElement>(null)
  usePanelSwipe({
    side: 'right', root, panel: contextPanel, backdrop: contextBackdrop,
    open: contextOpen, enabled: !drawerOpen && !sheetOpen, setOpen: setContextOpen
  })

  const drawer = useRef<HTMLElement>(null)
  const drawerBackdrop = useRef<HTMLDivElement>(null)
  usePanelSwipe({
    side: 'left', root, panel: drawer, backdrop: drawerBackdrop,
    open: drawerOpen, enabled: !contextOpen && !sheetOpen, setOpen: setDrawerOpen
  })

  const chat = useRef<HTMLElement>(null)
  const openChatMenu = useCallback((chatId: string) => setSheet({ chatId }), [])
  useChatHold(drawer, openChatMenu)

  // What the desktop shows when the mouse rests on it.
  const showHelp = (event: MouseEvent) => {
    const help = event.target instanceof Element ? event.target.closest('[data-help]')?.getAttribute('title') : null
    if (help) setSheet({ help })
  }

  // Off the bar under the message box, where there's no room for its name and a stray tap would run it.
  const { compact, isStreaming } = useStreaming()
  const canCompact = useConversationStore((s) => {
    const sinceSummary = s.messages.slice(s.messages.map((m) => m.role).lastIndexOf('system') + 1)
    return s.activeConversationId !== null && sinceSummary.some((m) => m.role === 'assistant')
  })

  // Picking a chat (or New Chat) puts it on screen.
  useEffect(() => useConversationStore.subscribe((state, previous) => {
    const opened = state.activeConversationId !== previous.activeConversationId
    const drafted = state.draft !== null && previous.draft === null
    if (opened || drafted) setDrawerOpen(false)
  }), [])

  // Something shared from another app is in the message box: nothing should cover it.
  useEffect(() => useShares.subscribe((state, previous) => {
    if (state.arrived === previous.arrived) return
    setDrawerOpen(false)
    setContextOpen(false)
    setSheet(null)
    closeAttachMenu()
  }), [])

  const run = (action: () => void) => () => {
    setSheet(null)
    action()
  }

  return (
    <div ref={root} className="mobile-app relative h-full w-full overflow-hidden" onClick={showHelp}>
      <main ref={chat} className="mobile-chat relative h-full" inert={drawerOpen || contextOpen || sheetOpen}>
        <ChatPanel />
        <JumpToLatest chat={chat} />
        <ShareNotice chat={chat} />
        <button className="mobile-corner left-1" onClick={() => setDrawerOpen(true)} aria-label="Chats, files and settings">
          <Menu size={20} />
        </button>
        <button className="mobile-corner right-11" onClick={() => void useConversationStore.getState().openDraft()} aria-label="New chat">
          <SquarePen size={19} />
        </button>
        <button className="mobile-corner right-1" onClick={() => setSheet('menu')} aria-label="More">
          <MoreVertical size={20} />
        </button>
      </main>

      <div ref={drawerBackdrop} className={`mobile-backdrop ${drawerOpen ? 'is-open' : ''}`} onClick={closeDrawer} />
      <aside ref={drawer} className={`mobile-drawer ${drawerOpen ? 'is-open' : ''}`} inert={!drawerOpen || sheet !== null}>
        <Sidebar
          onOpenChat={closeDrawer}
          workspaceActions={(
            <button onClick={() => void addFiles()} className="btn btn-sm btn-ghost mx-auto flex w-full max-w-[300px] gap-2">
              <FilePlus size={14} />
              Add files
            </button>
          )}
        />
      </aside>

      {/* Always there, so an edit that isn't saved yet survives closing it. */}
      <div ref={contextBackdrop} className={`mobile-backdrop ${contextOpen ? 'is-open' : ''}`} onClick={closeContext} />
      <aside ref={contextPanel} className={`mobile-drawer is-right ${contextOpen ? 'is-open' : ''}`} aria-label="Context" inert={!contextOpen}>
        <ContextPanel oneAtATime />
      </aside>

      {attachOpen && <AttachSheet />}
      {sheet === 'menu' && (
        <SheetFrame onClose={closeSheet}>
          <MenuItem onClick={run(() => setContextOpen(true))}>Context</MenuItem>
          {canCompact && !isStreaming && <MenuItem onClick={run(() => void compact())}>Compact this chat</MenuItem>}
          <MenuItem onClick={run(() => emitLocal('menu:action', 'exportChat'))}>Export chat</MenuItem>
          <MenuItem onClick={run(() => emitLocal('menu:action', 'importChat'))}>Import chat</MenuItem>
          <MenuItem onClick={() => setSheet('log')}>View log</MenuItem>
          <p className="px-4 pt-3 pb-1 text-xs text-soft-charcoal/50">{APP_NAME} Mobile {mobilePackage.version} | Desktop {APP_VERSION}</p>
        </SheetFrame>
      )}
      {sheet === 'log' && (
        <SheetFrame title="Log" full onClose={closeSheet}><LogView /></SheetFrame>
      )}
      {sheet !== null && typeof sheet === 'object' && ('chatId' in sheet
        ? <ChatMenu chatId={sheet.chatId} onClose={closeSheet} />
        : (
          <SheetFrame title="Help" onClose={closeSheet}>
            <p className="overflow-y-auto whitespace-pre-line px-4 py-2 text-sm leading-relaxed text-soft-charcoal/80">{sheet.help}</p>
          </SheetFrame>
        ))}
    </div>
  )
}

/** The app's log file, with keys and tokens already taken out; the desktop opens it from the Help menu. */
function LogView() {
  const [text, setText] = useState('Loading...')
  useEffect(() => {
    ipcRenderer.invoke('mobile:recentLog').then((log) => setText(String(log) || 'The log is empty.'), (err) => setText(formatError(err)))
  }, [])
  return (
    <div className="flex h-full flex-col">
      <pre className="min-h-0 flex-1 select-text overflow-auto p-3 font-mono text-[11px] leading-relaxed">{text}</pre>
      <button
        className="btn btn-sm btn-outline m-3"
        onClick={() => {
          navigator.clipboard.writeText(text).then(
            () => notify({ type: 'success', message: 'Log copied' }),
            (err) => notify({ type: 'error', message: formatError(err) })
          )
        }}
      >
        Copy
      </button>
    </div>
  )
}
