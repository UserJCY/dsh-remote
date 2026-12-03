import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'

const needle = process.argv[2] ?? '设计'
const workspaceFilter = process.argv[3] ?? 'Thomemoria'
const root = path.join(os.homedir(), '.dsh', 'sessions')

/**
 * Decompress a possibly multi-frame zstd file.
 * @param {Buffer} buffer raw file bytes.
 * @returns {string} concatenated UTF-8 text of all frames.
 */
function decompressAllFrames(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const offsets = []
  let index = buffer.indexOf(magic)
  while (index >= 0) {
    offsets.push(index)
    index = buffer.indexOf(magic, index + 4)
  }
  if (offsets.length === 0) throw new Error('no zstd frame')
  let text = ''
  for (let position = 0; position < offsets.length; position += 1) {
    const start = offsets[position]
    const end = position + 1 < offsets.length ? offsets[position + 1] : buffer.length
    try {
      text += zlib.zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
    } catch {
      // skip broken frame
    }
  }
  return text
}

for (const workspace of fs.readdirSync(root)) {
  if (workspaceFilter !== '' && !workspace.includes(workspaceFilter)) continue
  const workspaceDir = path.join(root, workspace)
  if (!fs.statSync(workspaceDir).isDirectory()) continue
  for (const session of fs.readdirSync(workspaceDir)) {
    const sessionDir = path.join(workspaceDir, session)
    if (!fs.statSync(sessionDir).isDirectory()) continue
    for (const file of fs.readdirSync(sessionDir)) {
      if (!file.endsWith('.zstd')) continue
      let text
      try {
        text = decompressAllFrames(fs.readFileSync(path.join(sessionDir, file)))
      } catch {
        console.log(`ERR ${workspace}/${session} ${file}`)
        continue
      }
      const titles = [...text.matchAll(/"title":"([^"]{1,60})"/g)].map((match) => match[1]).slice(-6)
      const hit = text.includes(needle)
      console.log(`== ${session} len=${text.length} titles=${JSON.stringify(titles)} hit=${hit}`)
      if (hit) {
        let index = text.indexOf(needle)
        console.log('   ctx:', text.slice(Math.max(0, index - 120), index + 120).replace(/\s+/g, ' '))
      }
    }
  }
}
