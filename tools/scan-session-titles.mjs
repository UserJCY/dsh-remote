import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const root = path.join(os.homedir(), '.dsh', 'sessions')
const needle = process.argv[2] ?? '设计agent'
const workspaceFilter = process.argv[3] ?? ''

for (const workspace of fs.readdirSync(root)) {
  if (workspaceFilter !== '' && !workspace.includes(workspaceFilter)) continue
  const workspaceDir = path.join(root, workspace)
  if (!fs.statSync(workspaceDir).isDirectory()) continue
  for (const session of fs.readdirSync(workspaceDir)) {
    const sessionDir = path.join(workspaceDir, session)
    let stat
    try {
      stat = fs.statSync(sessionDir)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    for (const file of fs.readdirSync(sessionDir)) {
      if (!file.endsWith('.zstd')) continue
      const full = path.join(sessionDir, file)
      let text
      try {
        text = zlib.zstdDecompressSync(fs.readFileSync(full)).toString('utf8')
      } catch {
        continue
      }
      const lines = text.split('\n')
      let title = ''
      let header = ''
      for (const line of lines.slice(0, 40)) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        if (header === '') header = trimmed.slice(0, 200)
        if (title === '') {
          try {
            const record = JSON.parse(trimmed)
            const candidate = record.title ?? record.meta?.title ?? record.session?.title
            if (typeof candidate === 'string' && candidate !== '') title = candidate
          } catch {
            // ignore
          }
        }
      }
      const hit = text.includes(needle)
      if (hit) {
        let context = ''
        const index = text.indexOf(needle)
        if (index >= 0) context = text.slice(Math.max(0, index - 120), index + 120).replace(/\s+/g, ' ')
        console.log(`HIT workspace=${workspace} session=${session} title=${JSON.stringify(title)} context=${context}`)
      } else if (process.env.SHOW_ALL === '1') {
        console.log(`--- workspace=${workspace} session=${session} title=${JSON.stringify(title)} size=${stat.size}`)
      }
    }
  }
}
