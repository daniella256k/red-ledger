import { createRequire } from 'node:module'
// The package's self-contained CommonJS build, copied beside the backend with its worker file.
const load = createRequire(import.meta.url)
export const PDFParse = (load('./vendor/pdf-parse/index.cjs') as { PDFParse: unknown }).PDFParse
