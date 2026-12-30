import type { ReactNode } from 'react'
import { X } from 'lucide-react'

export function MenuItem({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <button onClick={onClick} className="block w-full px-4 py-3.5 text-left text-sm active:bg-base-200">{children}</button>
}

/** A panel from the bottom of the screen. */
export function SheetFrame({ title, full = false, onClose, children }: {
  title?: string
  full?: boolean
  onClose: () => void
  children: ReactNode
}) {
  return (
    <>
      <div className="mobile-backdrop is-open" onClick={onClose} />
      <section className={`mobile-sheet ${full ? 'is-full' : ''}`} aria-label={title ?? 'Menu'}>
        {title && (
          <header className="flex items-center justify-between border-b border-weathered pl-4">
            <h2 className="min-w-0 truncate text-sm font-semibold">{title}</h2>
            <button onClick={onClose} className="shrink-0 p-3" aria-label="Close"><X size={20} /></button>
          </header>
        )}
        <div className={full ? 'min-h-0 flex-1 overflow-hidden' : 'py-2'}>{children}</div>
      </section>
    </>
  )
}
