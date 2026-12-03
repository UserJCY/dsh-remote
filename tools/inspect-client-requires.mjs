import fs from 'node:fs'

const text = fs.readFileSync('plugin/client.js', 'utf8')
const requires = [...text.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((match) => match[1])
console.log('requires:', JSON.stringify([...new Set(requires)]))
console.log('mtime:', fs.statSync('plugin/client.js').mtime.toISOString())
console.log('length:', text.length)
const loadMatch = /window\.__ModuleLoader__\.load\(\{([\s\S]{0,200})/.exec(text)
console.log('load head:', loadMatch === null ? 'not found' : loadMatch[1].replace(/\s+/g, ' ').slice(0, 160))
console.log('module id line:', /id:\s*['"]([^'"]+)['"]/.exec(text)?.[1] ?? 'missing')
