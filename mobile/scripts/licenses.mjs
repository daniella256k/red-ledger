// Writes the licenses of everything the app ships, from what the two bundles really contain.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { RED_LEDGER, ROOT, WWW } from './config.mjs'

/** Shipped, but not through a bundle. */
const OTHERS = [
  resolve(ROOT, 'node_modules/@capacitor/android'),
  resolve(ROOT, 'node_modules/@capawesome/capacitor-nodejs'),
  resolve(RED_LEDGER, 'node_modules/better-sqlite3'),
  resolve(RED_LEDGER, 'node_modules/pdf-parse'),
  resolve(RED_LEDGER, 'node_modules/@napi-rs/canvas'),
  resolve(RED_LEDGER, 'node_modules/mermaid')
]

function packageFolder(file) {
  const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(file.replaceAll('\\', '/').split('?')[0].replace(/^\0/, ''))
  return match && existsSync(join(match[1], 'package.json')) ? match[1] : null
}

export function writeLicenses(files) {
  const folders = new Set([...files.map(packageFolder).filter(Boolean), ...OTHERS])
  const parts = new Map()
  const missing = []
  for (const folder of folders) {
    const { name, version, license, author, homepage } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
    if (!name) continue
    const texts = readdirSync(folder).filter((file) => /^(licen[sc]e|copying|notice|third_party_notices)/i.test(file))
      .map((file) => readFileSync(join(folder, file), 'utf8').trim())
    if (texts.length === 0) {
      // Some keep it at the end of their README; the rest only name it and its author.
      const readme = readdirSync(folder).find((file) => /^readme/i.test(file))
      const section = readme && /^(?:#+ *)?licen[sc]e\b[\s\S]*/im.exec(readFileSync(join(folder, readme), 'utf8'))?.[0].trim()
      const by = typeof author === 'string' ? author.replace(/\s*<[^>]*>/, '') : author?.name
      texts.push(section || [by && `By ${by}`, homepage].filter(Boolean).join('\n'))
      if (!section) missing.push(name)
    }
    parts.set(`${name} ${version ?? ''}`, `License: ${typeof license === 'string' ? license : 'see below'}\n\n${texts.join('\n\n')}`.trim())
  }
  parts.set('Node.js 24.24.0 (nodejs-mobile, github.com/digidem/nodejs-mobile)', readFileSync(resolve(ROOT, 'licenses/node.txt'), 'utf8').trim())
  parts.set('AndroidX libraries (developer.android.com/jetpack/androidx)', readFileSync(resolve(ROOT, 'licenses/apache-2.0.txt'), 'utf8').trim())
  const rule = '='.repeat(72)
  const body = [...parts].sort(([a], [b]) => a.localeCompare(b)).map(([name, text]) => `${rule}\n${name}\n${rule}\n\n${text}\n`)
  writeFileSync(join(WWW, 'licenses.txt'), [`Red Ledger Mobile\n\n${readFileSync(resolve(RED_LEDGER, 'LICENSE'), 'utf8').trim()}\n\nIt includes the following software.\n`, ...body].join('\n'))
  return { count: parts.size, missing }
}
