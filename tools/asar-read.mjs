/**
 * Read one file from the installed DSH NEXT `app.asar` and print it to stdout.
 * Dependency-free (plain `node:fs` + the ASAR header format), so it also works
 * when the archive is the only copy of a package.
 *
 * Usage:
 *   node tools/asar-read.mjs <package> <archive-relative file>
 *   node tools/asar-read.mjs dsh-commands lib/typert.host.js > out.txt
 *
 * `<package>` is a `@deepseek-ai/dsh-*` package name; the second argument is a
 * path relative to that package (`lib/index.js`, `locale/zh.json`, ...).
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_ASAR = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DSH NEXT', 'resources', 'app.asar')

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
 * Resolve one archive-relative path in the header tree.
 * @param {any} tree header tree.
 * @param {string} relative path with forward slashes.
 * @returns {{ size: number, offset: number } | undefined} file entry.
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

const [, , packageName, relativePath] = process.argv
if (packageName === undefined || relativePath === undefined) {
  console.error('usage: node tools/asar-read.mjs <@deepseek-ai/dsh-package-or-dir> <relative-file>')
  process.exit(2)
}
const prefix = packageName.startsWith('node_modules/') ? packageName : `node_modules/@deepseek-ai/${packageName}`
const target = `${prefix}/${relativePath.replace(/^\/+/, '')}`
const { tree, dataOffset } = readAsarHeader()
const entry = lookup(tree, target)
if (entry === undefined) {
  console.error(`not found in app.asar: ${target}`)
  process.exit(1)
}
const fd = fs.openSync(DEFAULT_ASAR, 'r')
try {
  const buffer = Buffer.alloc(entry.size)
  fs.readSync(fd, buffer, 0, entry.size, dataOffset + Number(entry.offset))
  process.stdout.write(buffer)
} finally {
  fs.closeSync(fd)
}
