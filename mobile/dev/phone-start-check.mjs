import { openPage } from './phone-page.mjs'
const page = await openPage()
console.log(await page.run(async () => ({
  webview: /Chrome\/([\d.]+)/.exec(navigator.userAgent)?.[1],
  screen: [innerWidth, innerHeight, devicePixelRatio],
  overflow: document.documentElement.scrollWidth > innerWidth,
  hoverNone: matchMedia('(hover: none)').matches,
  text: document.body.innerText.slice(0, 200),
  keys: await window.redLedger.getKeyStorage(),
  chats: (await window.redLedger.listConversations()).length,
  storage: await window.redLedger.getStorageOverview(),
  profiles: (await window.redLedger.listContextProfiles()).profiles.length
})))
page.close()
