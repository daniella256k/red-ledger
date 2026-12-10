export const DEFAULT_CHAT_TITLE = 'New Chat'
export const DEFAULT_CHAT_TITLE_MAX_LENGTH = 80

/** Words a title made from the prompt keeps. */
export const PROMPT_TITLE_MAX_WORDS = 6

/**
 * A title from the prompt's first words, for when the model gave none: its
 * first line with text, without markdown markers, links or code fences, cut
 * to a few words. A prompt that is only code or a link keeps its own first
 * words instead. Null only for a prompt with no text at all.
 */
export function titleFromPrompt(prompt: string, maxWords = PROMPT_TITLE_MAX_WORDS): string | null {
  const firstLine = prompt
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .split(/\r?\n/)
    .map((line) => line
      .replace(/\]\([^)]*\)/g, '] ')
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/^\s*(#{1,6}|>|[-*+]|\d+[.)])\s+/, '')
      .replace(/[*_`~#>[\]()]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim())
    .find((line) => /[\p{L}\p{N}]/u.test(line))
  const wordCount = Math.max(1, maxWords)
  if (firstLine) {
    const title = sanitizeGeneratedChatTitle(firstLine.split(' ').slice(0, wordCount).join(' '))
    if (title) return title
  }
  // Only code or a link: its own first words still tell the chat apart
  // (a link without its https://).
  const raw = prompt
    .replace(/`{3,}\S*/g, ' ')
    .replace(/\bhttps?:\/\//gi, '')
    .replace(/\s+/g, ' ')
    .trim()
  return raw ? sanitizeGeneratedChatTitle(raw.split(' ').slice(0, wordCount).join(' ')) : null
}

/**
 * A title for a first message the model couldn't name: its first words, or,
 * for a message of attachments only, the first file's name ("lease.pdf and 2
 * more"). Null only for a message with neither.
 */
export function fallbackChatTitle(content: string, attachmentNames: string[] = []): string | null {
  const fromText = titleFromPrompt(content)
  if (fromText) return fromText
  const names = attachmentNames.map((name) => name.trim()).filter(Boolean)
  if (names.length === 0) return null
  return sanitizeGeneratedChatTitle(names.length === 1 ? names[0] : `${names[0]} and ${names.length - 1} more`)
}

export function sanitizeGeneratedChatTitle(
  rawTitle: string | null | undefined,
  maxLength = DEFAULT_CHAT_TITLE_MAX_LENGTH
): string | null {
  if (!rawTitle) return null

  const firstLine = rawTitle
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)

  if (!firstLine) return null

  let title = firstLine
    .replace(/^title\s*[:-]\s*/i, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?,;:]+$/g, '')
    .trim()

  if (!title) return null

  if (title.length > maxLength) {
    title = title.slice(0, maxLength).trim()
  }

  return title.length > 0 ? title : null
}
