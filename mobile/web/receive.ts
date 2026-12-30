import { create } from 'zustand'
import { formatError } from '@/lib/errors'
import { notify } from '@/lib/notify'
import { useConversationStore } from '@/store'
import { readPicked } from './attach'
import { device } from './device'
import { landShare, type Landed } from './share'

/** The last share that arrived, for the notice over the message box and the layout. */
export const useShares = create<{ arrived: number; landed: Landed | null }>(() => ({ arrived: 0, landed: null }))

/** Fetches what another app shared, if anything, and puts it in the message box. */
export async function receiveShare(toNewChat: boolean): Promise<void> {
  try {
    const { text, ...files } = await device.takeShared()
    if (!text && files.paths.length === 0 && files.failed.length === 0) return
    const attachments = await readPicked(files)
    if (!text && attachments.length === 0) return
    const landed = await landShare(useConversationStore, { text, attachments }, toNewChat)
    useShares.setState(({ arrived }) => ({ arrived: arrived + 1, landed }))
  } catch (err) {
    notify({ type: 'warning', message: `Could not add what was shared: ${formatError(err)}` })
  }
}
