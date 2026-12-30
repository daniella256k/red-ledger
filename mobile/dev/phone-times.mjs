// Prints the times the app's database holds for its newest chat.
import { openPage } from './phone-page.mjs'
const page = await openPage()
console.log(JSON.stringify(await page.run(async () => {
  const chat = (await window.redLedger.listConversations())[0]
  const messages = await window.redLedger.listMessages(chat.id)
  const pick = (item) => Object.fromEntries(Object.entries(item).filter(([key, value]) => /At$|Ms$|duration|time/i.test(key) && value != null))
  return { chat: pick(chat), messages: messages.map((message) => ({ role: message.role, length: message.content.length, ...pick(message) })) }
}), null, 1))
page.close()
