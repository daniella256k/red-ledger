# Releasing Red Ledger

Desktop and Android are released together from one tag, starting with 1.12.0.
GitHub Actions (`.github/workflows/build.yml`) builds everything and signs the
Android app once you approve it.

## Every release

1. Set the same version in `package.json` and `mobile/package.json` (and both
   `package-lock.json` files). `1.12.0` becomes Android version code 11200.
2. Commit and push, and wait for the checks to pass.
3. Push a trial tag: the version plus an ending, such as `v1.12.0-rc.1`. A tag
   that doesn't fit both versions stops the build.
4. When the run asks for it, approve **Sign Android**.
5. Download **release-files** from the run within 7 days. It has the files for
   every platform, `SHA256SUMS.txt` and `LICENSES-Android.txt`. Install the
   Windows app and the APK and try them.
6. Push the real tag, such as `v1.12.0`, approve it, and download its
   **release-files**.
7. Draft a GitHub release for that tag with all of those files, and publish it.

Running the workflow by hand (Actions > Build > Run workflow) builds
everything, with the Android app left unsigned. It is a way to check the build
without a tag.

## The signing key

Android only installs an update signed with the same key as the installed app.
Without the key and its password, every user would have to uninstall, which
deletes their chats, and start over.

`scripts\make-key.ps1` made the key once, as
`red-ledger-signing\red-ledger-mobile.p12` in your user folder. Keep a backup
of that file, and its password in a password manager. GitHub can't give back
the copy it has.

Anyone with both could make an app that installs over the real one. They belong
in only two places: your own backup, and the `release-signing` environment
described below. Never put them in the repository, an issue or a chat.

### On GitHub

Under Settings > Environments > `release-signing`:

- **Required reviewers:** you, with "Prevent self-review" off
- **Allow administrators to bypass configured protection rules:** off
- **Deployment branches and tags:** selected ones, with one rule of type
  **Tag**, `v*`. A rule of type Branch doesn't let tags in.
- **Environment secrets:** `ANDROID_KEY_BASE64` (the key file as Base64 text)
  and `ANDROID_KEY_PASSWORD`. As repository secrets, they would skip the
  approval.

The signing job runs no code from the repository or npm, and refuses an app
signed with any other key.

## Signing on your own PC

This works without GitHub. In `mobile`:

1. `npm run release:build` builds, tests, type-checks and makes the unsigned app.
2. `powershell -ExecutionPolicy Bypass -File scripts\release.ps1` asks for the
   key's password, signs the app and writes `release\`: the APK,
   `SHA256SUMS.txt` and `LICENSES.txt`.

## What must not change

- The app's ID, `com.redledger.app`: Android would treat it as a different app.
  Test builds use `com.redledger.prototype` and are called "Red Ledger Test",
  so both can be on one phone.
- `better-sqlite3` in the main `package.json` has to be the version that
  `scripts/fetch-vendor.mjs` downloads for Android.

`npm run fetch` gets Node and SQLite for Android from another project's GitHub
page. Keep a copy of the two files in `vendor`: without them the Android app
can't be built.
