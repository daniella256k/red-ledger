// Stops a release whose tag doesn't match the version in both apps.
// A trial tag may add to the version: v1.12.0-rc.1 fits 1.12.0.
import { readFileSync } from 'node:fs'

const tag = process.argv[2] ?? ''
const versions = ['package.json', 'mobile/package.json'].map((file) => [file, JSON.parse(readFileSync(file, 'utf8')).version])
const wrong = versions.filter(([, version]) => tag !== `v${version}` && !tag.startsWith(`v${version}-`))
for (const [file, version] of wrong) console.error(`The tag is ${tag || 'missing'}, but ${file} says ${version}.`)
if (wrong.length > 0) process.exit(1)
console.log(`${tag} fits both apps' version, ${versions[0][1]}.`)
