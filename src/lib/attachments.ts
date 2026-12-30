import type { Attachment, AudioAttachmentMimeType, ImageAttachmentMimeType, MediaAttachment } from '../types'

/** The image types attachments may have, with the file extension each is saved under. */
export const IMAGE_EXTENSION_BY_MIME_TYPE: Readonly<Record<ImageAttachmentMimeType, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
}

export function isImageMimeType(value: unknown): value is ImageAttachmentMimeType {
  return typeof value === 'string' && Object.hasOwn(IMAGE_EXTENSION_BY_MIME_TYPE, value)
}

/** The audio types attachments may have, with the name providers know each format by. */
export const AUDIO_FORMAT_BY_MIME_TYPE: Readonly<Record<AudioAttachmentMimeType, string>> = {
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/aiff': 'aiff'
}

export function isAudioMimeType(value: unknown): value is AudioAttachmentMimeType {
  return typeof value === 'string' && Object.hasOwn(AUDIO_FORMAT_BY_MIME_TYPE, value)
}

/**
 * Most audio one request may carry. Gemini refuses requests over 20 MB, and
 * base64 makes the bytes a third larger.
 */
export const MAX_AUDIO_BYTES = 14 * 1024 * 1024

/** An image or recording, kept as bytes in the attachment store (text stays in its message). */
export function isMediaAttachment(attachment: Attachment): attachment is MediaAttachment {
  return attachment.kind === 'image' || attachment.kind === 'audio'
}

/**
 * The same attachment without its bytes or reference, or null when the type
 * isn't one its kind can have.
 */
export function mediaAttachment(kind: unknown, name: string, mimeType: unknown): MediaAttachment | null {
  if (kind === 'image' && isImageMimeType(mimeType)) return { kind, name, mimeType }
  if (kind === 'audio' && isAudioMimeType(mimeType)) return { kind, name, mimeType }
  return null
}

/** Bytes of audio these attachments carry, not counting removed ones. */
export function audioBytes(attachments: Attachment[] | undefined): number {
  let total = 0
  for (const attachment of attachments ?? []) {
    if (attachment.kind !== 'audio' || attachment.removed) continue
    const base64Length = attachment.dataUrl ? attachment.dataUrl.length - attachment.dataUrl.indexOf(',') - 1 : 0
    total += attachment.size ?? Math.floor(base64Length * 3 / 4)
  }
  return total
}

const MAX_FAILED_NAMES = 3

/** What a message says about files that could not be attached, each given as "name (reason)". */
export function describeFailedAttachments(failed: string[]): string {
  const extra = failed.length - MAX_FAILED_NAMES
  return `Could not attach ${failed.slice(0, MAX_FAILED_NAMES).join(', ')}${extra > 0 ? ` and ${extra} more` : ''}.`
}

/**
 * Saved images are served to the page from the database by the main process,
 * at rl-blob://<sha256>, instead of travelling over IPC as base64 text.
 */
export const ATTACHMENT_URL_SCHEME = 'rl-blob'

/** A stored file's id: the SHA-256 of its bytes, as lowercase hex. */
export const BLOB_ID_PATTERN = /^[0-9a-f]{64}$/

/** Where the page loads an image or recording from, or null when it was removed. */
export function mediaSrc(media: MediaAttachment): string | null {
  if (media.dataUrl) return media.dataUrl
  if (media.blobId && BLOB_ID_PATTERN.test(media.blobId)) return `${ATTACHMENT_URL_SCHEME}://${media.blobId}`
  return null
}
