import { create } from 'zustand'
import type { Toast } from '@/types'
import { onNotify, type NotifyOptions } from '@/lib/notify'

type SidebarTab = 'conversations' | 'workspace' | 'settings'

interface UIState {
  sidebarTab: SidebarTab
  workspacePath: string | null
  selectedFilePath: string | null
  /** Bumped when workspace files change on disk (e.g. after a write tool) so the tree reloads. */
  fileTreeVersion: number
  toasts: Toast[]

  setSidebarTab: (tab: SidebarTab) => void
  setWorkspacePath: (path: string | null) => void
  setSelectedFilePath: (path: string | null) => void
  bumpFileTree: () => void
  /** Errors and warnings also go in the app's log file, unless already logged. */
  addToast: (toast: Omit<Toast, 'id'>, options?: NotifyOptions) => void
  removeToast: (id: string) => void
}

let toastCounter = 0

function logToast(toast: Omit<Toast, 'id'>): void {
  try {
    void window.redLedger?.writeLog({ level: toast.type === 'error' ? 'error' : 'warning', message: toast.message })
      ?.catch(() => {})
  } catch {
    // No preload (tests): nothing to log to.
  }
}
const DEFAULT_TOAST_DURATION_MS = 4000

export const useUIStore = create<UIState>((set, get) => ({
  sidebarTab: 'conversations',
  workspacePath: null,
  selectedFilePath: null,
  fileTreeVersion: 0,
  toasts: [],

  setSidebarTab: (tab) => set({ sidebarTab: tab }),

  setWorkspacePath: (path) => set({ workspacePath: path }),

  setSelectedFilePath: (path) => set({ selectedFilePath: path }),

  bumpFileTree: () => set((state) => ({ fileTreeVersion: state.fileTreeVersion + 1 })),

  addToast: (toast, options) => {
    if ((toast.type === 'error' || toast.type === 'warning') && !options?.logged) logToast(toast)
    const id = `toast-${++toastCounter}`
    const duration = toast.duration ?? (toast.type === 'error' ? null : DEFAULT_TOAST_DURATION_MS)

    set((state) => ({
      toasts: [...state.toasts, { ...toast, id }]
    }))

    if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
      // Auto-dismiss non-error toasts unless explicitly made persistent.
      setTimeout(() => {
        get().removeToast(id)
      }, duration)
    }
  },

  removeToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id)
    }))
}))

// Bridge: route notify() calls into the UI store's toast system
onNotify((toast, options) => useUIStore.getState().addToast(toast, options))
