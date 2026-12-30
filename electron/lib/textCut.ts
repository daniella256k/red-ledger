/**
 * Where to cut `text` so at most `end` characters are kept and an emoji (two
 * UTF-16 units) isn't left half: `end`, or one less.
 */
export function wholeCharacterEnd(text: string, end: number): number {
  const splitsPair = end > 0 && end < text.length
    && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])
  return splitsPair ? end - 1 : end
}

/** The same for text that starts at `start`: `start`, or one more. */
export function wholeCharacterStart(text: string, start: number): number {
  return wholeCharacterEnd(text, start) === start ? start : start + 1
}
