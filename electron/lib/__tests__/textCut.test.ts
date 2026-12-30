import { describe, expect, it } from 'vitest'
import { wholeCharacterEnd, wholeCharacterStart } from '../textCut'
import { excerptAroundMatch } from '../../services/grep'
import { sliceFileContent, READ_FILE_MAX_CHARS } from '../tools/fileSlice'

describe('wholeCharacterEnd', () => {
  it('moves a cut out of the middle of an emoji', () => {
    expect(wholeCharacterEnd('a\u{1F600}b', 2)).toBe(1)
    expect(wholeCharacterEnd('a\u{1F600}b', 3)).toBe(3)
    expect(wholeCharacterEnd('ab', 1)).toBe(1)
    expect(wholeCharacterEnd('ab', 5)).toBe(5)
  })

  it('keeps emoji whole on both sides of a search match', () => {
    expect(wholeCharacterStart('a\u{1F600}b', 2)).toBe(3)
    const line = '\u{1F600}'.repeat(100) + 'x' + '\u{1F600}'.repeat(100)
    for (const context of [20, 21]) {
      expect(excerptAroundMatch(line, 200, context)).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    }
  })

  it('keeps emoji whole where read_file clips a long line', () => {
    const { content } = sliceFileContent('x'.repeat(READ_FILE_MAX_CHARS - 1) + '\u{1F600}'.repeat(5))
    expect(content).toBe('x'.repeat(READ_FILE_MAX_CHARS - 1))
  })
})
