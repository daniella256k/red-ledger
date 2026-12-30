import { describe, expect, it } from 'vitest'
import { groupModels, quickModels, recentModels, searchModels, shortModelNames } from '../modelList'

const MANY = [
  'anthropic/claude-a', 'anthropic/claude-b', 'google/gemini-a', 'google/gemini-b', 'meta-llama/llama-a',
  'mistralai/mistral-a', 'openai/gpt-a', 'openai/gpt-b', 'plain-model', 'x-ai/grok-a'
]

describe('the short model menu', () => {
  it('has favorites, then the latest others, without repeats', () => {
    expect(quickModels({
      models: MANY,
      favorites: ['openai/gpt-a', 'google/gemini-a', 'gone/model'],
      recent: ['google/gemini-a', 'x-ai/grok-a', 'plain-model', 'openai/gpt-b', 'anthropic/claude-a'],
      chosen: 'google/gemini-a'
    })).toEqual({
      models: ['google/gemini-a', 'openai/gpt-a', 'x-ai/grok-a', 'plain-model', 'openai/gpt-b'],
      hasMore: true
    })
  })

  it('always has the chosen model, also one the provider does not list', () => {
    const list = { models: MANY, favorites: ['openai/gpt-a'], recent: [] }
    expect(quickModels({ ...list, chosen: 'x-ai/grok-a' }).models).toEqual(['x-ai/grok-a', 'openai/gpt-a'])
    expect(quickModels({ ...list, chosen: 'typed/by-hand' }).models).toEqual(['typed/by-hand', 'openai/gpt-a'])
    expect(quickModels({ ...list, chosen: '' }).models).toEqual(['openai/gpt-a'])
  })

  it('shows every model when there are only a few', () => {
    expect(quickModels({ models: ['a', 'b'], favorites: ['b'], recent: [], chosen: 'a' })).toEqual({ models: ['a', 'b'], hasMore: false })
  })

  it('takes recent models from this provider\'s chats, newest first', () => {
    const chat = (model: string, updatedAt: number, provider: 'openrouter' | 'openai' = 'openrouter') => ({ model, updatedAt, provider })
    expect(recentModels([
      chat('openai/gpt-a', 1), chat('google/gemini-a', 3), chat('openai/gpt-a', 5), chat('google/gemini-b', 9, 'openai'), chat('gone/model', 8)
    ], 'openrouter', MANY)).toEqual(['openai/gpt-a', 'google/gemini-a'])
  })

  it('shortens names unless two would look the same', () => {
    expect([...shortModelNames(['google/gemini-a', 'one/same', 'two/same', 'plain']).values()]).toEqual(['gemini-a', 'one/same', 'two/same', 'plain'])
  })
})

describe('all models', () => {
  it('are grouped by maker, favorites first and names without a maker last', () => {
    expect(groupModels(MANY, ['x-ai/grok-a']).map((group) => `${group.label} ${group.models.length}`)).toEqual([
      'Favorites 1', 'Anthropic 2', 'Google 2', 'Meta 1', 'Mistral 1', 'OpenAI 2', 'xAI 1', 'Other 1'
    ])
  })

  it('keep OpenRouter\'s ~ shortcuts with their maker', () => {
    expect(groupModels(['~google/gemini-latest', 'anthropic/claude-a', 'google/gemini-a'], []).map((group) => [group.label, group.models])).toEqual([
      ['Anthropic', ['anthropic/claude-a']],
      ['Google', ['~google/gemini-latest', 'google/gemini-a']]
    ])
  })

  it('are one list when no name has a maker', () => {
    expect(groupModels(['a', 'b'], [])).toEqual([{ key: 'maker:', label: 'All models', models: ['a', 'b'] }])
  })

  it('can be searched by words in any order', () => {
    expect(searchModels(MANY, ' GEMINI  google ')).toEqual(['google/gemini-a', 'google/gemini-b'])
    expect(searchModels(MANY, 'nothing')).toEqual([])
  })
})
