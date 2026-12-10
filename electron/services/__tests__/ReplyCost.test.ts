import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { ConversationService } from '../ConversationService'
import { ChatTransferService } from '../ChatTransferService'
import type { ReplyCost } from '../../../src/types'

const services: ConversationService[] = []
const dirs: string[] = []

afterEach(() => {
  for (const service of services.splice(0)) service.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function open(dbPath = ':memory:'): ConversationService {
  const service = new ConversationService(dbPath)
  services.push(service)
  return service
}

const cost = (total: number, extra: Partial<ReplyCost> = {}): ReplyCost => ({
  total, requests: 1, costedRequests: 1, modelCost: total, promptTokens: 100, completionTokens: 10, ...extra
})

/** A chat with a prompt and a reply that cost `replyCost`. */
function chatWithReply(service: ConversationService, replyCost: ReplyCost) {
  const chat = service.createConversation({ title: 'Costs' })
  const q = service.createMessage({ conversationId: chat.id, role: 'user', content: 'q' })
  const a = service.createMessage({ conversationId: chat.id, role: 'assistant', content: 'a' })
  service.updateMessage(a.id, { cost: replyCost })
  return { chat, q, a }
}

describe('reply cost persistence', () => {
  it('survives closing and reopening the database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rl-cost-'))
    dirs.push(dir)
    const path = join(dir, 'conversations.db')
    const service = open(path)
    const saved = cost(0.0123, { requests: 3, costedRequests: 2, partial: true, cacheReadTokens: 40 })
    const { chat } = chatWithReply(service, saved)
    service.close()
    services.splice(services.indexOf(service), 1)

    const reopened = open(path)
    expect(reopened.listMessages(chat.id)[1].cost).toEqual(saved)
  })

  it('keeps each version\'s own cost when switching between retries', () => {
    const service = open()
    const { chat, q, a } = chatWithReply(service, cost(0.01))
    const retry = service.createMessage({ conversationId: chat.id, role: 'assistant', content: 'a2', parentId: q.id })
    service.updateMessage(retry.id, { cost: cost(0.02) })

    expect(service.listMessages(chat.id)[1].cost?.total).toBe(0.02)
    expect(service.selectBranch(chat.id, a.id, { exact: true })[1].cost?.total).toBe(0.01)
    // Every version counts toward what the chat spent.
    expect(service.getChatCost(chat.id)).toMatchObject({ total: 0.03, replies: 2 })
  })

  it('a later save without a cost leaves the saved one alone', () => {
    const service = open()
    const { chat, a } = chatWithReply(service, cost(0.01))
    service.updateMessage(a.id, { content: 'edited' })
    expect(service.listMessages(chat.id)[1].cost?.total).toBe(0.01)
  })

  it('a fork shows copied replies\' costs but counts only what it spends itself', () => {
    const service = open()
    const { chat, a } = chatWithReply(service, cost(0.1))
    const fork = service.forkConversation(chat.id, a.id)

    const copied = service.listMessages(fork.id)[1]
    expect(copied.cost).toMatchObject({ total: 0.1, copied: true })
    expect(service.getChatCost(fork.id)).toMatchObject({ total: 0, replies: 0, copiedCost: 0.1 })

    const next = service.createMessage({ conversationId: fork.id, role: 'user', content: 'more' })
    const reply = service.createMessage({ conversationId: fork.id, role: 'assistant', content: 'b', parentId: next.id })
    service.updateMessage(reply.id, { cost: cost(0.02) })
    expect(service.getChatCost(fork.id)).toMatchObject({ total: 0.02, replies: 1, copiedCost: 0.1 })

    // The original is untouched.
    expect(service.listMessages(chat.id)[1].cost?.copied).toBeUndefined()
    expect(service.getChatCost(chat.id)).toMatchObject({ total: 0.1, copiedCost: 0 })
  })

  it('counts compaction and titles in the chat total, partial when one reported nothing', () => {
    const service = open()
    const { chat } = chatWithReply(service, cost(0.01))
    service.addOverheadCost(chat.id, 0.002)
    expect(service.getChatCost(chat.id)).toMatchObject({ total: 0.012, replyCost: 0.01, overheadCost: 0.002, partial: false })

    service.addOverheadCost(chat.id, undefined)
    expect(service.getChatCost(chat.id)).toMatchObject({ total: 0.012, partial: true })
  })

  it('has no total for a chat where nothing reported a cost', () => {
    const service = open()
    const chat = service.createConversation({})
    service.createMessage({ conversationId: chat.id, role: 'user', content: 'q' })
    service.createMessage({ conversationId: chat.id, role: 'assistant', content: 'a' })
    service.addOverheadCost(chat.id, undefined)
    expect(service.getChatCost(chat.id)).toBeNull()
  })

  it('carries reply costs through an XML export and import', async () => {
    const service = open()
    const saved = cost(0.05, { tools: { generate_image: { calls: 1, costed: 1, cost: 0.04 } } })
    const { chat } = chatWithReply(service, saved)
    const transfer = new ChatTransferService(service)

    const xml = transfer.exportConversation(chat.id, 'xml')
    const imported = await transfer.importFromXml(xml)

    expect(service.listMessages(imported.conversation.id)[1].cost).toEqual(saved)
  })
})
