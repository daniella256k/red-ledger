import { useEffect, useState } from 'react'
import { Folder } from 'lucide-react'
import { dismissValue, useDialogs, type Dialog } from './asks'
import { useBackLayer } from './back'

/** The backend's questions, which Electron shows as system dialogs on a desktop. */
export function HostDialogs() {
  const dialog = useDialogs((s) => s.dialogs[0])
  const answer = useDialogs((s) => s.answer)
  const dismiss = () => { if (dialog) answer(dialog.id, dismissValue(dialog)) }
  useBackLayer(dialog !== undefined, dismiss)

  // Close the keyboard, which would cover the buttons.
  const id = dialog?.id
  useEffect(() => {
    if (id !== undefined && document.activeElement instanceof HTMLElement) document.activeElement.blur()
  }, [id])

  if (!dialog) return null
  return (
    <div data-host-dialog className="fixed inset-0 z-[100] flex items-end justify-center bg-black/45 p-3 sm:items-center">
      <div
        role="alertdialog"
        aria-modal="true"
        key={dialog.id}
        className="flex max-h-[85%] w-full max-w-md flex-col gap-4 rounded-xl border border-weathered bg-paper p-4 shadow-xl"
      >
        {dialog.kind === 'message'
          ? <MessageDialog dialog={dialog} onAnswer={(value) => answer(dialog.id, value)} />
          : <FolderDialog dialog={dialog} onAnswer={(value) => answer(dialog.id, value)} />}
      </div>
    </div>
  )
}

function MessageDialog({ dialog, onAnswer }: {
  dialog: Extract<Dialog, { kind: 'message' }>
  onAnswer: (value: number) => void
}) {
  const { title, message, detail, buttons = ['OK'], defaultId } = dialog.box
  return (
    <>
      <div className="min-h-0 space-y-2 overflow-y-auto">
        {title && <h3 className="text-xs font-semibold uppercase tracking-wider text-soft-charcoal/60">{title}</h3>}
        <p className="text-sm font-medium text-soft-charcoal">{message}</p>
        {detail && <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-soft-charcoal/70">{detail}</p>}
      </div>
      <div className={buttons.length > 2 ? 'flex flex-col-reverse gap-2' : 'flex gap-2'}>
        {buttons.map((label, index) => (
          <button
            key={index}
            onClick={() => onAnswer(index)}
            className={`btn flex-1 ${index === defaultId ? 'btn-primary' : 'btn-outline'}`}
          >
            {label}
          </button>
        ))}
      </div>
    </>
  )
}

function FolderDialog({ dialog, onAnswer }: {
  dialog: Extract<Dialog, { kind: 'folder' }>
  onAnswer: (value: string | null) => void
}) {
  const [name, setName] = useState('')
  return (
    <>
      <div className="space-y-1">
        <h3 className="text-sm font-semibold text-soft-charcoal">Workspace folder</h3>
        <p className="text-xs leading-relaxed text-soft-charcoal/60">
          Workspaces are kept inside the app. Use Add files in the Workspace tab to copy files in, and Share to send them out.
        </p>
      </div>
      {dialog.folders.length > 0 && (
        <div className="min-h-0 divide-y divide-weathered overflow-y-auto rounded-lg border border-weathered">
          {dialog.folders.map((folder) => (
            <button key={folder} onClick={() => onAnswer(folder)} className="flex w-full items-center gap-2 px-3 py-3 text-left text-sm">
              <Folder size={16} className="shrink-0 text-soft-charcoal/50" />
              <span className="truncate">{folder}</span>
            </button>
          ))}
        </div>
      )}
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          if (name.trim()) onAnswer(name.trim())
        }}
      >
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="New folder name"
          aria-label="New folder name"
          maxLength={80}
          className="input min-w-0 flex-1"
        />
        <button type="submit" disabled={!name.trim()} className="btn btn-primary">Create</button>
      </form>
      <button onClick={() => onAnswer(null)} className="btn btn-ghost btn-sm">Cancel</button>
    </>
  )
}
