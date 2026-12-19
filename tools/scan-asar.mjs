/**
 * Grep the client bundles inside the installed DSH NEXT `app.asar`.
 *
 * The Web GUI ships one classic-script bundle per `dsh.client` package
 * (`node_modules/@deepseek-ai/<pkg>/lib/client.js`). Finding a Chinese label,
 * a service name, or a protocol field across those bundles is the fastest way
 * to learn how the desktop UI uses a Host value before mirroring it on the
 * phone.
 *
 * Usage:
 *   node tools/scan-asar.mjs "<needle>" ["<needle>" ...]
 *
 * Each hit prints the bundle path, the needle, and up to ~280 characters of
 * surrounding bundle text (newlines folded to spaces). The needle is matched
 * case-sensitively; pass several needles to scan once.
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_ASAR = (() => {
  if (process.env.DSH_ASAR) return process.env.DSH_ASAR
  const candidates = [
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DSH NEXT', 'resources', 'app.asar'),
  ]
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0]
})()

/**
 * Read the ASAR header and return the entry tree plus the data offset.
 * @param {string} asarPath absolute archive path.
 * @returns {{ tree: any, dataOffset: number }} header tree and file data start.
 */
function readAsarHeader(asarPath = DEFAULT_ASAR) {
  const fd = fs.openSync(asarPath, 'r')
  try {
    const buffer = Buffer.alloc(16)
    fs.readSync(fd, buffer, 0, 16, 0)
    const pickleSize = buffer.readUInt32LE(4)
    const jsonSize = buffer.readUInt32LE(12)
    const jsonBuffer = Buffer.alloc(jsonSize)
    fs.readSync(fd, jsonBuffer, 0, jsonSize, 16)
    return { tree: JSON.parse(jsonBuffer.toString('utf8')), dataOffset: 8 + pickleSize }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Flatten the header tree into file entries.
 * @param {any} node current node.
 * @param {string} prefix path prefix.
 * @param {{ path: string, size: number, offset: number }[]} out collected files.
 * @returns {void}
 */
function flatten(node, prefix, out) {
  if (node?.files === undefined) return
  for (const [name, child] of Object.entries(node.files)) {
    const childPath = prefix === '' ? name : `${prefix}/${name}`
    if (child?.files !== undefined) flatten(child, childPath, out)
    else if (child?.size !== undefined) out.push({ path: childPath, size: child.size, offset: child.offset })
  }
}

const needles = process.argv.slice(2).filter((value) => value !== '')
if (needles.length === 0) {
  console.error('usage: node tools/scan-asar.mjs "<needle>" ["<needle>" ...]')
  process.exit(2)
}
const { tree, dataOffset } = readAsarHeader()
const files = []
flatten(tree, '', files)
const bundles = files.filter((file) => /\/lib\/client\.js$/.test(file.path))
const fd = fs.openSync(DEFAULT_ASAR, 'r')
let hits = 0
try {
  for (const bundle of bundles) {
    const buffer = Buffer.alloc(bundle.size)
    fs.readSync(fd, buffer, 0, bundle.size, dataOffset + Number(bundle.offset))
    // DeepSeek Harness 0.3 client bundles are UTF-16LE; legacy ones are UTF-8.
    const utf16 = (buffer[0] === 0xff && buffer[1] === 0xfe) || buffer.subarray(0, Math.min(64, buffer.length)).includes(0)
    const text = buffer.toString(utf16 ? 'utf16le' : 'utf8')
    for (const needle of needles) {
      let index = text.indexOf(needle)
      while (index !== -1) {
        hits += 1
        const start = Math.max(0, index - 120)
        const end = Math.min(text.length, index + needle.length + 160)
        console.log(`### ${bundle.path} :: ${needle}`)
        console.log(text.slice(start, end).replace(/\s+/g, ' '))
        console.log('')
        index = text.indexOf(needle, index + needle.length)
      }
    }
  }
} finally {
  fs.closeSync(fd)
}
console.log(`SCANNED ${bundles.length} client bundles, HITS ${hits}`)
