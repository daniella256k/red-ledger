Red Ledger is now on Android, as a mobile-sized surprise. This is also the last planned feature release: Red Ledger goes into maintenance mode from here.

**Before you update:** 1.12 updates your chat database the first time it opens, and 1.11 can't open it afterwards. If you might go back, close the app and copy `conversations.db` somewhere safe first.

Changelog:
- Android app: the same chats, tools and context profiles, with a layout made for phones
- share photos, files, links and text to Red Ledger from other Android apps
- on Android, attach from your photos, the camera or files; HEIC and very large photos are converted to fit
- audio attachments, for models that take audio
- new message box: full-width text, with the controls in one row underneath
- you can type your next message while a reply is still running
- attached photos show as pictures, and editing a message has a wider box
- new model picker: favorites and recent models first, then every model by maker
- messages that fail to send go back in the box, attachments included
- errors partway through a reply are shown, and long rate-limit waits say so
- undo no longer deletes files that were moved or renamed
- compacting refuses a summary that was cut off
- large web pages no longer freeze the app
- file edits work with Windows line endings, and refuse text that matches in more than one place
- the edit tool is easier for models: errors show what's wrong and where, small differences in quotes or spaces are forgiven, and it can replace every match
- Strict Mode shows what an edit changes before you allow it
- `.gitignore` rules match git more closely
- replies can't draw over the app
- API keys and MCP sign-ins use Electron's newer encryption methods; saved ones carry over
- Electron 45 and security updates

**Android:** download `Red-Ledger-Mobile-1.12.0-arm64.apk` on your phone, open it, and allow the install when Android asks. It needs Android 8 or later on a 64-bit ARM phone. Chats stay on the phone: they don't sync with the desktop app, and uninstalling deletes them. MCP servers need a web address.

`SHA256SUMS.txt` lists the checksum of every file.
