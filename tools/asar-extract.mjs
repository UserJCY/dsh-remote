/**
 * Minimal Electron ASAR reader: list or extract files from app.asar without
 * any dependency (the format is a JSON header plus concatenated file data).
 *
 * Usage:
 *   node tools/asar-extract.mjs list <pattern>
 *   node tools/asar-extract.mjs read <asarPath> <outFile>
 *
 * Defaults to the installed DSH NEXT app.asar.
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
 * Read the asar header and return the entry tree plus the data offset.
 * @param {string} asarPath absolute path to app.asar.
 * @returns {{ tree: any, dataOffset: number }} header tree and data start.
 */
export function readAsarHeader(asarPath = DEFAULT_ASAR) {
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
 * Flatten the asar tree into relative file paths.
 * @param {any} node current node.
 * @param {string} prefix path prefix.
 * @param {string[]} out collected paths.
 * @returns {void}
 */
function flatten(node, prefix, out) {
  if (node?.files === undefined) return
  for (const [name, child] of Object.entries(node.files)) {
    const childPath = prefix === '' ? name : `${prefix}/${name}`
    if (child?.files !== undefined) flatten(child, childPath, out)
    else if (child?.link !== undefined) out.push(`${childPath} -> ${child.link}`)
    else out.push(childPath)
  }
}

/**
 * Find one entry by relative path.
 * @param {any} tree asar tree.
 * @param {string} relative path with forward slashes.
 * @returns {{ size: number, offset: number, unpacked?: boolean } | undefined} entry.
 */
function lookup(tree, relative) {
  let node = tree
  for (const part of relative.split('/')) {
    if (node?.files === undefined) return undefined
    node = node.files[part]
    if (node === undefined) return undefined
  }
  return node?.files === undefined ? node : undefined
}

/**
 * Extract one file from the asar to an output path.
 * @param {string} relative asar-relative path.
 * @param {string} outFile destination file.
 * @param {string} [asarPath] asar archive path.
 * @returns {boolean} whether the file was extracted.
 */
export function extractFile(relative, outFile, asarPath = DEFAULT_ASAR) {
  const { tree, dataOffset } = readAsarHeader(asarPath)
  const entry = lookup(tree, relative)
  if (entry === undefined) return false
  if (entry.unpacked === true) {
    const unpacked = path.join(path.dirname(asarPath), 'app.asar.unpacked', ...relative.split('/'))
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.copyFileSync(unpacked, outFile)
    return true
  }
  const fd = fs.openSync(asarPath, 'r')
  try {
    const buffer = Buffer.alloc(entry.size)
    fs.readSync(fd, buffer, 0, entry.size, dataOffset + Number(entry.offset))
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, buffer)
  } finally {
    fs.closeSync(fd)
  }
  return true
}

const [, , command, ...rest] = process.argv
if (command === 'list') {
  const pattern = (rest[0] ?? '').toLowerCase()
  const { tree } = readAsarHeader()
  const all = []
  flatten(tree, '', all)
  const matches = all.filter((entry) => entry.toLowerCase().includes(pattern))
  console.log(matches.slice(0, 400).join('\n'))
  console.log(`\n${matches.length} matches (showing up to 400)`) 
} else if (command === 'read') {
  const relative = rest[0]
  const outFile = rest[1]
  if (relative === undefined || outFile === undefined) {
    console.error('usage: node tools/asar-extract.mjs read <asar-relative-path> <outFile>')
    process.exit(2)
  }
  const ok = extractFile(relative, outFile)
  console.log(ok ? `extracted ${relative} -> ${outFile}` : `not found: ${relative}`)
  if (!ok) process.exit(1)
} else {
  console.error('usage: node tools/asar-extract.mjs list <pattern> | read <path> <outFile>')
  process.exit(2)
}
