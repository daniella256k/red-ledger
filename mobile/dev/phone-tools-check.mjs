// Chats and tools on the phone, against the pretend AI server on this PC.
// Everything it makes goes in chats named "Phone test" and a workspace "Phone test".
import { openPage } from './phone-page.mjs'
const page = await openPage()

const setup = await page.run(async () => {
  const wait = (ms) => new Promise((done) => setTimeout(done, ms))
  const settings = await window.redLedger.loadSettings()
  // Kept in the page so dev/phone-restore.mjs can put them back.
  localStorage.setItem('phone-test-settings', localStorage.getItem('phone-test-settings') ?? JSON.stringify(settings))
  await window.redLedger.saveSettings({ ...settings, activeProvider: 'custom', defaultModel: 'pretend-model', autoCompact: false,
    providers: { ...settings.providers, custom: { ...settings.providers.custom, baseUrl: 'http://127.0.0.1:8099/v1', models: ['pretend-model'], selectedModel: 'pretend-model' } } })
  const picking = window.redLedger.selectWorkspace()
  for (let tries = 0; !document.querySelector('[data-host-dialog] form') && tries < 50; tries++) await wait(100)
  const input = document.querySelector('[data-host-dialog] input')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Phone test')
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await wait(100)
  document.querySelector('[data-host-dialog] form').requestSubmit()
  return picking
})
console.log('workspace:', setup)

async function reply(name, content, attachments) {
  const started = Date.now()
  const result = await page.run(async (content, attachments, workspacePath) => {
    const chat = await window.redLedger.createConversation({ title: 'Phone test', model: 'pretend-model', provider: 'custom', workspacePath })
    let updates = 0
    const finished = new Promise((done, fail) => {
      setTimeout(() => fail(new Error('No reply within 40 s')), 40_000)
      const stop = window.redLedger.onTurnEvent((event) => {
        if (event.type === 'update' && event.conversationId === chat.id) updates++
        if (event.type === 'finished' && event.conversationId === chat.id) { stop(); done() }
      })
    })
    await window.redLedger.startTurn({ kind: 'send', conversationId: chat.id, content, ...(attachments ? { attachments } : {}) })
    await finished
    const messages = await window.redLedger.listMessages(chat.id)
    return { updates, first: JSON.stringify(messages[0]).slice(0, 400), reply: messages.at(-1).content, tools: JSON.stringify(messages.at(-1).toolCalls ?? []) }
  }, content, attachments, setup).catch((err) => ({ error: err.message }))
  console.log(`\n${name} (${((Date.now() - started) / 1000).toFixed(1)} s)`)
  console.log(result.error ? `  ERROR ${result.error}` : `  ${result.reply.replaceAll('\n', ' ').slice(0, 330)}`)
  return result
}

const call = (tool, args) => `call ${tool} ${JSON.stringify(args)}`
await reply('Streaming and emoji', 'Hi 😀 漢字')
await reply('calculate (worker thread)', call('calculate', { expression: '12 * 12' }))
await reply('write_file', call('write_file', { path: 'notes.md', content: 'buy red paint' }))
await reply('grep_files (worker thread)', call('grep_files', { pattern: 'red paint' }))
await reply('draw_mermaid (hidden page)', call('draw_mermaid', { mermaid: 'graph TD; Shop-->Cook; Cook-->Eat', title: 'Dinner' }))
await reply('draw_svg', call('draw_svg', { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="red"/></svg>', title: 'Dot' }))
await reply('write_pdf (hidden page, printing)', call('write_pdf', { path: 'report.pdf', title: 'Report', markdown: '# Quarterly ledger\n\nPaint: 3 tins. Math: $E = mc^2$\n\n| Item | Count |\n|---|---|\n| Apples | 3 |\n' }))
await reply('read_file on that PDF', call('read_file', { path: 'report.pdf' }))
await reply('fetch_url (real internet)', call('fetch_url', { url: 'https://example.com/' }))
const image = await reply('image attachment', 'Hello', [{ kind: 'image', name: 'dot.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }])
const blobId = /"blobId":"([0-9a-f]{64})"/.exec(image.first ?? '')?.[1]
console.log('\nstored image on the page:', await page.run(async (id) => {
  const picture = new Image()
  picture.src = `/_rlblob_?u=x://${id}`
  await picture.decode()
  return `${picture.naturalWidth} x ${picture.naturalHeight}`
}, blobId).catch((err) => `ERROR ${err.message}`))
console.log('files:', await page.run(async () => JSON.stringify((await window.redLedger.listFiles()).map((file) => file.name))))
page.close()
