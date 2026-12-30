import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RED_LEDGER } from '../scripts/config.mjs'

/** Every channel the desktop preload script calls, read from its source. */
export const IPC_CHANNELS = [...new Set(
  [...readFileSync(resolve(RED_LEDGER, 'electron', 'preload.ts'), 'utf-8').matchAll(/invoke\('([\w:]+)'/g)].map((match) => match[1])
)]
