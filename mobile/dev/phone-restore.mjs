// Puts back the settings dev/phone-tools-check.mjs changed, and only those, then reloads the app's page.
import { openPage } from './phone-page.mjs'
let page = await openPage()
console.log(await page.run(async () => {
  const kept = localStorage.getItem('phone-test-settings')
  if (!kept) return 'Nothing to put back'
  const old = JSON.parse(kept)
  const now = await window.redLedger.loadSettings()
  await window.redLedger.saveSettings({ ...now, activeProvider: old.activeProvider, defaultModel: old.defaultModel, autoCompact: old.autoCompact,
    providers: { ...now.providers, custom: old.providers.custom } })
  localStorage.removeItem('phone-test-settings')
  setTimeout(() => location.reload(), 50)
  return 'Settings put back'
}))
page.close()
await new Promise((done) => setTimeout(done, 4000))
page = await openPage()
console.log(await page.run(async () => {
  const s = await window.redLedger.loadSettings()
  return { provider: s.activeProvider, model: s.defaultModel, custom: s.providers.custom.baseUrl, autoCompact: s.autoCompact,
    leftovers: Object.keys(localStorage).filter((key) => key.startsWith('phone-test')), chats: (await window.redLedger.listConversations()).length }
}))
page.close()
