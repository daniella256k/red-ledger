// Downloads the two prebuilt files that are too large for Git into vendor/, and checks each is exactly the file expected.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { ROOT } from './config.mjs'

const FILES = [
  {
    path: 'vendor/node-runtime/runtime.zip',
    url: 'https://github.com/digidem/nodejs-mobile/releases/download/v24.24.0-0/nodejs-mobile-android-24.24.0-0.zip',
    sha256: '8d563b4b51c3308a5ae97553294c890725b0bd71d7a2d24a2ba77d74115dbbc7'
  },
  {
    path: 'vendor/sqlite/sqlite.tar.gz',
    url: 'https://github.com/digidem/better-sqlite3-nodejs-mobile/releases/download/13.0.3/better-sqlite3-13.0.3-android-arm64.tar.gz',
    sha256: '8c1b945bf20207f588bfb329251e5748fe18dc8f0b8937b97a2b687db8bbab30'
  }
]
const sum = (data) => createHash('sha256').update(data).digest('hex')

await Promise.all(FILES.map(async ({ path, url, sha256 }) => {
  const target = resolve(ROOT, path)
  if (existsSync(target) && sum(readFileSync(target)) === sha256) {
    console.log(`Already there: ${path}`)
    return
  }
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  const data = Buffer.from(await response.arrayBuffer())
  if (sum(data) !== sha256) throw new Error(`${path} is not the file it should be, so it was not kept`)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(`${target}.part`, data)
  renameSync(`${target}.part`, target)
  console.log(`Downloaded and checked: ${path}`)
}))
