import { safeStorage } from 'electron'
import { PLAIN_TEXT_CODEC, type McpAuthCodec } from '../services/mcpOAuth'

/**
 * Chromium's tag on data encrypted without a secret store on Linux, with a key
 * built into every copy of Chromium. Data from a keyring or KWallet has another.
 */
const LINUX_BUILT_IN_KEY_TAG = 'v10'

/** Reads text safeStorage encrypted, as base64. Also reads what its older, synchronous methods wrote. */
async function decryptBase64(data: string): Promise<string> {
  return (await safeStorage.decryptStringAsync(Buffer.from(data, 'base64'))).result
}

async function usesBuiltInKey(): Promise<boolean> {
  if (process.platform !== 'linux') return false
  const sample = await safeStorage.encryptStringAsync('sample')
  return sample.subarray(0, LINUX_BUILT_IN_KEY_TAG.length).toString('latin1') === LINUX_BUILT_IN_KEY_TAG
}

/**
 * Encrypts with the OS keychain (DPAPI on Windows) when it is available; used
 * for API keys and MCP sign-in tokens. Without a keychain, text stays plain.
 *
 * On Linux without a secret store, Electron still "encrypts", with a key that
 * is no protection at all. That counts as plain text here, so the app never
 * calls it encrypted. Files an earlier version wrote that way can still be
 * read (`decodeEncrypted`), and are saved plain from then on.
 */
export async function safeStorageCodec(): Promise<McpAuthCodec> {
  if (!await safeStorage.isAsyncEncryptionAvailable()) return PLAIN_TEXT_CODEC
  if (await usesBuiltInKey()) return { ...PLAIN_TEXT_CODEC, decodeEncrypted: decryptBase64 }
  return {
    encrypted: true,
    encode: async (text) => (await safeStorage.encryptStringAsync(text)).toString('base64'),
    decode: decryptBase64
  }
}
