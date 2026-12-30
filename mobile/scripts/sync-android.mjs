// Copies the built app and the database library into the Android project.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT, WWW } from './config.mjs'

const SQLITE = resolve(ROOT, 'vendor/sqlite/sqlite.tar.gz')
const SQLITE_SHA256 = '8c1b945bf20207f588bfb329251e5748fe18dc8f0b8937b97a2b687db8bbab30'

if (!existsSync(join(WWW, 'nodejs', 'main.mjs'))) throw new Error('Run npm run build first')
if (createHash('sha256').update(readFileSync(SQLITE)).digest('hex') !== SQLITE_SHA256) throw new Error('vendor/sqlite/sqlite.tar.gz is not the file it should be')

const folder = mkdtempSync(join(ROOT, 'vendor', 'unpack-'))
try {
  // Relative names: GNU tar takes "C:" for another computer.
  execFileSync('tar', ['-xzf', '../sqlite/sqlite.tar.gz'], { cwd: folder })
  const target = resolve(ROOT, 'android/app/src/main/jniLibs/arm64-v8a')
  mkdirSync(target, { recursive: true })
  copyFileSync(join(folder, 'better_sqlite3.node'), join(target, 'libbetter_sqlite3.so'))
} finally {
  rmSync(folder, { recursive: true, force: true })
}
execFileSync(process.execPath, [resolve(ROOT, 'node_modules/@capacitor/cli/bin/capacitor'), 'sync', 'android'], { cwd: ROOT, stdio: 'inherit' })
