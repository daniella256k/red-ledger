/**
 * Finding the text an edit_file call means, and saying what is wrong when it
 * isn't there. Pure, so all of it can be tested without files.
 *
 * Exact text always wins. Only when there is none are differences ignored
 * that models can't see or often get wrong: curly quotes, long dashes, odd
 * spaces, spaces at line ends, a line break too many, and the line numbers
 * read_file puts before each line. Indentation is never guessed: in Python
 * or YAML that changes what the file means.
 */

/** Replace content[start, end) with text. */
export interface Replacement {
  start: number
  end: number
  text: string
}

export type EditPlan =
  | { ok: true; replacements: Replacement[]; places: number; loose: boolean }
  /** `lines`: where each match starts, 1-based. `loose`: none of them is exact. */
  | { ok: false; reason: 'several'; lines: number[]; loose: boolean }
  | { ok: false; reason: 'numbered'; line: number }
  | { ok: false; reason: 'missing' }

/** Beyond this many characters a file is only searched for the exact text. */
const MAX_LOOSE_CHARS = 2_000_000

// ─── Line breaks ─────────────────────────────────────────────────────────────

const withLf = (text: string) => text.replace(/\r\n/g, '\n')

/** A text with plain line breaks, and where its offsets are in the original. */
class LfView {
  readonly text: string
  /** Offsets in `text` of the line breaks that had a CR. */
  private readonly breaks: number[] = []

  constructor(content: string) {
    this.text = withLf(content)
    for (let at = content.indexOf('\r\n'); at !== -1; at = content.indexOf('\r\n', at + 2)) {
      this.breaks.push(at - this.breaks.length)
    }
  }

  original(offset: number): number {
    let low = 0
    let high = this.breaks.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.breaks[middle] < offset) low = middle + 1
      else high = middle
    }
    return offset + low
  }
}

/** Whether most of a text's line breaks are Windows ones. */
function usesCrlf(content: string): boolean {
  const crlf = content.split('\r\n').length - 1
  return crlf > (content.split('\n').length - 1) - crlf
}

/** The line (1-based) each offset is on; the offsets go up. */
function linesAt(text: string, offsets: number[]): number[] {
  let line = 1
  let at = text.indexOf('\n')
  return offsets.map((offset) => {
    for (; at !== -1 && at < offset; at = text.indexOf('\n', at + 1)) line += 1
    return line
  })
}

const lineAt = (text: string, offset: number) => linesAt(text, [offset])[0]

/** Where `text` occurs, overlaps included: two overlapping places are still two. */
function findAll(content: string, text: string): number[] {
  const found: number[] = []
  for (let at = content.indexOf(text); at !== -1; at = content.indexOf(text, at + 1)) found.push(at)
  return found
}

// ─── Differences that don't count ────────────────────────────────────────────

const LOOKALIKES: Array<[RegExp, string]> = [
  [/[\u2018\u2019\u201a\u201b\u2032]/, '\''],
  [/[\u201c\u201d\u201e\u201f\u2033]/, '"'],
  [/[\u2010-\u2015\u2212]/, '-'],
  [/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/, ' ']
]
const INVISIBLE = /[\u200b\u2060\ufeff]/

function plainCharacter(char: string): string {
  if (char <= '\u007f') return char
  if (INVISIBLE.test(char)) return ''
  return LOOKALIKES.find(([pattern]) => pattern.test(char))?.[1] ?? char
}

const plainText = (text: string) => Array.from(text, plainCharacter).join('')

interface Plain {
  text: string
  /** For each character of `text`, its offset in the source. */
  at: number[]
}

/** A text (with plain line breaks) without the differences that don't count. */
function toPlain(source: string, dropSpacesAtEnd: boolean): Plain {
  const chars: string[] = []
  const at: number[] = []
  /** How much of `chars` stays if the line ends here. */
  let lineLength = 0
  for (let index = 0; index < source.length; index++) {
    const char = plainCharacter(source[index])
    if (char === '') continue
    if (char === '\n') chars.length = at.length = lineLength
    chars.push(char)
    at.push(index)
    if (char !== ' ' && char !== '\t') lineLength = chars.length
  }
  if (dropSpacesAtEnd) chars.length = at.length = lineLength
  return { text: chars.join(''), at }
}

/** "12 | " before a line, as read_file and this tool's own results show it. */
const LINE_NUMBER = /^[ \t]*(\d+) \|(?: |$)/

/** Whether every line starts with a number, counting up by one. */
function numberedFrom(text: string): number | null {
  const lines = text.replace(/\n$/, '').split('\n')
  const first = Number(LINE_NUMBER.exec(lines[0])?.[1] ?? NaN)
  return lines.every((line, index) => Number(LINE_NUMBER.exec(line)?.[1] ?? NaN) === first + index) ? first : null
}

const withoutNumbers = (text: string) => text.split('\n').map((line) => line.replace(LINE_NUMBER, '')).join('\n')

interface Wanted {
  oldText: string
  newText: string
  /** The match must start or end a line, since a line break was left off there. */
  startsLine: boolean
  endsLine: boolean
}

/** The text as given, then with line breaks (and spaces) too many taken off its ends, one by one. */
function* withFewerEdges(oldText: string, newText: string): Generator<Wanted> {
  const ends: Array<Omit<Wanted, 'startsLine'>> = [{ oldText, newText, endsLine: false }]
  for (let last = ends[0]; ends.length < 5 && /\s$/.test(last.oldText); last = ends[ends.length - 1]) {
    const cut = /(?:\n|[^\S\n]+)$/.exec(last.oldText)![0]
    ends.push({
      oldText: last.oldText.slice(0, -cut.length),
      newText: last.newText.endsWith(cut) ? last.newText.slice(0, -cut.length) : last.newText,
      endsLine: true
    })
  }
  for (const end of ends) {
    let wanted: Wanted = { ...end, startsLine: false }
    yield wanted
    for (let count = 0; count < 2 && wanted.oldText.startsWith('\n'); count++) {
      wanted = {
        ...wanted,
        oldText: wanted.oldText.slice(1),
        newText: wanted.newText.replace(/^\n/, ''),
        startsLine: true
      }
      yield wanted
    }
  }
}

// ─── What an edit changes ────────────────────────────────────────────────────

/** Ranges that differ: a[aStart, aEnd) became b[bStart, bEnd). */
type Change = [aStart: number, aEnd: number, bStart: number, bEnd: number]

const MAX_DIFF_CELLS = 4_000_000

function diff(a: string[], b: string[]): Change[] {
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
  const rows = a.length - head - tail
  const columns = b.length - head - tail
  if (rows === 0 && columns === 0) return []
  if (rows === 0 || columns === 0 || rows * columns > MAX_DIFF_CELLS) return [[head, head + rows, head, head + columns]]

  // Longest common subsequence, from the end so it can be walked from the start.
  const width = columns + 1
  const common = new Uint32Array((rows + 1) * width)
  for (let row = rows - 1; row >= 0; row--) {
    for (let column = columns - 1; column >= 0; column--) {
      common[row * width + column] = a[head + row] === b[head + column]
        ? common[(row + 1) * width + column + 1] + 1
        : Math.max(common[(row + 1) * width + column], common[row * width + column + 1])
    }
  }
  const changes: Change[] = []
  let row = 0
  let column = 0
  while (row < rows || column < columns) {
    const [rowStart, columnStart] = [row, column]
    while ((row < rows || column < columns) && !(row < rows && column < columns && a[head + row] === b[head + column])) {
      if (column >= columns || (row < rows && common[(row + 1) * width + column] >= common[row * width + column + 1])) row += 1
      else column += 1
    }
    if (row > rowStart || column > columnStart) changes.push([head + rowStart, head + row, head + columnStart, head + column])
    while (row < rows && column < columns && a[head + row] === b[head + column]) {
      row += 1
      column += 1
    }
  }
  return changes
}

/** What to replace in oldText to get newText, down to words. */
function changedParts(oldText: string, newText: string): Replacement[] {
  const parts: Replacement[] = []
  const compare = (a: string[], b: string[], base: number, then: (from: number, oldPart: string, newPart: string) => void) => {
    const offsets = [base]
    for (const item of a) offsets.push(offsets[offsets.length - 1] + item.length)
    for (const [aStart, aEnd, bStart, bEnd] of diff(a, b)) {
      then(offsets[aStart], a.slice(aStart, aEnd).join(''), b.slice(bStart, bEnd).join(''))
    }
  }
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const words = (text: string) => text.match(/[\p{L}\p{N}_]+|[^\S\n]+|[^]/gu) ?? []
  compare(lines(oldText), lines(newText), 0, (from, oldLines, newLines) => {
    compare(words(oldLines), words(newLines), from, (start, oldWords, text) => {
      parts.push({ start, end: start + oldWords.length, text })
    })
  })
  return parts
}

// ─── The plan ────────────────────────────────────────────────────────────────

export function planEdit(content: string, oldString: string, newString: string, replaceAll = false): EditPlan {
  // New lines get the line breaks the file already uses.
  const inFileStyle = usesCrlf(content) ? (text: string) => withLf(text).replace(/\n/g, '\r\n') : (text: string) => text
  const view = new LfView(content)

  let places: Array<{ start: number; end: number }> = []
  if (oldString.includes('\r') || !content.includes('\r\n')) {
    places = findAll(content, oldString).map((start) => ({ start, end: start + oldString.length }))
  }
  if (places.length === 0) {
    const wanted = withLf(oldString)
    places = findAll(view.text, wanted).map((start) => ({
      start: view.original(start),
      end: view.original(start + wanted.length)
    }))
  }

  if (places.length > 0) {
    if (places.length > 1 && !replaceAll) {
      return { ok: false, reason: 'several', lines: linesAt(content, places.map(({ start }) => start)), loose: false }
    }
    const numbered = copiedNumbers(content, oldString, newString, places[0].start)
    if (numbered !== null) return { ok: false, reason: 'numbered', line: numbered }
    const text = inFileStyle(newString)
    const replacements: Replacement[] = []
    for (const place of places) {
      const last = replacements[replacements.length - 1]
      if (!last || place.start >= last.end) replacements.push({ ...place, text })
    }
    return { ok: true, replacements, places: replacements.length, loose: false }
  }

  return planLoosely(content, view, withLf(oldString), withLf(newString), inFileStyle)
}

/** Line numbers copied into new_string alone would end up in the file; null when there are none. */
function copiedNumbers(content: string, oldString: string, newString: string, start: number): number | null {
  const first = numberedFrom(withLf(newString))
  if (first === null || LINE_NUMBER.test(oldString) || first !== lineAt(content, start)) return null
  // A file with such lines of its own may well get another.
  return /^[ \t]*\d+ \| /m.test(content) ? null : first
}

function planLoosely(
  content: string,
  view: LfView,
  oldText: string,
  newText: string,
  inFileStyle: (text: string) => string
): EditPlan {
  if (content.length > MAX_LOOSE_CHARS) return { ok: false, reason: 'missing' }
  const file = toPlain(view.text, true)
  const attempts = [{ oldText, newText }]
  if (numberedFrom(oldText) !== null) attempts.push({ oldText: withoutNumbers(oldText), newText: withoutNumbers(newText) })

  for (const attempt of attempts) {
    for (const wanted of withFewerEdges(attempt.oldText, attempt.newText)) {
      const plain = toPlain(wanted.oldText, false)
      if (!/\S/.test(plain.text)) continue
      const endsLine = (offset: number) => offset === file.text.length || file.text[offset] === '\n'
      const found = findAll(file.text, plain.text).filter((start) => (
        (!wanted.startsLine || start === 0 || file.text[start - 1] === '\n')
          && (!wanted.endsLine || wanted.oldText.endsWith('\n') || endsLine(start + plain.text.length))
      ))
      if (found.length === 0) continue
      // Spaces at line ends are gone from file.text, so with one at its end the text may fit there too.
      const shorter = plain.text.replace(/[^\S\n]+$/, '')
      if (shorter !== plain.text) {
        found.push(...findAll(file.text, shorter).filter((start) => endsLine(start + shorter.length)))
        found.sort((a, b) => a - b)
      }
      if (found.length > 1) {
        return { ok: false, reason: 'several', lines: linesAt(view.text, found.map((start) => file.at[start])), loose: true }
      }

      const [start] = found
      if (attempt.oldText === oldText) {
        const numbered = copiedNumbers(view.text, wanted.oldText, wanted.newText, file.at[start])
        if (numbered !== null) return { ok: false, reason: 'numbered', line: numbered }
      }
      /** The offset in the file of an offset in old_string. */
      const inFile = (offset: number) => {
        let before = 0
        while (before < plain.at.length && plain.at[before] < offset) before += 1
        return before === 0 ? file.at[start] : file.at[start + before - 1] + 1
      }
      // Only what the edit changes is replaced, so the rest keeps its own quotes and spaces.
      const replacements = changedParts(wanted.oldText, wanted.newText).map((part) => ({
        start: view.original(inFile(part.start)),
        end: view.original(inFile(part.end)),
        text: inFileStyle(part.text)
      }))
      return { ok: true, replacements, places: 1, loose: true }
    }
  }
  return { ok: false, reason: 'missing' }
}

/** The text after the replacements, which are in order and don't overlap. */
export function applyReplacements(content: string, replacements: Replacement[]): string {
  let result = ''
  let from = 0
  for (const { start, end, text } of replacements) {
    result += content.slice(from, start) + text
    from = end
  }
  return result + content.slice(from)
}

// ─── Showing lines ───────────────────────────────────────────────────────────

const MAX_LINE_CHARS = 300

function clip(line: string, around = 0): string {
  if (line.length <= MAX_LINE_CHARS) return line
  const start = Math.max(0, Math.min(around - MAX_LINE_CHARS / 2, line.length - MAX_LINE_CHARS))
  const end = start + MAX_LINE_CHARS
  return `${start > 0 ? '...' : ''}${line.slice(start, end)}${end < line.length ? '...' : ''}`
}

const CONTEXT_LINES = 2
const MAX_SHOWN_LINES = 40

/**
 * The lines an edit touched, with two around them, numbered as read_file
 * does: what the model would otherwise read the file again for.
 */
export function editedLines(updated: string, replacements: Replacement[]): { lines: string[]; notShown: number } {
  const all = updated.split(/\r?\n/)
  if (all.length > 1 && all[all.length - 1] === '') all.pop()
  const starts: number[] = [0]
  for (let at = updated.indexOf('\n'); at !== -1; at = updated.indexOf('\n', at + 1)) starts.push(at + 1)

  /** Line index to the column to show when the line is long. */
  const shown = new Map<number, number>()
  let moved = 0
  let line = 0
  for (const { start, end, text } of replacements) {
    const from = start + moved
    const to = from + text.length
    moved += text.length - (end - start)
    while (line + 1 < starts.length && starts[line + 1] <= from) line += 1
    const first = line
    while (line + 1 < starts.length && starts[line + 1] < to) line += 1
    for (let index = Math.max(0, first - CONTEXT_LINES); index <= Math.min(all.length - 1, line + CONTEXT_LINES); index++) {
      if (index === first || !shown.has(index)) shown.set(index, index === first ? from - starts[first] : 0)
    }
  }
  const indexes = [...shown.keys()].sort((a, b) => a - b)
  return {
    lines: indexes.slice(0, MAX_SHOWN_LINES).map((index) => `${index + 1} | ${clip(all[index], shown.get(index))}`),
    notShown: Math.max(0, indexes.length - MAX_SHOWN_LINES)
  }
}

const MAX_ASKED_PLACES = 3
/** Lines before and after, for one place or for each of several: a system dialog must fit the screen. */
const MAX_ASKED_LINES = { one: 6, several: 2 }
const MAX_ASKED_CHARS = 120

/** A line for a system dialog: short, and without characters that could disguise it. */
function askedLine(line: string, column: number): string {
  const start = line.length <= MAX_ASKED_CHARS ? 0 : Math.max(0, Math.min(column - 30, line.length - MAX_ASKED_CHARS))
  const end = Math.min(line.length, start + MAX_ASKED_CHARS)
  return `${start > 0 ? '...' : ''}${line.slice(start, end)}${end < line.length ? '...' : ''}`
    .replace(/\t/g, '  ')
    .replace(/[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '?')
}

/**
 * The first few changes as whole lines, "-" before and "+" after, for asking
 * the user. Whatever is left out is counted, so nothing is hidden unsaid.
 */
export function describeChanges(content: string, replacements: Replacement[]): string {
  const lineStart = (offset: number) => (offset === 0 ? 0 : content.lastIndexOf('\n', offset - 1) + 1)
  const lineEnd = (offset: number) => {
    const at = content.indexOf('\n', offset)
    return at === -1 ? content.length : at
  }

  // Changes on the same line are shown as one.
  const groups: Array<{ from: number; to: number; parts: Replacement[] }> = []
  let next = 0
  for (; next < replacements.length; next++) {
    const part = replacements[next]
    const last = groups[groups.length - 1]
    const from = lineStart(part.start)
    // Whole lines stay whole; anything else runs on into the line after it.
    const wholeLines = part.start === from && part.end > part.start && content[part.end - 1] === '\n'
      && (part.text === '' || part.text.endsWith('\n'))
    const to = wholeLines ? part.end : lineEnd(part.end)
    if (last && part.start < last.to) {
      last.parts.push(part)
      last.to = Math.max(last.to, to)
    } else if (groups.length < MAX_ASKED_PLACES) {
      groups.push({ from, to, parts: [part] })
    } else {
      break
    }
  }

  const maxLines = groups.length === 1 ? MAX_ASKED_LINES.one : MAX_ASKED_LINES.several
  const list = (sign: string, text: string, column: number) => {
    if (text === '') return []
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
    const shown = lines.slice(0, maxLines).map((line, index) => `${sign} ${askedLine(line, index === 0 ? column : 0)}`)
    const more = lines.length - shown.length
    return more > 0 ? [...shown, `${sign} ... ${more} more line${more === 1 ? '' : 's'}`] : shown
  }
  const starts = linesAt(content, groups.map(({ from }) => from))
  const described = groups.map(({ from, to, parts }, index) => {
    const after = applyReplacements(
      content.slice(from, to),
      parts.map((part) => ({ start: part.start - from, end: part.end - from, text: part.text }))
    )
    const column = parts[0].start - from
    return [`Line ${starts[index]}:`, ...list('-', content.slice(from, to), column), ...list('+', after, column)].join('\n')
  })
  const left = replacements.length - next
  if (left > 0) described.push(`And ${left} more change${left === 1 ? '' : 's'} in this file.`)
  return described.join('\n\n')
}

// ─── Why it wasn't found ─────────────────────────────────────────────────────

export interface Miss {
  /** new_string is in the file already, starting at this line. */
  doneAt?: number
  /** old_string has \n or \" written out where the file has the real characters. */
  escaped?: boolean
  /** The part of the file most like old_string. */
  closest?: {
    firstLine: number
    lastLine: number
    lines: string[]
    difference?: { line: number; spacingOnly: boolean; file: string; old_string: string }
  }
}

const MAX_CLOSEST_LINES = 12
/** Comparing every line's letters takes too long in files with more lines than this. */
const MAX_COMPARED_LINES = 10_000
const MIN_LIKENESS = 0.6
/** Shorter text than this can be in a file by chance. */
const MIN_DONE_CHARS = 8

const lineKey = (line: string) => plainText(line).replace(/\s+/g, ' ').trim()

export function explainMiss(content: string, oldString: string, newString: string): Miss {
  if (content.length > MAX_LOOSE_CHARS) return {}
  const text = withLf(content)
  const miss: Miss = {}

  const wantedNew = withLf(newString).trim()
  if (wantedNew.length >= MIN_DONE_CHARS) {
    const plain = toPlain(text, true)
    const at = plain.text.indexOf(toPlain(wantedNew, true).text)
    if (at !== -1) miss.doneAt = lineAt(text, plain.at[at])
  }

  let oldText = withLf(oldString)
  if (/\\[nt"']/.test(oldText)) {
    const real = oldText.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\(["'])/g, '$1')
    if (planEdit(text, real, '').ok) miss.escaped = true
  }
  if (numberedFrom(oldText) !== null) oldText = withoutNumbers(oldText)
  const closest = findClosest(text.split('\n'), oldText.replace(/^(?:[^\S\n]*\n)+/, '').trimEnd().split('\n'))
  if (closest) miss.closest = closest
  return miss
}

function findClosest(fileLines: string[], oldLines: string[]): Miss['closest'] {
  const oldKeys = oldLines.map(lineKey)
  const telling = oldKeys.map((key, index) => ({ key, index })).filter(({ key }) => /[\p{L}\p{N}]/u.test(key))
  if (telling.length === 0) return undefined
  const fileKeys = fileLines.map(lineKey)

  // Every line that is in the file votes for where old_string would start.
  const wanted = new Map<string, number[]>()
  for (const { key, index } of telling) wanted.set(key, [...(wanted.get(key) ?? []), index])
  const votes = new Map<number, number>()
  fileKeys.forEach((key, line) => {
    for (const index of wanted.get(key) ?? []) votes.set(line - index, (votes.get(line - index) ?? 0) + 1)
  })
  let start: number | null = null
  let most = 0
  for (const [candidate, count] of votes) {
    if (count > most) [start, most] = [candidate, count]
  }

  if (start === null || most * 2 < telling.length) {
    // Too few: the line most like the longest one.
    const longest = telling.reduce((best, item) => (item.key.length > best.key.length ? item : best))
    const line = mostAlike(fileKeys, longest.key)
    if (line === null) return undefined
    start = line - longest.index
  }

  const from = Math.max(0, start)
  const to = Math.min(fileLines.length, start + oldLines.length)
  if (from >= to) return undefined

  let difference: NonNullable<Miss['closest']>['difference']
  let focus = from
  for (let index = 0; index < oldLines.length && !difference; index++) {
    const fileLine = fileLines[start + index]
    if (fileLine === undefined) break
    const [mine, theirs] = [plainText(oldLines[index]).trimEnd(), plainText(fileLine).trimEnd()]
    // old_string may start and end inside a line.
    const same = index === 0
      ? (oldLines.length === 1 ? theirs.includes(mine) : theirs.endsWith(mine))
      : index === oldLines.length - 1 ? theirs.startsWith(mine) : theirs === mine
    if (same) continue
    let column = 0
    while (column < mine.length && mine[column] === theirs[column]) column += 1
    focus = start + index
    difference = {
      line: focus + 1,
      spacingOnly: oldKeys[index] === fileKeys[focus],
      file: clip(fileLine, column),
      old_string: clip(oldLines[index], column)
    }
  }

  const firstShown = Math.max(0, to - from <= MAX_CLOSEST_LINES ? from : Math.min(Math.max(from, focus - 3), to - MAX_CLOSEST_LINES))
  const lastShown = Math.min(to, firstShown + MAX_CLOSEST_LINES)
  return {
    firstLine: from + 1,
    lastLine: to,
    lines: fileLines.slice(firstShown, lastShown).map((line, index) => `${firstShown + index + 1} | ${clip(line)}`),
    ...(difference ? { difference } : {})
  }
}

const letterPairs = (text: string) => {
  const pairs = new Map<string, number>()
  const lower = text.slice(0, MAX_LINE_CHARS).toLowerCase()
  for (let index = 0; index + 1 < lower.length; index++) {
    const pair = lower.slice(index, index + 2)
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1)
  }
  return pairs
}

/** The index of the line sharing the most letter pairs with `wanted`; null when none is much like it. */
function mostAlike(lines: string[], wanted: string): number | null {
  if (lines.length > MAX_COMPARED_LINES) return null
  const pairs = letterPairs(wanted)
  const size = Math.min(wanted.length, MAX_LINE_CHARS) - 1
  let best: number | null = null
  let bestLikeness = MIN_LIKENESS
  lines.forEach((line, index) => {
    const lineSize = Math.min(line.length, MAX_LINE_CHARS) - 1
    if (lineSize < 1 || (2 * Math.min(size, lineSize)) / (size + lineSize) < bestLikeness) return
    let shared = 0
    for (const [pair, count] of letterPairs(line)) shared += Math.min(count, pairs.get(pair) ?? 0)
    const likeness = (2 * shared) / (size + lineSize)
    if (likeness > bestLikeness || (best === null && likeness === bestLikeness)) [best, bestLikeness] = [index, likeness]
  })
  return best
}
