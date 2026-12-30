import { fork } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { NODE_OUT, RED_LEDGER, ROOT } from '../scripts/config.mjs'

/** Runs the bundled backend on this PC's Node with a stand-in for the phone's bridge. */
export function startBackend({ dataDir, masterKey = randomBytes(32), onText, stdio = 'inherit' }) {
  const temp = join(dataDir, 'cache')
  mkdirSync(temp, { recursive: true })
  const child = fork(join(NODE_OUT, 'main.mjs'), {
    stdio: [stdio, stdio, stdio, 'ipc'],
    env: {
      ...process.env,
      NODE_PATH: resolve(ROOT, 'dev'),
      RL_DEV_DATA: dataDir,
      RL_SQLITE_ADDON: resolve(RED_LEDGER, 'node_modules/better-sqlite3/prebuilds', `${process.platform}-${process.arch}.node`),
      RL_MASTER_KEY: masterKey.toString('base64'),
      TMPDIR: temp, TMP: temp, TEMP: temp
    }
  })
  child.on('message', ({ text }) => onText(text))
  return {
    child,
    sendText: (text) => { if (child.connected) child.send({ event: 'rl', text }) },
    stop: () => new Promise((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done()
      child.once('exit', done)
      child.kill('SIGKILL')
    })
  }
}
