import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Stands in for Electron: "encrypts" by reversing, with Chromium's tag in front.
const fake = vi.hoisted(() => ({ available: true, tag: 'v10' }))
vi.mock('electron', () => ({
  safeStorage: {
    isAsyncEncryptionAvailable: async () => fake.available,
    encryptStringAsync: async (text: string) => Buffer.from(fake.tag + [...text].reverse().join('')),
    decryptStringAsync: async (data: Buffer) => {
      const text = data.toString()
      if (!/^v1\d/.test(text)) throw new Error('Error while decrypting')
      return { result: [...text.slice(3)].reverse().join(''), shouldReEncrypt: false }
    }
  }
}))

import { safeStorageCodec } from '../safeStorageCodec'

const realPlatform = process.platform
const onPlatform = (platform: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value: platform })

describe('safeStorageCodec', () => {
  beforeEach(() => Object.assign(fake, { available: true, tag: 'v10' }))
  afterEach(() => onPlatform(realPlatform))

  it.each(['win32', 'darwin', 'android'] as const)('encrypts on %s', async (platform) => {
    onPlatform(platform)
    const codec = await safeStorageCodec()
    expect(codec.encrypted).toBe(true)
    const data = await codec.encode('sk-secret')
    expect(Buffer.from(data, 'base64').toString()).not.toContain('sk-secret')
    expect(await codec.decode(data)).toBe('sk-secret')
    await expect(async () => codec.decode('b3RoZXI=')).rejects.toThrow('Error while decrypting')
  })

  it('encrypts on Linux with a keyring', async () => {
    onPlatform('linux')
    fake.tag = 'v11'
    expect((await safeStorageCodec()).encrypted).toBe(true)
  })

  it("counts Linux's built-in key as plain text, but reads what it wrote", async () => {
    onPlatform('linux')
    const codec = await safeStorageCodec()
    expect(codec.encrypted).toBe(false)
    expect(await codec.encode('as it is')).toBe('as it is')
    expect(await codec.decodeEncrypted?.(Buffer.from('v10terces').toString('base64'))).toBe('secret')
  })

  it('leaves text plain without a keychain', async () => {
    fake.available = false
    const codec = await safeStorageCodec()
    expect([codec.encrypted, codec.decodeEncrypted]).toEqual([false, undefined])
  })
})
