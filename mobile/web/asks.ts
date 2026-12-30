import { create } from 'zustand'
import { device } from './device'
import { onWire, send } from './transport'

/** Answers the backend's questions: dialogs on the page, everything else by the phone. */

export interface MessageBox {
  title?: string
  message: string
  detail?: string
  buttons?: string[]
  defaultId?: number
  cancelId: number
}

export type Dialog =
  | { id: number; kind: 'message'; box: MessageBox }
  | { id: number; kind: 'folder'; folders: string[] }

interface DialogState {
  /** Oldest first; the first one is on screen. */
  dialogs: Dialog[]
  answer: (id: number, value: unknown) => void
}

export const useDialogs = create<DialogState>((set) => ({
  dialogs: [],
  answer: (id, v) => {
    set((state) => ({ dialogs: state.dialogs.filter((dialog) => dialog.id !== id) }))
    void send({ t: 'ans', id, ok: true, v })
  }
}))

function show(dialog: Dialog): void {
  useDialogs.setState((state) => ({
    dialogs: [...state.dialogs.filter((item) => item.id !== dialog.id), dialog]
  }))
}

/** What Back, Escape or a tap outside means for a dialog. */
export function dismissValue(dialog: Dialog): unknown {
  return dialog.kind === 'message' ? dialog.box.cancelId : null
}

const DEVICE_ASKS: Record<string, (args: never) => Promise<unknown>> = {
  pickFiles: async (args: { multiple: boolean }) => (await device.pickFiles(args)).paths,
  saveFile: async (args: { path: string; name: string }) => (await device.saveFile(args)).saved,
  shareFile: (args) => device.shareFile(args),
  openUrl: (args) => device.openUrl(args),
  copyImage: (args) => device.copyImage(args),
  'render.create': (args) => device.renderCreate(args),
  'render.load': (args) => device.renderLoad(args),
  'render.exec': async (args: { id: string; path: string; expression: boolean }) => JSON.parse((await device.renderExec(args)).json) as unknown,
  'render.pdf': (args) => device.renderPdf(args),
  'render.destroy': (args) => device.renderDestroy(args)
}

/** Under way already: the backend repeats open questions when the page says hello. */
const running = new Set<number>()

onWire((message) => {
  if (message.t === 'drop') {
    useDialogs.setState((state) => ({ dialogs: state.dialogs.filter((dialog) => dialog.id !== message.id) }))
    return
  }
  if (message.t !== 'ask') return
  const { id, op, args } = message
  if (op === 'messageBox') {
    show({ id, kind: 'message', box: args as unknown as MessageBox })
    return
  }
  if (op === 'pickFolder') {
    show({ id, kind: 'folder', folders: args.folders as string[] })
    return
  }
  if (running.has(id)) return
  running.add(id)
  const job = DEVICE_ASKS[op]
  Promise.resolve()
    .then(() => {
      if (!job) throw new Error(`Unknown request: ${op}`)
      return job(args as never)
    })
    .then(
      (v) => send({ t: 'ans', id, ok: true, v }),
      (err: unknown) => send({ t: 'ans', id, ok: false, e: err instanceof Error ? err.message : String(err) })
    )
    .finally(() => running.delete(id))
})
