import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { WWW } from './config.mjs'
import { buildNode } from './build-node.mjs'
import { buildWeb } from './build-web.mjs'
import { writeLicenses } from './licenses.mjs'

rmSync(WWW, { recursive: true, force: true })
const [backend, page] = await Promise.all([buildNode(), buildWeb()])
const { count, missing } = writeLicenses([...Object.keys(backend.inputs).map((file) => resolve(file)), ...page])
console.log(`Licenses of ${count} packages${missing.length > 0 ? `; only named, without its text: ${missing.join(', ')}` : ''}`)
console.log(`Built into ${WWW}`)
