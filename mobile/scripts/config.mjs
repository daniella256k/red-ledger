import { createRequire } from 'node:module'
import { resolve } from 'node:path'

export const ROOT = resolve(import.meta.dirname, '..')
/** The desktop app this one is built from. Only ever read. */
export const RED_LEDGER = resolve(ROOT, '..')
/** Loads tools and libraries from the desktop app's own node_modules, so versions always match. */
export const fromRedLedger = createRequire(resolve(RED_LEDGER, 'package.json'))
export const WWW = resolve(ROOT, 'dist', 'www')
export const NODE_OUT = resolve(WWW, 'nodejs')
