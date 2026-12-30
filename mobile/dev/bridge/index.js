// Stands in for the plugin's native bridge on a PC: messages go to the parent process.
const { EventEmitter } = require('node:events')
const channel = new EventEmitter()
channel.post = (event, text) => {
  // Same limit the phone has: only plain ASCII survives the native layer unharmed.
  if (/[^\x00-\x7e]/.test(text)) throw new Error('Non-ASCII text on the bridge')
  process.send({ event, text })
}
process.on('message', ({ event, text }) => channel.emit(event, text))
// Ends with the process that started it, as the phone's Node ends with the app.
process.on('disconnect', () => process.exit())
const app = new EventEmitter()
app.datadir = () => process.env.RL_DEV_DATA
module.exports = { app, channel }
