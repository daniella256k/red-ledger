import { openPage } from './phone-page.mjs'
const page = await openPage()
console.log(await page.run(async () => {
  const s = await window.redLedger.loadSettings()
  const chat = (await window.redLedger.listConversations()).find((item) => item.title !== 'Phone test')
  return { workspace: s.lastWorkspacePath, handMadeChat: chat && [chat.title.slice(0, 30), chat.workspacePath], strict: s.strictMode,
    provider: s.activeProvider, video: s.videoGeneration.enabled, openrouter: s.providers.openrouter.baseUrl, keySet: Boolean(s.providers.openrouter.apiKey) }
}))
page.close()
