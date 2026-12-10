import { describe, expect, it } from 'vitest'
import { fallbackChatTitle, titleFromPrompt } from '../chatTitle'

describe('titleFromPrompt', () => {
  it("keeps the prompt's first six words", () => {
    expect(titleFromPrompt('Plan a three day trip to Lisbon in March, please')).toBe('Plan a three day trip to')
  })

  it('keeps a short prompt whole, without its trailing punctuation', () => {
    expect(titleFromPrompt('  What is a REIT?  ')).toBe('What is a REIT')
  })

  it('uses the first line with text and drops markdown markers, links and code', () => {
    expect(titleFromPrompt('\n\n## **Summarize** this: https://example.org/a?b=c\nsecond line')).toBe('Summarize this')
    expect(titleFromPrompt('```ts\nconst x = 1\n```\nWhy does this fail')).toBe('Why does this fail')
    expect(titleFromPrompt('- [Compare](x) these two leases')).toBe('Compare these two leases')
  })

  it('keeps the first words of a prompt that is only code or a link', () => {
    expect(titleFromPrompt('```ts\nconst total = items.reduce((a, b) => a + b)\n```')).toBe('const total = items.reduce((a, b) =>')
    expect(titleFromPrompt('https://example.org/only-a-link')).toBe('example.org/only-a-link')
    expect(titleFromPrompt('HTTP://Example.org/docs?page=2')).toBe('Example.org/docs?page=2')
    expect(titleFromPrompt('https://a.org/x https://b.org/y')).toBe('a.org/x b.org/y')
  })

  it('gives null only for a prompt with no text', () => {
    expect(titleFromPrompt('   \n ')).toBeNull()
  })
})

describe('fallbackChatTitle', () => {
  it('prefers the text, then the first attachment name', () => {
    expect(fallbackChatTitle('Review this contract', ['lease.pdf'])).toBe('Review this contract')
    expect(fallbackChatTitle('', ['lease.pdf'])).toBe('lease.pdf')
    expect(fallbackChatTitle('  ', ['lease.pdf', 'a.png', 'b.png'])).toBe('lease.pdf and 2 more')
    expect(fallbackChatTitle('', [])).toBeNull()
  })
})
