import { Camera, FolderOpen, Image as ImageIcon, type LucideIcon } from 'lucide-react'
import { attachFrom, closeAttachMenu, type Source } from './attach'
import { SheetFrame } from './Sheet'

const CHOICES: { source: Source; icon: LucideIcon; name: string; hint: string }[] = [
  { source: 'photos', icon: ImageIcon, name: 'Photos', hint: 'Pick from your photos' },
  { source: 'camera', icon: Camera, name: 'Camera', hint: 'Take a picture now' },
  { source: 'files', icon: FolderOpen, name: 'Files', hint: 'PDFs, documents, code, audio' }
]

export function AttachSheet() {
  return (
    <SheetFrame onClose={closeAttachMenu}>
      {CHOICES.map(({ source, icon: Icon, name, hint }) => (
        <button
          key={source}
          onClick={() => void attachFrom(source)}
          className="flex w-full items-center gap-4 px-4 py-2.5 text-left active:bg-base-200"
        >
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-base-200 text-rca-red"><Icon size={20} /></span>
          <span>
            <span className="block text-sm font-semibold text-soft-charcoal">{name}</span>
            <span className="block text-xs text-soft-charcoal/60">{hint}</span>
          </span>
        </button>
      ))}
    </SheetFrame>
  )
}
