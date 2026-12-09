/**
 * Answers an rl-blob:// request for stored bytes, with byte ranges so the
 * chat's <video> can seek in a clip without loading all of it first.
 */

/** The byte range a Range header asks for, inclusive; null for the whole body, 'invalid' when it can't be met. */
export function parseByteRange(header: string | null, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  // Several ranges, or another unit: serve the whole body, as servers may.
  if (!match || (!match[1] && !match[2])) return null
  if (!match[1]) {
    const suffix = Number(match[2])
    if (suffix === 0 || size === 0) return 'invalid'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(match[1])
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  if (start >= size || end < start) return 'invalid'
  return { start, end }
}

export function blobResponse(blob: { data: Buffer; mimeType: string }, rangeHeader: string | null): Response {
  const size = blob.data.length
  const headers: Record<string, string> = {
    'Content-Type': blob.mimeType,
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes'
  }
  const range = parseByteRange(rangeHeader, size)
  if (range === 'invalid') {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } })
  }
  if (!range) {
    return new Response(new Uint8Array(blob.data), { headers: { ...headers, 'Content-Length': String(size) } })
  }
  const part = blob.data.subarray(range.start, range.end + 1)
  return new Response(new Uint8Array(part), {
    status: 206,
    headers: {
      ...headers,
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
      'Content-Length': String(part.length)
    }
  })
}
