// The two newest hand-made chats: tools used, attachments (kind, name length and size only) and any errors.
import { openPage } from './phone-page.mjs'
const page = await openPage()
console.log(JSON.stringify(await page.run(async () => {
  const chats = (await window.redLedger.listConversations()).filter((item) => item.title !== 'Phone test').slice(0, 2)
  const list = (value) => typeof value === 'string' ? JSON.parse(value || '[]') : value ?? []
  const out = []
  for (const chat of chats) for (const message of await window.redLedger.listMessages(chat.id)) out.push({
    role: message.role, start: message.content.slice(0, 40), end: message.content.slice(-90),
    tools: list(message.toolCalls).map((call) => [call.name, call.status, call.error ?? '']),
    attachments: list(message.attachments).map((item) => [item.kind, item.mimeType ?? '', item.name?.split('.').pop(), JSON.stringify(item).length])
  })
  return { notes: window.__notes, out, toast: document.querySelector('.toast')?.innerText ?? null }
}), (key, value) => key === 'seconds' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, { count: v.length, longestGap: Math.max(0, ...v.slice(1).map((at, i) => at - v[i])) }])) : value, 1))
page.close()
