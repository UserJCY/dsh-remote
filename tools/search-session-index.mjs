import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const needle = process.argv[2] ?? '设计'
const files = [
  path.join(os.homedir(), '.dsh', 'storages', 'session_projcache.json'),
  path.join(os.homedir(), '.dsh', 'storages', 'workspace.json'),
  path.join(os.homedir(), '.dsh', 'storages', 'schedule.json'),
]

for (const file of files) {
  if (!fs.existsSync(file)) {
    console.log(`missing ${file}`)
    continue
  }
  const text = fs.readFileSync(file, 'utf8')
  console.log(`== ${file} len=${text.length} needleIncluded=${text.includes(needle)}`)
  if (text.includes(needle)) {
    let index = -1
    let count = 0
    while ((index = text.indexOf(needle, index + 1)) >= 0 && count < 8) {
      count += 1
      console.log(text.slice(Math.max(0, index - 160), index + 160).replace(/\s+/g, ' '))
    }
  }
}
