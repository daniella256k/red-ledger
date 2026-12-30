import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

export const ROOT = resolve(import.meta.dirname, '..')
/** The desktop app this one is built from. Only ever read. */
export const RED_LEDGER = resolve(ROOT, '..')
/** Loads tools and libraries from the desktop app's own node_modules, so versions always match. */
export const fromRedLedger = createRequire(resolve(RED_LEDGER, 'package.json'))
/** The copy the PDF reader itself uses; npm may put another version, or none, at the top level. */
export const PDF_CANVAS = dirname(createRequire(resolve(RED_LEDGER, 'node_modules/pdf-parse/package.json')).resolve('@napi-rs/canvas/package.json'))
export const WWW = resolve(ROOT, 'dist', 'www')
export const NODE_OUT = resolve(WWW, 'nodejs')
