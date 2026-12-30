import { create } from 'zustand'
import { describeFailedAttachments } from '@/lib/attachments'
import { formatError } from '@/lib/errors'
import { notify } from '@/lib/notify'
import type { Attachment, AttachmentParseResult } from '@/types'
import { device, type Picked } from './device'
import { ipcRenderer } from './electron'

/** The + button's menu, and what becomes of the files picked in it. */

export type Source = 'photos' | 'camera' | 'files'

const PICK: Record<Source, () => Promise<Picked>> = {
  photos: () => device.pickPhotos(),
  camera: () => device.takePhoto(),
  files: () => device.pickFiles({ multiple: true, forChat: true })
}

/** Large photos take a moment to get ready; anything quicker needs no message. */
const SLOW_MS = 1200

export const useAttachMenu = create<{ answer: ((attachments: Attachment[]) => void) | null }>(() => ({ answer: null }))

/** Takes the place of the desktop's file window (window.redLedger.openAttachmentFiles). */
export function openAttachMenu(): Promise<Attachment[]> {
  closeAttachMenu()
  return new Promise((answer) => useAttachMenu.setState({ answer }))
}

export function closeAttachMenu(): void {
  useAttachMenu.getState().answer?.([])
  useAttachMenu.setState({ answer: null })
}

export async function attachFrom(source: Source): Promise<void> {
  const { answer } = useAttachMenu.getState()
  useAttachMenu.setState({ answer: null })
  try {
    answer?.(await readPicked(await PICK[source]()))
  } catch (err) {
    notify({ type: 'warning', message: formatError(err) })
    answer?.([])
  }
}

/** Turns files Android copied in into attachments, and says which ones could not be. */
export async function readPicked({ paths, failed }: Picked): Promise<Attachment[]> {
  const slow = setTimeout(() => notify({ type: 'info', message: 'Adding files...' }), SLOW_MS)
  try {
    const result = paths.length === 0
      ? { attachments: [], failed: [] }
      : await ipcRenderer.invoke('attachment:parseFiles', paths) as AttachmentParseResult
    const allFailed = [...failed, ...result.failed]
    if (allFailed.length > 0) notify({ type: 'warning', message: describeFailedAttachments(allFailed) })
    return result.attachments
  } finally {
    clearTimeout(slow)
  }
}
