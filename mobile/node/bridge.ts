/**
 * Messages between the backend (Node) and the page (WebView).
 *
 * Everything travels as one ASCII JSON string: the native layer in between
 * passes C strings through JNI, which mangles (or aborts on) characters
 * outside the basic plane, so anything non-ASCII is written as \uXXXX.
 */

export type Wire =
  /** Page -> Node: an ipcRenderer.invoke. */
  | { t: 'req'; id: number; ch: string; args: unknown[] }
  /** Node -> page: its answer. */
  | { t: 'res'; id: number; ok: boolean; v?: unknown; e?: string }
  /** Node -> page: webContents.send. */
  | { t: 'evt'; ch: string; v: unknown }
  /** Node -> page: something only the page or Android can do (a dialog, a file picker). */
  | { t: 'ask'; id: number; op: string; args: Record<string, unknown> }
  /** Page -> Node: its answer. */
  | { t: 'ans'; id: number; ok: boolean; v?: unknown; e?: string }
  /** Node -> page: the question no longer matters (the reply was stopped). */
  | { t: 'drop'; id: number }
  /** Page -> Node: the page has (re)loaded; ask open questions again. */
  | { t: 'hello' }
  /** Page -> Node: the page now listens for this event. */
  | { t: 'sub'; ch: string }
  /** Node -> page: the backend is up, or could not start. */
  | { t: 'state'; ready: boolean; error?: string }

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** What JSON would lose on the way: bytes, and undefined among a call's arguments. */
function pack(value: unknown): unknown {
  if (value instanceof Uint8Array) return { '$rl:bytes': toBase64(value) }
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? { '$rl:undefined': true } : pack(item)))
  if (value && typeof value === 'object') {
    if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, pack(item)]))
  }
  return value
}

function unpack(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unpack)
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length === 1 && typeof record['$rl:bytes'] === 'string') return fromBase64(record['$rl:bytes'])
    if (keys.length === 1 && record['$rl:undefined'] === true) return undefined
    return Object.fromEntries(keys.map((key) => [key, unpack(record[key])]))
  }
  return value
}

export function encodeWire(message: Wire): string {
  return JSON.stringify(pack(message)).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  )
}

export function decodeWire(text: string): Wire {
  return unpack(JSON.parse(text)) as Wire
}
