# Red Ledger Mobile

Red Ledger's own backend and page, running on a phone. The code is read from
the folder above when this is built, so desktop fixes carry over.

- **Backend:** Red Ledger's IPC adapters and services run in a real Node 24
  inside the app. `node/shims/electron.ts` stands in for Electron and
  `node/main.ts` does the job of `electron/main.ts`.
- **Page:** Red Ledger's React page runs in a WebView. `web/MobileLayout.tsx`
  replaces the three side-by-side panes. `scripts/build-web.mjs` lists the few
  small patches made while building; a build fails if one no longer applies.
- **Android:** `android/app/src/main/java/com/redledger/app/`
  - `MainActivity` sets up Node and serves stored images
  - `HostPlugin` picks, saves and shares files, takes photos and opens links
  - `Shared` reads what other apps share to the chat
  - `Photos` converts photos that models can't take, or that are too large
  - `HiddenPages` draws diagrams, video frames and PDFs
  - `ReplyService` keeps a reply going in the background
  - `PageView` keeps the page awake while a reply is running
  - `KeyVault` keeps the encryption key in Android's keystore

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | The app in a browser on this PC, with a pretend AI server |
| `npm test` | Tests of the built backend (run `npm run build` first) |
| `npm run typecheck` | Checks types |
| `npm run android` | Builds the APK: `android/app/build/outputs/apk/debug/app-debug.apk` |
| `npm run phone` | Lists the only things that can be done to a connected phone |
| `npm run release:build` | Builds and tests the unsigned release (see [RELEASING.md](RELEASING.md)) |

## Setting up

In the folder above, `npm ci --ignore-scripts`. Then here:

    npm ci --ignore-scripts
    npm run fetch

`npm run fetch` downloads Node and SQLite for Android and checks them. Building
the APK also needs Android Studio, with NDK 28.2.13676358 and CMake 3.22.1. On
Linux, the Android SDK and a Java from 21 to 25 in `JAVA_HOME` do.

## Not the same as on a desktop

- Local (stdio) MCP servers can't run; ones with a web address can.
- Workspaces are folders inside the app. Files are copied in and shared out.
- Chats are separate from the desktop's. Export and import move single chats.
- Uninstalling the app deletes its chats, and Android does not back them up.
