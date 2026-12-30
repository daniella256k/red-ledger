// better-sqlite3 with its binary loaded by path. On the phone that is one of
// the app's own native libraries (RL_SQLITE_ADDON, set by MainActivity); on a
// PC, the desktop package's prebuilt file (set by dev/backend.mjs).
const Database = require('better-sqlite3-real')
let addon

module.exports = function (file, options) {
  if (!addon) {
    if (!process.env.RL_SQLITE_ADDON) throw new Error('RL_SQLITE_ADDON is not set, so the chat database cannot be opened')
    const holder = { exports: {} }
    process.dlopen(holder, process.env.RL_SQLITE_ADDON)
    addon = holder.exports
  }
  return new Database(file, { ...options, nativeBinding: addon })
}
