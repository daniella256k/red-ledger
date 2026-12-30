# Prebuilt files

`npm run fetch` downloads these. They are too large for Git, and builds check
them against the sums in `scripts/fetch-vendor.mjs`.

- `node-runtime/runtime.zip`: Node 24.24.0 for Android, from
  github.com/digidem/nodejs-mobile
- `sqlite/sqlite.tar.gz`: better-sqlite3 13.0.3 for Android ARM64, from
  github.com/digidem/better-sqlite3-nodejs-mobile
