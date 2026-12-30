// Runs Gradle on the Android project, e.g. node scripts/gradle.mjs :app:assembleDebug
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT } from './config.mjs'

const windows = process.platform === 'win32'
const project = resolve(ROOT, 'android')
const env = { ...process.env }
if (windows) {
  // Android Studio's Java, whatever else is installed, with Gradle's downloads kept inside this folder.
  const java = 'C:\\Program Files\\Android\\Android Studio\\jbr'
  if (existsSync(java)) env.JAVA_HOME = java
  env.GRADLE_USER_HOME = resolve(ROOT, '.gradle-home')
}
// Node only starts a .bat through a shell, which then needs the quotes itself.
const quote = (text) => (windows ? `"${text}"` : text)
const { status, error } = spawnSync(
  windows ? quote(join(project, 'gradlew.bat')) : 'sh',
  [...(windows ? [] : [join(project, 'gradlew')]), '-p', quote(project), '--console=plain', ...process.argv.slice(2)],
  { env, stdio: 'inherit', shell: windows }
)
if (error) throw error
process.exit(status ?? 1)
