// Makes dev/clip.mp4, a two second test clip (red, then blue): open http://localhost:5198 in a browser once.
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
const PAGE = `<!doctype html><title>Making a clip</title><p>Working</p><script type="module">
const canvas = document.createElement('canvas'); canvas.width = 160; canvas.height = 96
const pen = canvas.getContext('2d')
const recorder = new MediaRecorder(canvas.captureStream(10), { mimeType: 'video/mp4;codecs=avc1.42001f', videoBitsPerSecond: 80000 })
const parts = []; recorder.ondataavailable = (event) => parts.push(event.data); recorder.start()
for (let step = 0; step < 20; step++) {
  pen.fillStyle = step < 10 ? '#DB1E1E' : '#1E50DB'; pen.fillRect(0, 0, 160, 96)
  await new Promise((done) => setTimeout(done, 100))
}
await new Promise((done) => { recorder.onstop = done; recorder.stop() })
await fetch('/', { method: 'POST', body: new Blob(parts) })
document.querySelector('p').textContent = 'Saved'
</script>`
createServer(async (request, response) => {
  if (request.method !== 'POST') { response.setHeader('Content-Type', 'text/html'); response.end(PAGE); return }
  const parts = []
  for await (const part of request) parts.push(part)
  writeFileSync(new URL('./clip.mp4', import.meta.url), Buffer.concat(parts))
  response.end('ok', () => process.exit(0))
}).listen(5198, 'localhost')
setTimeout(() => process.exit(1), 90_000)
