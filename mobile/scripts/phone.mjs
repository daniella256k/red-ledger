// The ONLY way this project talks to a phone. Everything it can do is listed
// in COMMANDS below, and all of it is about one app: com.redledger.prototype.
//
// It does not (and has no command to) take screenshots, tap, swipe or type,
// open or change other apps, read files, notifications or settings outside
// the app, use root, reboot, or wipe anything. If Android refuses a step it
// stops and says so.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT } from './config.mjs'

const APP = 'com.redledger.prototype'
/** Galaxy S21 Ultra: SM-G998 followed by a letter for the region. */
const MODEL = /^SM-G998[A-Z0-9]*$/
const ADB = join(process.env.LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools', 'adb.exe')
const APK = resolve(ROOT, 'android/app/build/outputs/apk/debug/app-debug.apk')
const FAKE_AI_PORT = 8099
const PAGE_PORT = 9333

function adb(args, options = {}) {
  return execFileSync(ADB, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
}

function stop(message) {
  console.error(message)
  process.exit(1)
}

/** The one connected device, only if it is an S21 Ultra that has allowed this PC. */
function phone() {
  const devices = adb(['devices']).split('\n').slice(1).map((line) => line.trim().split(/\s+/)).filter((parts) => parts.length >= 2)
  if (devices.length !== 1) stop(`Expected exactly one phone, found ${devices.length}. Nothing was done.`)
  const [serial, state] = devices[0]
  if (state === 'unauthorized') stop('The phone has not allowed this PC yet. Answer the prompt on its screen, then try again.')
  if (state !== 'device') stop(`The phone is "${state}". Nothing was done.`)
  const model = adb(['-s', serial, 'shell', 'getprop', 'ro.product.model']).trim()
  if (!MODEL.test(model)) stop(`This is a ${model}, not an S21 Ultra. Nothing was done.`)
  return serial
}

const on = (serial, ...args) => adb(['-s', serial, ...args])
const pid = (serial) => {
  const result = spawnSync(ADB, ['-s', serial, 'shell', 'pidof', APP], { encoding: 'utf8' })
  return result.stdout.trim().split(/\s+/)[0] || null
}

const COMMANDS = {
  check: ['Checks that the connected phone is the S21 Ultra', (serial) => {
    console.log(`S21 Ultra connected. Android ${on(serial, 'shell', 'getprop', 'ro.build.version.release').trim()}`)
  }],
  install: ['Installs or updates the prototype app, keeping its data', (serial) => {
    if (!existsSync(APK)) stop('The app is not built yet.')
    console.log(on(serial, 'install', '-r', APK).trim())
  }],
  start: ['Opens the prototype app', (serial) => {
    console.log(on(serial, 'shell', 'am', 'start', '-n', `${APP}/com.redledger.app.MainActivity`).trim())
  }],
  stop: ['Closes the prototype app', (serial) => {
    on(serial, 'shell', 'am', 'force-stop', APP)
    console.log('Closed')
  }],
  running: ['Says whether the prototype app is running', (serial) => {
    console.log(pid(serial) ? 'Running' : 'Not running')
  }],
  log: ["Shows the prototype app's own system log lines, no other app's", (serial) => {
    const id = pid(serial)
    if (!id) stop('The app is not running, so it has no log to show.')
    console.log(on(serial, 'logcat', '-d', '--pid', id, '-t', '400'))
  }],
  'app-log': ["Shows the prototype app's own log file", (serial) => {
    console.log(on(serial, 'shell', 'run-as', APP, 'tail', '-n', '200', 'files/profile/app.log'))
  }],
  'link-ai': ['Lets the app reach the pretend AI server on this PC over the USB cable', (serial) => {
    on(serial, 'reverse', `tcp:${FAKE_AI_PORT}`, `tcp:${FAKE_AI_PORT}`)
    console.log(`Linked port ${FAKE_AI_PORT}`)
  }],
  'link-page': ["Lets this PC inspect the prototype app's own page", (serial) => {
    const id = pid(serial)
    if (!id) stop('The app is not running.')
    on(serial, 'forward', `tcp:${PAGE_PORT}`, `localabstract:webview_devtools_remote_${id}`)
    console.log(`Linked port ${PAGE_PORT}`)
  }],
  unlink: ['Removes both USB links', (serial) => {
    spawnSync(ADB, ['-s', serial, 'reverse', '--remove', `tcp:${FAKE_AI_PORT}`])
    spawnSync(ADB, ['-s', serial, 'forward', '--remove', `tcp:${PAGE_PORT}`])
    console.log('Unlinked')
  }],
  done: ['Shuts down the PC side of the USB connection', null]
}

const [name, ...extra] = process.argv.slice(2)
const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : null
if (!command || extra.length > 0) {
  console.log('Usage: node scripts/phone.mjs <command>\n')
  for (const [key, [help]] of Object.entries(COMMANDS)) console.log(`  ${key.padEnd(10)} ${help}`)
  process.exit(command ? 1 : name ? 1 : 0)
}
try {
  if (name === 'done') {
    adb(['kill-server'])
    console.log('Disconnected')
  } else {
    command[1](phone())
  }
} catch (err) {
  stop(`Stopped: ${String(err.stderr || err.message).trim()}`)
}
