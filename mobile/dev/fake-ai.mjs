// A pretend AI server (OpenAI-compatible) for tests: no key, no internet.
//   call <tool> {json}   makes the reply call that tool, then report its result
//   slow <seconds>       streams for that long
//   locked test          streams for 90 seconds, then draws a diagram, then makes a PDF
// It also pretends to make videos the way OpenRouter does, from dev/clip.mp4.
//   anything else        a short reply with Markdown, code, math and emoji
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'

const MODEL = 'pretend-model'
const SAMPLE = `Hello from the pretend server. 😀 é 漢字

**Bold**, \`code\`, and math: $E = mc^2$

\`\`\`js
const answer = 42
\`\`\`

| Item | Count |
|---|---|
| Apples | 3 |
`

const text = (content) => typeof content === 'string'
  ? content
  : (content ?? []).map((part) => part.text ?? '').join('')

const wait = (ms) => new Promise((done) => setTimeout(done, ms))

export function startFakeAi(port = 0) {
  const requests = []
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    if (request.url.endsWith('/models')) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ data: [{ id: MODEL, object: 'model', context_length: 128000 }] }))
      return
    }
    if (request.url.includes('/videos')) {
      if (request.url.includes('/content')) {
        response.setHeader('Content-Type', 'video/mp4')
        response.end(readFileSync(new URL('./clip.mp4', import.meta.url)))
        return
      }
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(request.url.endsWith('/videos/models')
        ? { data: [{ id: 'pretend/video', name: 'Pretend video' }] }
        : { id: 'job1', status: request.method === 'POST' ? 'pending' : 'completed' }))
      return
    }
    if (!request.url.endsWith('/chat/completions')) {
      response.writeHead(404).end()
      return
    }
    const input = JSON.parse(body)
    requests.push(input)
    const messages = input.messages.filter((message) => message.role !== 'system')
    const last = messages.at(-1)
    const lastUser = text(messages.findLast((message) => message.role === 'user')?.content)

    if (!input.stream) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Pretend chat title' }, finish_reason: 'stop' }] }))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta, finish_reason = null) =>
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    const end = (reason) => {
      send({}, reason)
      response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } })}\n\n`)
      response.end('data: [DONE]\n\n')
    }

    if (/locked test/.test(lastUser)) {
      const done = messages.slice(messages.findLastIndex((message) => message.role === 'user')).filter((message) => message.role === 'tool').length
      const steps = [
        ['draw_mermaid', { mermaid: 'graph TD; Locked-->Drawn; Drawn-->Unlocked', title: 'Drawn while locked' }],
        ['write_pdf', { path: 'locked.pdf', title: 'Locked', markdown: '# Made while locked\n\nPaint: 3 tins.' }]
      ]
      if (done === 0) {
        for (let second = 1; second <= 90; second++) {
          if (response.destroyed) return
          send({ content: `${second} ` })
          await wait(1000)
        }
      }
      if (done < steps.length) {
        const [name, args] = steps[done]
        send({ tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
        end('tool_calls')
      } else {
        send({ content: `All done. The PDF tool said: ${text(last.content).slice(0, 200)}` })
        end('stop')
      }
      return
    }

    const call = /call (\w+) (\{[\s\S]*\})/.exec(lastUser)
    if (call && last.role !== 'tool') {
      send({ role: 'assistant', content: 'Using a tool. ' })
      send({ tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: call[1], arguments: call[2] } }] })
      end('tool_calls')
      return
    }
    if (last.role === 'tool') {
      send({ content: `The tool said:\n\n${text(last.content).slice(0, 600)}` })
      end('stop')
      return
    }
    const slow = /slow (\d+)/.exec(lastUser)
    const words = slow
      ? Array.from({ length: Number(slow[1]) * 10 }, (_, index) => `word${index + 1} `)
      : SAMPLE.match(/[\s\S]{1,12}/gu)
    for (const word of words) {
      if (response.destroyed) return
      send({ content: word })
      await wait(slow ? 100 : 15)
    }
    end('stop')
  })
  return new Promise((ready) => server.listen(port, '127.0.0.1', () => ready({
    port: server.address().port,
    requests,
    close: () => { server.closeAllConnections(); server.close() }
  })))
}

if (process.argv[1] === import.meta.filename) {
  const { port } = await startFakeAi(Number(process.argv[2] ?? 8099))
  console.log(`Pretend AI server on http://127.0.0.1:${port}/v1`)
}
