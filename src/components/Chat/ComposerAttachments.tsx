import { Paperclip, X } from 'lucide-react'
import { mediaSrc } from '@/lib/attachments'
import type { Attachment } from '@/types'

/** What goes with the next message: photos as small pictures, other files by name. */
export function ComposerAttachments({ attachments, onRemove }: {
  attachments: Attachment[]
  onRemove: (index: number) => void
}) {
  if (attachments.length === 0) return null
  return (
    <div className="composer-attachments flex max-h-40 flex-wrap items-end gap-2.5 overflow-y-auto px-2 pt-2 pb-2">
      {attachments.map((attachment, index) => {
        const src = attachment.kind === 'image' ? mediaSrc(attachment) : null
        const remove = (
          <button
            type="button"
            onClick={() => onRemove(index)}
            className={src ? 'composer-photo-remove' : 'composer-file-remove'}
            aria-label={`Remove ${attachment.name}`}
            title="Remove"
          >
            <X size={12} />
          </button>
        )
        if (src) {
          return (
            <span key={index} className="relative shrink-0">
              <img src={src} alt={attachment.name} title={attachment.name} className="block h-16 w-16 rounded-[10px] bg-base-200 object-cover" />
              {remove}
            </span>
          )
        }
        return (
          <span key={index} className="composer-file inline-flex items-center gap-1.5 rounded-md border border-weathered py-1 pl-2 text-xs text-soft-charcoal/85">
            <Paperclip size={11} className="shrink-0 text-soft-charcoal/40" />
            <span className="max-w-[150px] truncate" title={attachment.name}>{attachment.name}</span>
            {remove}
          </span>
        )
      })}
    </div>
  )
}
