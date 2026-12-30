// One slow reply on the phone. Says when it started, finished, and whether the screen was showing the app.
import { openPage } from './phone-page.mjs'
const page = await openPage()
console.log(await page.run(async (seconds) => {
  const { workspacePath } = (await window.redLedger.listConversations())[0]
  const chat = await window.redLedger.createConversation({ title: 'Phone test', model: 'pretend-model', provider: 'custom', workspacePath })
  const started = Date.now()
  let updates = 0
  const finished = new Promise((done, fail) => {
    setTimeout(() => fail(new Error('Did not finish in time')), (seconds + 20) * 1000)
    const stop = window.redLedger.onTurnEvent((event) => {
      if (event.conversationId !== chat.id) return
      if (event.type === 'update') updates++
      if (event.type === 'finished') { stop(); done() }
    })
  })
  await window.redLedger.startTurn({ kind: 'send', conversationId: chat.id, content: `slow ${seconds}` })
  await finished
  const last = (await window.redLedger.listMessages(chat.id)).at(-1)
  return { seconds: (Date.now() - started) / 1000, updates, visible: document.visibilityState, notifications: globalThis.Notification?.permission, reply: last.content.slice(-120) }
}, Number(process.argv[2] ?? 8)))
page.close()
