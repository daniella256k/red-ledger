<p align="center">
  <img src="docs/banner.png" alt="Red Ledger: a local-first chat app for LLMs and your files" width="100%">
</p>

<p align="center">
  <img src="docs/badges/runs-on.png" alt="Runs on Windows, macOS, Linux and Android" height="23">
  <img src="docs/badges/account.png" alt="Account: none" height="23">
  <a href="LICENSE"><img src="docs/badges/license.png" alt="License: MIT" height="23"></a>
</p>

<p align="center">
  <a href="https://github.com/daniella256k/red-ledger/releases">Download</a> |
  <a href="#getting-started">Getting started</a> |
  <a href="#android">Android</a> |
  <a href="#building-from-source">Build from source</a> |
  <a href="#reference">Reference</a>
</p>

<p align="center">
  <img src="docs/screenshots.png" alt="Red Ledger in light and dark mode: a chat about a balcony garden beside its context notes, an electricity chart beside the workspace files, and two chats on a phone" width="100%">
</p>

<table align="center">
  <tr>
    <td align="center" width="212">
      <img src="docs/icons/monitor.svg" alt="" width="28" height="28"><br>
      <a href="https://github.com/daniella256k/red-ledger/releases"><strong>Windows</strong></a><br>
      <sub>Installer or portable</sub>
    </td>
    <td align="center" width="212">
      <img src="docs/icons/laptop.svg" alt="" width="28" height="28"><br>
      <a href="https://github.com/daniella256k/red-ledger/releases"><strong>macOS</strong></a><br>
      <sub>Apple silicon and Intel</sub>
    </td>
    <td align="center" width="212">
      <img src="docs/icons/terminal.svg" alt="" width="28" height="28"><br>
      <a href="https://github.com/daniella256k/red-ledger/releases"><strong>Linux</strong></a><br>
      <sub>AppImage or .deb</sub>
    </td>
    <td align="center" width="212">
      <img src="docs/icons/smartphone.svg" alt="" width="28" height="28"><br>
      <a href="https://github.com/daniella256k/red-ledger/releases"><strong>Android</strong></a><br>
      <sub>APK, Android 8 and up</sub>
    </td>
  </tr>
</table>

## What it does

No accounts, no cloud sync, no telemetry. Your settings and chats stay on your device.

<table>
  <tr>
    <td width="282" valign="top">
      <img src="docs/icons/plug.svg" alt="" width="28" height="28"><br>
      <strong>Any model</strong><br>
      OpenAI, OpenRouter, Ollama, LM Studio, or any OpenAI-compatible server.
    </td>
    <td width="282" valign="top">
      <img src="docs/icons/folder-open.svg" alt="" width="28" height="28"><br>
      <strong>Your files</strong><br>
      Reads and edits one folder, and nowhere else. Undo a reply's changes in one click.
    </td>
    <td width="282" valign="top">
      <img src="docs/icons/globe.svg" alt="" width="28" height="28"><br>
      <strong>Research</strong><br>
      Web search, Wikipedia, page reading and diagrams, plus optional images and video.
    </td>
  </tr>
  <tr>
    <td width="282" valign="top">
      <img src="docs/icons/paperclip.svg" alt="" width="28" height="28"><br>
      <strong>Attachments</strong><br>
      PDFs, Word, spreadsheets, code, images and audio.
    </td>
    <td width="282" valign="top">
      <img src="docs/icons/git-branch.svg" alt="" width="28" height="28"><br>
      <strong>Every version</strong><br>
      Retry, edit and fork without losing a message.
    </td>
    <td width="282" valign="top">
      <img src="docs/icons/book-open.svg" alt="" width="28" height="28"><br>
      <strong>Context profiles</strong><br>
      Your notes and instructions, one set per chat.
    </td>
  </tr>
</table>

Replies run in the background, so several chats can work at once. Long chats can be compacted into a summary when the model's window fills up, and MCP servers add more tools.

> **Maintenance mode:** Red Ledger is considered complete as of 1.12.0. No new features are planned, and updates will be rare.

## Getting started

1. **Install.** Grab the installer for your platform from the [Releases](https://github.com/daniella256k/red-ledger/releases) page, or [build from source](#building-from-source).
2. **Add a provider.** Open **Settings**, pick a provider and enter its API key. Local runtimes need no key: Ollama is expected at `http://localhost:11434` and LM Studio at `http://localhost:1234`.
3. **Open a workspace (optional).** In the **Workspace** tab, choose a folder the model is allowed to work in. Each chat remembers its own folder.
4. **Fill in your context (optional).** The **Context** panel on the right holds your system prompt plus notes about you and your organization. They are sent with every message in chats that use that profile.
5. **Start chatting.** Pick a model under the message box and send.

## Android

Red Ledger for Android is the same app with a layout made for phones: the same providers, tools, attachments and context profiles. It needs Android 8 or later on a 64-bit ARM phone.

1. Download `Red-Ledger-Mobile-<version>-arm64.apk` from the [Releases](https://github.com/daniella256k/red-ledger/releases) page on your phone.
2. Open it, and allow your browser or file app to install apps when Android asks.
3. Add a provider in **Settings**, as on the desktop.

To send something from another app, share it to Red Ledger: photos, documents, audio, links and text wait in the message box until you press Send.

What's different on a phone:

- **Chats stay on the phone.** They don't sync with the desktop app. Export and import move single chats.
- **There is no backup.** Android doesn't back up the app's chats, and uninstalling it deletes them.
- **Workspaces are folders inside the app.** You copy files in and share them out.
- **MCP servers need a web address.** Ones that run as a program on your computer can't run on a phone.

Updates install over the app and keep its chats, as long as they come from this Releases page. To build it yourself, see [mobile/README.md](mobile/README.md).

## Building from source

**Requirements:** Node.js 22.12 or newer (24 recommended; Electron 45 bundles Node 24) and npm.

```bash
git clone https://github.com/daniella256k/red-ledger.git
cd red-ledger
npm install
npm run dev
```

Development runs use their own profile folder, `red-ledger-dev`, next to the installed app's, so they never open your real chats. Pass `-- --user-data-dir=<folder>` to use a different one.

### Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Start the app in development mode (Electron + Vite) |
| `npm run build` | Production build into `out/` |
| `npm run check:build` | Check the build in `out/`: every bundle parses and background tasks run (CI runs this after every build) |
| `npm run preview` | Run the production build |
| `npm run typecheck` | TypeScript checks |
| `npm run lint` | ESLint |
| `npm run test` | Run the tests once |
| `npm run test:watch` | Run the tests in watch mode |

### Packaging

```bash
npm run dist:win
npm run dist:mac
npm run dist:linux
```

Each of these builds first, then runs `electron-builder`. Running `npx electron-builder` on its own packages whatever is already in `out/`, which can give you an app with a blank window if `out/renderer` is stale or missing.

## Reference

The sections below cover the details. Click a heading to expand it.

<details>
<summary><strong>Providers</strong></summary>

<br>

- **OpenAI** and **OpenRouter** use their OpenAI-style APIs.
- **Ollama** uses its local endpoints.
- **LM Studio** uses its OpenAI-compatible endpoints (`/v1`), which support tools.
- **Custom (OpenAI-compatible)** takes any base URL up to the `/v1` path. The default is `http://localhost:8080/v1`, llama.cpp's server. The API key is optional and only sent when set.

A reply cut off by the Max Tokens limit shows a warning instead of passing as a complete answer.

Optional request settings (reasoning on or off, usage reporting, prompt caching hints) are dropped one at a time if a server or model rejects them, and the app remembers what each model rejected until it quits. A model that can't switch reasoning off (Claude Sonnet 5.5, Opus 5.5) says so once and keeps prompt caching.

**Prompt caching.** A reply that calls tools resends the whole chat with every request, and providers can serve the part they have already seen from a cache, which is cheaper and faster.

- Through OpenRouter, every request carries the chat's id as `session_id`, so it keeps reaching the same provider's cache, and Anthropic models are asked to cache (`cache_control`, kept 5 minutes).
- OpenAI gets the chat's id as `prompt_cache_key`.
- OpenAI, DeepSeek, Grok, Moonshot and Gemini 2.5+ cache on their own.

Requests always start with the same tools and history so the cached part keeps matching. When the provider reports it, the context meter tooltip and the chat info popover show how much of the last reply's input came from the cache.

</details>

<details>
<summary><strong>Context meter and compacting</strong></summary>

<br>

After each reply, a small bar at the bottom right of the chat fills to show how many tokens the reply's final request used (history, tool results and tool definitions, plus the generated text) against the model's context window. It turns red past 80%. Hover it for the numbers, for example `12.4k of 128k tokens used (10%)`. When the window size is unknown, the bar stays empty and the tooltip shows the count alone. The value is saved with each chat.

- Token counts come from the provider: OpenAI-compatible servers report them through `stream_options.include_usage`, and Ollama through its eval counts. When a server reports nothing, the count is estimated from text length and shown with `~`.
- The window size comes from the provider when it publishes one: OpenRouter and vLLM model listings, the window LM Studio loaded the model with, or Ollama's loaded `num_ctx` (`/api/ps`). OpenAI's API doesn't publish it, so only the token count is shown there.

**Compact.** The Compact button, left of the meter, asks the model for a summary of everything so far: goals, decisions, findings with their sources, files changed, and where the work stands. The summary appears in the chat as a collapsible divider. From then on, each request sends the system prompt, the summary and the messages after it instead of the full history. Earlier messages stay on screen. Compacting again folds the earlier summary into the new one. Editing or retrying a message above the divider starts a branch without it, which sees the full history again.

**Auto-compact** (Settings > Advanced, on by default) compacts a chat right after a reply that used 80% of the model's context window or left fewer than 32k tokens free, whichever comes first. On small windows, at most a quarter of the window is kept free. In practice that's 96k of a 128k window, 205k of 256k, and 800k of 1M.

- It always happens before old tool results start being shortened (at 85%), so the summary sees the whole chat.
- It only runs for models whose window size is known, never after a reply you stopped or one that failed.
- A notice in the chat says when it happened, and it can be stopped like any reply.

</details>

<details>
<summary><strong>Tools</strong></summary>

<br>

The model can call these tools during a conversation, up to 75 calls per turn. It gets check-in nudges at 25, 40 and 50 calls.

| Tool | What it does |
| --- | --- |
| `read_file` | Read a workspace file, a page at a time (any size; binary files are refused) |
| `write_file` | Write or overwrite a workspace file |
| `write_pdf` | Render Markdown and write it as a PDF |
| `append_file` | Append to a workspace file |
| `edit_file` | Find and replace inside a workspace file, once or everywhere |
| `move_file` | Move or rename a file within the workspace (never overwrites) |
| `grep_files` | Search workspace file contents, literal or regex, respecting `.gitignore` |
| `list_files` | List the workspace tree (up to 1,000 entries, top levels first) |
| `calculate` | Work out a math expression exactly instead of guessing |
| `web_search` | Search the web (Tavily or SerpAPI) |
| `org_search` | Web search limited to the Org Site set in Settings |
| `wiki_search` | Search Wikipedia for article summaries |
| `fetch_url` | Fetch and parse a full web page, including its links |
| `draw_svg` | Draw an SVG picture, diagram or chart, with buttons to copy or save it as SVG or PNG. Vision models are shown the result so they can check it |
| `draw_mermaid` | Draw a flowchart, sequence, class, state or ER diagram, gantt chart, pie chart, mindmap or timeline from Mermaid source, rendered offline. Syntax errors go back to the model with the line number so it can fix them |
| `generate_image` | Make or edit a picture with an image model (Nano Banana or GPT Image through OpenRouter, or GPT Image through OpenAI). Off until turned on under Settings > Images and Video |
| `generate_video` | Make a short clip with an OpenRouter video model (FLUX 3.1 Video by default; Veo, Seedance, Wan and others). Off until turned on under Settings > Images and Video, where resolution, quality, length and sound are set. Can start from a picture |

**File safety.** File tools are locked to the chat's workspace folder. Strict mode (Settings) shows a confirmation dialog before each operation; if there is no window to ask in, the answer counts as no, so nothing it guards happens unconfirmed.

**Errors and stopping.** Tool errors go back to the model so it can correct itself instead of breaking the reply. Pressing Stop ends the whole turn at once: no further tool calls or model requests run. A tool that is still working is told to stop (an open confirmation closes unanswered, and an MCP call is cancelled on its server), and its result is recorded as unknown. File changes it made can still be undone.

**Offline Mode** (Settings) hides every tool that reaches the network: web, org and wiki search, `fetch_url`, and HTTP MCP connections.

**Earlier results.** Later turns send the model its earlier tool calls with their full results, so it can rely on what it already read or fetched. The oldest results are shortened only if a chat would overflow the model's known context window, with a note to the model and a notice in the chat.

**Background work.** Heavy jobs run outside the main process. Workspace searches run in a worker thread. Text extraction from PDFs, Word files and spreadsheets, and paging through very large text files, run in a separate utility process, so a parser that crashes on a bad file can't take the app down with it. A job that runs too long (1 minute for a search, 3 for documents) is stopped, and jobs queued behind it start again instead of failing with it.

</details>

<details>
<summary><strong>MCP servers</strong></summary>

<br>

Add stdio or Streamable HTTP servers under **Settings > Connections**. Their tools join the built-in ones as `<server>__<tool>`. If two servers have the same name, the later ones get `-2`, `-3` and so on.

- Click a connected server's tool count to switch individual tools on or off. Switched-off tools are never sent to the model. Tools a server adds later start switched on.
- **View JSON** shows the whole server list in the usual `mcpServers` format, with env and header values hidden until you reveal them. You can edit it and apply it in place.

**Variables.** Server configs can use `${workspaceFolder}`, `${workspaceFolderBasename}`, `${userHome}` and `${env:NAME}` (or `${NAME}`), each with an optional `:-fallback`, in the command, args, env, working folder, URL, headers and OAuth fields. Local commands run in their configured working folder (your home folder by default). Servers that use `${workspaceFolder}` restart when the open workspace changes.

**Sign-in.** Remote servers that need an account show a Sign in button. Red Ledger registers itself with the server's OAuth provider, opens the sign-in page in your browser, and receives the result on a one-time `http://127.0.0.1:<port>/callback` page. Tokens are stored in `mcp-auth.json` next to `settings.json`, encrypted with the OS keychain when available, and refreshed automatically. Providers that require your own OAuth app take a client ID and secret, scope and fixed callback port under "Sign-in options". A server with its own `Authorization` header is never asked to sign in.

</details>

<details>
<summary><strong>Attachments</strong></summary>

<br>

- **Text and code:** any text file (`.py`, `.yaml`, `.json`, `.xml`, `.css`, `Dockerfile` and so on), detected by content, so no renaming is needed.
- **Documents:** text is extracted from PDF and Word (`.doc`, `.docx`) files.
- **Spreadsheets:** Excel (`.xlsx`, `.xlsm`, `.xlsb`, `.xls`), OpenDocument (`.ods`), Apple Numbers and older formats are converted to CSV per sheet, keeping cell ranges, hyperlinks (as Markdown links), formulas and named ranges. `.csv` and `.tsv` attach as they are.
- **Images:** `.png`, `.jpg`/`.jpeg`, `.webp` and `.gif`, for models with vision.
- **Audio:** `.mp3`, `.wav`, `.m4a`, `.aac`, `.ogg`/`.opus`, `.flac` and `.aiff`, for models that take audio, up to 14 MB per chat. Which formats work depends on the model; Ollama takes `.wav` only.
- A model whose server says it can't take images or audio gets a note with the file's name instead.

</details>

<details>
<summary><strong>Data and storage</strong></summary>

<br>

Everything lives in the app's user data folder.

| File | Holds |
| --- | --- |
| `settings.json` | Settings |
| `api-keys.json` | API keys, encrypted with the OS keychain (DPAPI on Windows) |
| `conversations.db` | Chats, messages, images, audio and file history (SQLite, WAL mode) |
| `mcp-auth.json` | MCP sign-in tokens |

**API keys.** Keys are kept out of `settings.json` and stored encrypted in `api-keys.json`. A key entered as `${env:NAME}` (for example `${env:OPENAI_API_KEY}`) is kept as written and read from the environment instead. Without a usable keychain (some Linux setups, including Electron's `basic_text` fallback, which protects nothing), keys stay in `settings.json` and Settings tells you so. Keys from earlier versions move to the right place on first launch. The keychain is tied to your OS account, so a copied profile or portable folder needs its keys entered again.

**Chats.** Messages form a tree: each one records the message it follows, so a retry or edit adds a sibling instead of replacing anything. A chat shows one branch at a time and remembers which. Images and recordings are stored once each, keyed by their SHA-256, and shared by every message and fork that uses them. Text attachments stay inside their message. Each chat also remembers its workspace folder and context profile.

**File history.** Before a reply first changes a workspace file, the file's previous content is saved in `conversations.db` (gzipped, stored once per distinct content; files over 25 MB are skipped). **Undo file changes** on a reply restores those files and deletes files the reply created, after a confirmation that lists each file and warns about any changed since. History is deleted along with its reply or chat. Nothing is written next to your files.

**Storage panel.** Settings > Storage shows the database size, chats sorted by size on disk and the largest images, clips and recordings, with manual Remove, Compact database and Clear caches actions. Nothing is deleted automatically. Deleted chats and images leave free space inside the database until you compact it.

**Schema upgrades.** The database records its schema version. Each upgrade step runs once, and a database from a newer Red Ledger is refused with a message rather than opened. There are no automatic backups, so copy `conversations.db` somewhere safe (with the app closed) before a big upgrade if you want one.

**Upgrading to 1.12.** The first launch of 1.12 updates the database, and 1.11 can't open it afterwards. Nothing in your chats changes. Copy `conversations.db` first if you might go back.

**Upgrading from 1.7.** The first launch of 1.8 converts the database in place, once (a few seconds for a large history): images move into the image store and every existing chat becomes a single branch. This can't be undone, and 1.7 can't read the converted database, so make a copy first if you might go back.

</details>

<details>
<summary><strong>Portable mode</strong></summary>

<br>

Put a `settings.json` file in the `resources/` folder next to the executable. For the single-file Windows portable `.exe`, create a `resources/` folder beside it. When that file is found, Red Ledger keeps settings and the database there instead of in the OS user data folder, which is handy for running from a USB drive. Context profiles still live in the OS user data folder.

</details>

<details>
<summary><strong>Project layout</strong></summary>

<br>

```text
red-ledger/
|-- electron/
|   |-- main.ts                      # App lifecycle + IPC wiring
|   |-- preload.ts                   # Exposes window.redLedger
|   |-- ipc/                         # Typed IPC contract (contract.ts) + thin handlers
|   |-- services/                    # Core domain services
|   |   |-- AttachmentService.ts     # Attachment parsing (text, images, documents)
|   |   |-- ChatTransferService.ts   # Chat import/export (Markdown, XML)
|   |   |-- ContextService.ts        # Context profiles + system prompt assembly
|   |   |-- ConversationService.ts   # SQLite chats, message tree, image store, full-text search
|   |   |-- DocumentTextService.ts   # PDF/Word/spreadsheet text extraction dispatch
|   |   |-- LlmService.ts            # Streaming, tool loop, context usage
|   |   |-- TurnService.ts           # Runs each chat turn (reply or compaction) and saves it as it streams
|   |   |-- McpService.ts            # MCP connections; registers <server>__<tool> tools
|   |   |-- PdfAttachmentService.ts
|   |   |-- PdfRenderService.ts      # Markdown -> PDF for write_pdf
|   |   |-- SearchService.ts         # Web/wiki search + fetch_url
|   |   |-- SettingsService.ts
|   |   |-- SpreadsheetAttachmentService.ts
|   |   |-- StorageService.ts        # Database/cache sizes, compact, clear caches
|   |   |-- WordAttachmentService.ts
|   |   |-- WorkspaceService.ts      # Jailed file operations
|   |   |-- pathJail.ts
|   |   `-- gitignore.ts
|   `-- lib/
|       |-- providers/               # openai/openrouter/ollama/lmstudio/custom
|       `-- tools/                   # tool registry, executor, arg validation
|-- src/
|   |-- components/                  # Chat, Context, Editor, FileTree, Sidebar, ui
|   |-- hooks/
|   |-- lib/
|   |-- store/                       # Zustand stores
|   |-- styles/
|   `-- types/
|-- contexts/                        # Bundled prompt seeds
|-- mobile/                          # Android app, built from the code above
|-- build/                           # App icons
|-- docs/                            # README images
|-- electron.vite.config.ts
`-- package.json
```

</details>

## License

[MIT](LICENSE)
