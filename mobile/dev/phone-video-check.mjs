// Makes a pretend video on the phone and checks the stills taken from it, and that the page can play it.
// Video generation points at the pretend AI server only while this runs.
import { openPage } from './phone-page.mjs'
const page = await openPage()
console.log(await page.run(async () => {
  const before = await window.redLedger.loadSettings()
  const local = 'http://127.0.0.1:8099/v1'
  await window.redLedger.saveSettings({ ...before,
    videoGeneration: { ...before.videoGeneration, enabled: true, model: 'pretend/video', modelInfo: null },
    providers: { ...before.providers, openrouter: { ...before.providers.openrouter, baseUrl: local, apiKey: 'pretend-key' } } })
  try {
    const { workspacePath } = (await window.redLedger.listConversations())[0]
    const chat = await window.redLedger.createConversation({ title: 'Phone test', model: 'pretend-model', provider: 'custom', workspacePath })
    const finished = new Promise((done, fail) => {
      setTimeout(() => fail(new Error('Did not finish in time')), 80_000)
      const stop = window.redLedger.onTurnEvent((event) => {
        if (event.type === 'finished' && event.conversationId === chat.id) { stop(); done() }
      })
    })
    await window.redLedger.startTurn({ kind: 'send', conversationId: chat.id, content: 'call generate_video {"prompt":"red then blue","title":"Colors"}' })
    await finished
    const last = (await window.redLedger.listMessages(chat.id)).at(-1)
    const text = JSON.stringify(last)
    const ids = [...new Set([...text.matchAll(/blobId\\*":\\*"([0-9a-f]{64})/g)].map((match) => match[1]))]
    const media = []
    for (const id of ids) {
      const source = `/_rlblob_?u=x://${id}`
      const image = new Image()
      image.src = source
      if (await image.decode().then(() => true, () => false)) {
        const canvas = document.createElement('canvas')
        const pen = canvas.getContext('2d')
        pen.drawImage(image, 0, 0)
        media.push(`still ${image.naturalWidth}x${image.naturalHeight} rgb ${[...pen.getImageData(5, 5, 1, 1).data].slice(0, 3)}`)
      } else {
        const video = document.createElement('video')
        video.muted = true
        video.src = source
        media.push(await new Promise((done) => {
          video.onloadeddata = () => done(`video ${video.videoWidth}x${video.videoHeight}, ${video.duration.toFixed(1)} s`)
          video.onerror = () => done('video could not be opened')
        }))
      }
    }
    return { reply: last.content.slice(0, 500), media }
  } finally {
    await window.redLedger.saveSettings(before)
  }
}))
page.close()
