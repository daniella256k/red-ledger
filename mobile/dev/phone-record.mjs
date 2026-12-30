// node dev/phone-record.mjs start   reloads the app's page and notes, inside the page, when it is hidden and when reply updates arrive
// node dev/phone-record.mjs read    prints those notes and the end of the newest chat's reply
import { openPage } from './phone-page.mjs'
let page = await openPage()
if (process.argv[2] === 'start') {
  await page.run(() => { setTimeout(() => location.reload(), 50) })
  page.close()
  await new Promise((done) => setTimeout(done, 4000))
  page = await openPage()
  console.log(await page.run(async () => {
    const notes = window.__notes = { seconds: {}, marks: [] }
    const mark = (text) => notes.marks.push(`${new Date().toLocaleTimeString()} ${text}`)
    document.addEventListener('visibilitychange', () => mark(document.visibilityState))
    // While a reply runs the page isn't told it is hidden (PageView.java), so note this too.
    window.addEventListener('blur', () => mark('left'))
    window.addEventListener('focus', () => mark('came back'))
    window.redLedger.onTurnEvent((event) => {
      const tools = event.type === 'update' ? JSON.stringify(event).match(/"status":"\w+"/g)?.join(' ') : undefined
      if (tools && tools !== notes.tools) mark(`tools ${notes.tools = tools}`)
    })
    window.redLedger.onTurnEvent((event) => {
      if (event.type === 'finished') mark('reply finished')
      if (event.type !== 'update') return
      const key = document.visibilityState
      notes.seconds[key] ??= []
      const second = Math.floor(Date.now() / 1000)
      if (notes.seconds[key].at(-1) !== second) notes.seconds[key].push(second)
    })
    const settings = await window.redLedger.loadSettings()
    return { provider: settings.activeProvider, model: settings.defaultModel, address: settings.providers.custom.baseUrl,
      shown: [...document.querySelectorAll('select')].map((item) => item.value), chats: (await window.redLedger.listConversations()).length }
  }))
} else {
  console.log(JSON.stringify(await page.run(async () => {
    const chat = (await window.redLedger.listConversations())[0]
    const last = (await window.redLedger.listMessages(chat.id)).at(-1)
    const seconds = Object.fromEntries(Object.entries(window.__notes?.seconds ?? {}).map(([key, list]) => [key, {
      count: list.length, longestGap: Math.max(0, ...list.slice(1).map((at, index) => at - list[index])) }]))
    return { marks: window.__notes?.marks ?? 'the page was reloaded', secondsWithUpdates: seconds, role: last.role, end: last.content.slice(-60) }
  }), null, 2))
}
page.close()
