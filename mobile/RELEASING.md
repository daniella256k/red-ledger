# Releasing Red Ledger Mobile

Mobile releases are separate from desktop ones until 1.12.0. They go on the
same GitHub page with tags like `mobile-v1.0.0`; the desktop build only runs
for tags that start with `v`, so the two don't mix.

## Once: the signing key

    powershell -ExecutionPolicy Bypass -File scripts\make-key.ps1

This makes `red-ledger-signing\red-ledger-mobile.p12` in your user folder, with a password you
choose. Back up the file and keep the password in a password manager. Android
only installs an update signed with the same key, so losing either means every
user has to uninstall and start over. Never put them on GitHub.

## Every release

1. Set the version in `package.json` (`1.0.1` becomes Android version code 10001).
2. `npm run release:build` builds, tests, type-checks and makes the unsigned app.
3. `powershell -ExecutionPolicy Bypass -File scripts\release.ps1` asks for the
   key's password, signs the app and writes `release\`: the APK,
   `SHA256SUMS.txt` and `LICENSES.txt`.
4. Install that APK on a phone and try it.
5. On GitHub, draft a release with the tag `mobile-v` and the version, attach
   the three files, and untick "Set as the latest release" so desktop users
   still land on the desktop version.

The app's ID, `com.redledger.app`, must never change: Android would treat it as a
different app. Test builds use `com.redledger.prototype` and are called "Red
Ledger Test", so both can be on one phone.
