#!/usr/bin/env node
/**
 * dsh-remote gateway self-test.
 *
 * Two modes:
 * - `node tools/host-selftest.mjs` — end-to-end against a running gateway
 *   (default http://127.0.0.1:8765, token read from ~/.dsh/dsh-remote/state.json).
 * - `node tools/host-selftest.mjs --offline` — pure-module checks (transcript
 *   fold, leakage filter, streaming accumulator, interaction answerers, upload
 *   store) with no DSH.
 *
 * Options: `--base <url>`, `--token <token>`, `--write` (also create a real
 * session, send one prompt and clean it up), `--offline`, `--timeout <ms>`,
 * `--soak-sse [seconds]` (hold one real SSE stream for a long-run stability
 * check; default 160s; does not run the other suites).
 * Exit code 0 = every check passed.
 */
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
void HERE

/** CRT table used by the generated PNG fixture. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

/**
 * CRC-32 for the PNG fixture chunks.
 * @param {Buffer} buffer bytes.
 * @returns {number} unsigned CRC.
 */
function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Build one valid RGBA PNG that DSH's image decoder accepts.
 * @param {number} width pixel width.
 * @param {number} height pixel height.
 * @returns {Buffer} PNG bytes.
 */
function makePng(width, height) {
  /**
   * Encode one PNG chunk.
   * @param {string} type chunk type.
   * @param {Buffer} data chunk payload.
   * @returns {Buffer} encoded chunk.
   */
  const chunk = (type, data) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length, 0)
    const typeBuffer = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
    return Buffer.concat([length, typeBuffer, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc(height * (1 + width * 4))
  for (let row = 0; row < height; row += 1) {
    const offset = row * (1 + width * 4)
    raw[offset] = 0
    for (let column = 0; column < width; column += 1) {
      const pixel = offset + 1 + column * 4
      raw[pixel] = (row * 32) % 256
      raw[pixel + 1] = (column * 32) % 256
      raw[pixel + 2] = 128
      raw[pixel + 3] = 255
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Malformed image bytes (bad PNG CRC) used by the rejection check. */
const BROKEN_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAKCAYAAAAFwYYeAAAAFUlEQVR4nGP8z8DAwMDAwMDAwMDAAAAFBAIBZ0Z7XwAAAABJRU5ErkJggg==',
  'base64',
)

/** Parsed command line. */
const argv = process.argv.slice(2)
/**
 * Read one `--name value` option.
 * @param {string} name option name.
 * @returns {string | undefined} value.
 */
function option(name) {
  const index = argv.indexOf(`--${name}`)
  if (index === -1) return undefined
  const value = argv[index + 1]
  return value !== undefined && value.startsWith('--') === false ? value : ''
}
const BASE = (option('base') ?? 'http://127.0.0.1:8765').replace(/\/$/, '')
const WRITE = argv.includes('--write')
const OFFLINE = argv.includes('--offline')
const TIMEOUT_MS = Number(option('timeout') ?? 20_000)
/**
 * Optional `--soak-sse [seconds]` long-run SSE hold (default 160s).
 * @returns {number} hold seconds; 0 = disabled.
 */
function soakSseSeconds() {
  const inline = argv.find((arg) => arg.startsWith('--soak-sse='))
  if (inline !== undefined) return Math.max(1, Math.floor(Number(inline.slice('--soak-sse='.length)) || 160))
  if (argv.includes('--soak-sse')) {
    const raw = option('soak-sse')
    return Math.max(1, Math.floor(Number(raw === undefined || raw === '' ? 160 : raw) || 160))
  }
  return 0
}
const SOAK_SSE_SECONDS = soakSseSeconds()

/** @type {{name: string, ok: boolean, detail: string}[]} */
const results = []
let currentGroup = 'general'

/**
 * Start a named group of checks.
 * @param {string} name group title.
 * @returns {void}
 */
function group(name) {
  currentGroup = name
  console.log(`\n== ${name} ==`)
}

/**
 * Record one passing check.
 * @param {string} name check name.
 * @param {string} [detail] human readable evidence.
 * @returns {void}
 */
function pass(name, detail = '') {
  results.push({ name: `${currentGroup}: ${name}`, ok: true, detail })
  console.log(`  PASS  ${name}${detail === '' ? '' : ` — ${detail}`}`)
}

/**
 * Record one failing check.
 * @param {string} name check name.
 * @param {unknown} error failure.
 * @returns {void}
 */
function fail(name, error) {
  const message = error instanceof Error ? error.message : String(error)
  results.push({ name: `${currentGroup}: ${name}`, ok: false, detail: message })
  console.log(`  FAIL  ${name} — ${message}`)
}

/**
 * Run one async check, capturing failures.
 * @param {string} name check name.
 * @param {() => Promise<string | void>} body check body returning optional evidence.
 * @returns {Promise<void>} resolves after the check.
 */
async function check(name, body) {
  try {
    const detail = await body()
    pass(name, typeof detail === 'string' ? detail : '')
  } catch (error) {
    fail(name, error)
  }
}

/**
 * Read the gateway pairing token from the plugin state file.
 * @returns {string | undefined} token.
 */
function readToken() {
  const explicit = option('token') ?? process.env.DSH_REMOTE_TOKEN
  if (typeof explicit === 'string' && explicit !== '') return explicit
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'dsh-remote', 'state.json'), 'utf8'))
    return typeof parsed.token === 'string' ? parsed.token : undefined
  } catch {
    return undefined
  }
}

const TOKEN = readToken()

/**
 * One HTTP request against the gateway.
 * @param {string} method HTTP method.
 * @param {string} pathname path including query.
 * @param {{token?: string, body?: unknown, raw?: Buffer, headers?: Record<string, string>}} [options] request options.
 * @returns {Promise<{status: number, headers: Headers, json: any, buffer: Buffer}>} response.
 */
async function request(method, pathname, options = {}) {
  const url = pathname.startsWith('http') ? pathname : `${BASE}${pathname}`
  const headers = { ...(options.headers ?? {}) }
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`
  let body
  if (options.raw !== undefined) {
    body = options.raw
    headers['content-type'] = headers['content-type'] ?? 'application/octet-stream'
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body)
    headers['content-type'] = 'application/json'
  }
  const response = await fetch(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const buffer = Buffer.from(await response.arrayBuffer())
  let json
  try {
    json = JSON.parse(buffer.toString('utf8'))
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, json, buffer }
}

/**
 * Tiny SSE client for the integration checks.
 */
class SseClient {
  /**
   * @param {string} pathname connect path.
   * @param {string} token pairing token.
   */
  constructor(pathname, token) {
    this.events = []
    this.controller = new AbortController()
    this.ready = this.connect(pathname, token)
  }

  /**
   * Open the stream and start parsing frames.
   * @param {string} pathname connect path.
   * @param {string} token pairing token.
   * @returns {Promise<void>} resolves once the response headers arrived.
   */
  async connect(pathname, token) {
    const response = await fetch(`${BASE}${pathname}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: this.controller.signal,
    })
    assert.equal(response.status, 200, `SSE status ${response.status}`)
    assert.match(String(response.headers.get('content-type')), /text\/event-stream/)
    this.reader = response.body.getReader()
    this.pump()
  }

  /** Read and decode frames forever. @returns {Promise<void>} resolves when the stream ends. */
  async pump() {
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { value, done } = await this.reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        for (;;) {
          const split = buffer.indexOf('\n\n')
          if (split === -1) break
          const frame = buffer.slice(0, split)
          buffer = buffer.slice(split + 2)
          const event = { event: 'message', data: '' }
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event.event = line.slice(6).trim()
            else if (line.startsWith('data:')) event.data += line.slice(5).trim()
          }
          try {
            event.json = event.data === '' ? undefined : JSON.parse(event.data)
          } catch {
            event.json = undefined
          }
          this.events.push(event)
        }
      }
    } catch {
      // Aborted streams end here; that is the caller's cleanup path.
    }
  }

  /**
   * Wait for one event matching a predicate.
   * @param {(event: object) => boolean} predicate matcher.
   * @param {number} timeoutMs wait budget.
   * @returns {Promise<object>} matched event.
   */
  async waitFor(predicate, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const found = this.events.find(predicate)
      if (found !== undefined) return found
      if (Date.now() > deadline) {
        throw new Error(`timeout waiting for SSE event (saw: ${this.events.map((event) => event.event).join(',') || 'nothing'})`)
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  /** Close the stream. @returns {void} */
  close() {
    this.controller.abort()
  }
}

/** Status vocabulary from PROTOCOL §2.1. */
const SESSION_STATUS = new Set(['idle', 'running', 'waiting_approval', 'waiting_question', 'error'])

/** Block vocabulary from PROTOCOL §6. */
const BLOCK_TYPES = new Set(['text', 'reasoning', 'image', 'file', 'tool', 'notice'])

/**
 * Validate one protocol MessageItem.
 * @param {object} item candidate item.
 * @param {number} [index] item position for the message.
 * @returns {void}
 */
function assertMessageItem(item, index = 0) {
  assert.equal(typeof item.id, 'string', `item[${index}].id`)
  assert.equal(typeof item.seq, 'number', `item[${index}].seq`)
  assert.ok(['user', 'assistant', 'system'].includes(item.role), `item[${index}].role ${String(item.role)}`)
  assert.equal(typeof item.at, 'number', `item[${index}].at`)
  assert.ok(['complete', 'streaming', 'error', 'cancelled'].includes(item.status), `item[${index}].status`)
  assert.ok(Array.isArray(item.blocks), `item[${index}].blocks`)
  for (const block of item.blocks) {
    assert.ok(BLOCK_TYPES.has(block.type), `item[${index}] unknown block type ${String(block.type)}`)
    if (block.type === 'tool') {
      assert.equal(typeof block.callId, 'string')
      assert.equal(typeof block.name, 'string')
      assert.ok(['running', 'ok', 'error', 'denied', 'cancelled'].includes(block.status), `tool status ${String(block.status)}`)
    }
    if (block.type === 'image' || block.type === 'file') {
      assert.equal(typeof block.attachment?.id, 'string')
      assert.equal(typeof block.attachment?.url, 'string')
    }
  }
}

// ---------------------------------------------------------------------------
// Offline (pure module) checks
// ---------------------------------------------------------------------------

/** @returns {object} one raw session event skeleton. */
function ev(seq, type, data, extra = {}) {
  return { seq, type, time: 1_700_000_000_000 + seq, data, ...extra }
}

/** Run the offline suite. @returns {Promise<void>} resolves when done. */
async function offlineSuite() {
  const transcript = await import(new URL('../plugin/lib/transcript.js', import.meta.url).href)
  const { toGatewayError, GatewayError } = await import(new URL('../plugin/lib/errors.js', import.meta.url).href)
  const uploads = await import(new URL('../plugin/lib/uploads.js', import.meta.url).href)

  group('offline: transcript fold')
  await check('user + assistant text fold', async () => {
    const events = [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'user/message', { id: 'm1', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
      ev(2, 'assistant/message', {
        turn: 1,
        step: 1,
        message: { id: 'm2', role: 'assistant', content: [{ type: 'reasoning', text: '想想' }, { type: 'text', text: '**世界**' }], source: { kind: 'model', provider: 'p', model: 'm' } },
      }, { surfaceOp: 'append' }),
      ev(3, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    const folded = transcript.foldTranscript(events, { sessionId: 's1' })
    assert.equal(folded.items.length, 2)
    assert.equal(folded.items[0].role, 'user')
    assert.equal(folded.items[0].blocks[0].text, '你好')
    assert.equal(folded.items[1].role, 'assistant')
    assert.deepEqual(folded.items[1].blocks.map((block) => block.type), ['reasoning', 'text'])
    assert.equal(folded.preview, '世界')
    assert.equal(folded.lastRole, 'assistant')
    return `${folded.items.length} items, preview="${folded.preview}"`
  })
  await check('tool call paired with result', async () => {
    const events = [
      ev(0, 'turn/start', { turn: 1 }),
      ev(1, 'user/message', { id: 'u', role: 'user', content: [{ type: 'text', text: 'run' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
      ev(2, 'assistant/message', {
        turn: 1,
        step: 1,
        message: {
          id: 'a',
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'call_1', name: 'pwsh', arguments: '{"command":"Get-ChildItem"}' }],
          source: { kind: 'model', provider: 'p', model: 'm' },
        },
      }, { surfaceOp: 'append' }),
      ev(3, 'tool/call', { turn: 1, step: 1, callId: 'call_1', name: 'pwsh', arguments: '{"command":"Get-ChildItem"}' }),
      ev(4, 'tool/result', { turn: 1, step: 1, message: { id: 'r', role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'file-a.txt' }], source: { kind: 'tool', callId: 'call_1' } } }, { surfaceOp: 'append' }),
      ev(5, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    const folded = transcript.foldTranscript(events, { sessionId: 's1' })
    const tool = folded.items.flatMap((item) => item.blocks).find((block) => block.type === 'tool')
    assert.ok(tool !== undefined, 'tool block missing')
    assert.equal(tool.status, 'ok')
    assert.equal(tool.callId, 'call_1')
    assert.match(tool.output, /file-a.txt/)
    assert.match(tool.summary, /Get-ChildItem/)
    return `status=${tool.status} summary=${tool.summary}`
  })
  await check('surface replacement copy is skipped', async () => {
    const events = [
      ev(0, 'user/message', { id: 'u', role: 'user', content: [{ type: 'text', text: 'original' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
      ev(1, 'user/message', { id: 'u2', role: 'user', content: [{ type: 'text', text: 'summary' }], source: { kind: 'compact-checkpoint' } }, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } }),
    ]
    const folded = transcript.foldTranscript(events, { sessionId: 's1' })
    assert.equal(folded.items.length, 1)
    assert.equal(folded.items[0].blocks[0].text, 'original')
    return 'replacement dropped, append kept'
  })
  await check('plugin context becomes a notice', async () => {
    const events = [ev(0, 'user/message', { id: 'ctx', role: 'user', content: [{ type: 'text', text: 'file changed elsewhere' }], source: { kind: 'plugin', plugin: 'x', form: 'notice', summary: 'file changed' } })]
    const folded = transcript.foldTranscript(events, { sessionId: 's1' })
    assert.equal(folded.items[0].role, 'system')
    assert.equal(folded.items[0].blocks[0].type, 'notice')
    assert.equal(folded.items[0].blocks[0].text, 'file changed')
    return 'notice rendered'
  })
  await check('system prompt / runtime context never leak by default', async () => {
    const events = [
      ev(0, 'system/message', { turn: 0, step: 0, message: { id: 'sys', role: 'system', content: [{ type: 'text', text: 'You are an AI agent powered by DeepSeek Harness…' }], source: { kind: 'system-prompt' } } }),
      ev(1, 'user/message', { id: 'ctx1', role: 'user', content: [{ type: 'text', text: 'Time sampled while preparing turn 1' }], source: { kind: 'plugin', plugin: 'time-context', form: 'snapshot' } }),
      ev(2, 'developer/message', { turn: 1, step: 0, message: { id: 'dev', role: 'developer', content: [{ type: 'text', text: '<available_skills>…' }], source: { kind: 'plugin', plugin: 'skills' } } }),
      ev(3, 'user/message', { id: 'u1', role: 'user', content: [{ type: 'text', text: '真实用户消息' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    ]
    const essential = transcript.foldTranscript(events, { sessionId: 's1' })
    assert.equal(essential.items.length, 1, `expected only the real user message, got ${essential.items.map((item) => item.role).join(',')}`)
    assert.equal(essential.items[0].role, 'user')
    assert.equal(essential.items[0].blocks[0].text, '真实用户消息')
    const debugAll = transcript.foldTranscript(events, { sessionId: 's1', notices: 'all' })
    assert.ok(debugAll.items.length > 1, 'notices=all keeps injected context for debugging')
    return `essential=${essential.items.length} item(s), all=${debugAll.items.length} item(s)`
  })
  await check('deliverables/presented collected', async () => {
    const events = [ev(0, 'deliverables/presented', { turn: 1, callId: 'call_x', files: [{ path: 'C:/x/report.docx', description: 'report' }] })]
    const folded = transcript.foldTranscript(events, { sessionId: 's1' })
    assert.equal(folded.deliverables.length, 1)
    assert.equal(folded.deliverables[0].files[0].path, 'C:/x/report.docx')
    return 'presented files collected'
  })
  await check('previews are plain text', async () => {
    const compacted = transcript.foldTranscript([
      ev(0, 'compaction/summary', {
        summary: [{ type: 'text', text: '## 标题\n| 列 | 值 |\n| --- | --- |\n**加粗** 和 [链接](https://x)' }],
        shadowedRange: { start: 0, end: 0 },
        shadowedSeqs: [],
        shadowedTokenCount: 0,
        provider: 'p',
        model: 'm',
      }),
    ], { sessionId: 's1' })
    assert.ok(!/[*|#\]]\(/.test(compacted.preview), `compaction preview not plain: ${compacted.preview}`)
    const toolOnly = transcript.foldTranscript([
      ev(0, 'assistant/message', {
        turn: 1,
        step: 1,
        message: {
          id: 'a',
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"git status"}' }],
          source: { kind: 'model', provider: 'p', model: 'm' },
        },
      }, { surfaceOp: 'append' }),
    ], { sessionId: 's1' })
    assert.match(toolOnly.preview, /pwsh/)
    assert.ok(!toolOnly.preview.startsWith('[工具]'), 'tool preview uses the command summary')
    return `compaction="${compacted.preview.slice(0, 30)}" tool="${toolOnly.preview}"`
  })

  group('offline: streaming accumulator')
  await check('chunks build ordered streaming blocks', async () => {
    const accumulator = new transcript.BlockAccumulator()
    accumulator.push({ type: 'block-start', index: 0, blockType: 'reasoning' })
    accumulator.push({ type: 'reasoning-delta', index: 0, text: '想' })
    accumulator.push({ type: 'reasoning-delta', index: 0, text: '一下' })
    accumulator.push({ type: 'block-start', index: 1, blockType: 'text' })
    accumulator.push({ type: 'text-delta', index: 1, text: '你' })
    accumulator.push({ type: 'text-delta', index: 1, text: '好' })
    accumulator.push({ type: 'block-start', index: 2, blockType: 'tool-call' })
    accumulator.push({ type: 'tool-call-delta', index: 2, id: 'c1', name: 'pwsh', argumentsDelta: '{"command":"dir"}' })
    const blocks = accumulator.blocks()
    assert.deepEqual(blocks.map((block) => block.type), ['reasoning', 'text', 'tool'])
    assert.equal(blocks[0].text, '想一下')
    assert.equal(blocks[1].text, '你好')
    assert.equal(blocks[2].status, 'running')
    return blocks.map((block) => block.type).join(',')
  })
  await check('stream records fold to blocks', async () => {
    const blocks = transcript.blocksFromStreamRecords([
      { type: 'text-chunks', time0: 1, index: 0, dt: [1, 2], texts: ['hel', 'lo'] },
      { type: 'tool-call-chunks', time0: 3, index: 1, dt: [1], id: 'c9', name: 'read', args: ['{"path":"a"}'] },
    ])
    assert.equal(blocks[0].text, 'hello')
    assert.equal(blocks[1].name, 'read')
    return 'records → 2 blocks'
  })

  group('offline: streaming pipeline')
  await check('first chunk pushes a streaming item before the committed message', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const { LiveService } = await import(new URL('../plugin/lib/live.js', import.meta.url).href)
    const published = []
    const store = new GatewayStore({ emit: (type, data) => published.push({ type, data }) })
    const bridge = {
      defaultModel: () => ({ provider: 'p', model: 'm' }),
      sandboxWorkspaceRoot: () => undefined,
      sessionEvents: async () => ({ records: [], hasMore: false }),
    }
    const sessions = new SessionService({
      bridge,
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 't',
      logger: () => {},
    })
    const fakeCtx = { on: () => () => {}, effect: () => () => {}, inject: () => () => {} }
    const live = new LiveService({ ctx: fakeCtx, bridge, store, sessions, logger: () => {} })
    const sessionId = 'stream-session'
    live.handleFollowFrame(sessionId, { type: 'snapshot', records: [], header: { createdAt: Date.now(), cwd: 'D:\\x' }, hasMore: false })
    // Durable prompt first (the common delivery order) …
    live.handleFollowFrame(sessionId, {
      type: 'event',
      event: ev(9, 'user/message', { id: 'u', role: 'user', content: [{ type: 'text', text: '写点东西' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    })
    live.handleFollowFrame(sessionId, { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 2, step: 1 } })
    live.handleFollowFrame(sessionId, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 2, chunk: { type: 'block-start', index: 0, blockType: 'text' } } })
    live.handleFollowFrame(sessionId, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 3, chunk: { type: 'text-delta', index: 0, text: '流式' } } })
    const firstPush = published.find((entry) => entry.type === 'item')
    assert.ok(firstPush !== undefined, 'an item push happened')
    assert.equal(firstPush.data.op, 'append')
    assert.equal(firstPush.data.item?.role, 'user', 'prompt append precedes any assistant push')
    const streaming = published.filter(
      (entry) => entry.type === 'item'
        && ((entry.data.op === 'append' && entry.data.item?.status === 'streaming')
          || (entry.data.op === 'update' && entry.data.patch?.status === 'streaming')),
    )
    assert.ok(streaming.length > 0, 'a streaming item push was emitted before commit')
    const streamingBlocks = streaming[0].data.op === 'append' ? streaming[0].data.item.blocks : streaming[0].data.patch.blocks
    assert.ok(streamingBlocks.some((block) => block.type === 'text' && block.text === '流式'))
    live.handleFollowFrame(sessionId, {
      type: 'event',
      event: ev(5, 'assistant/message', {
        turn: 2,
        step: 1,
        message: { id: 'm', role: 'assistant', content: [{ type: 'text', text: '流式完成' }], source: { kind: 'model', provider: 'p', model: 'm' } },
      }, { surfaceOp: 'append' }),
    })
    const complete = published.filter(
      (entry) => entry.type === 'item'
        && ((entry.data.op === 'append' && entry.data.item?.status === 'complete' && entry.data.item?.role === 'assistant')
          || (entry.data.op === 'update' && entry.data.patch?.status === 'complete')),
    )
    assert.ok(complete.length > 0, 'the committed assistant item was pushed')
    live.dispose()
    return `order: user → streaming → complete (${streaming.length} streaming push(es))`
  })
  await check('stream frames ahead of the durable prompt are held until the prompt append', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const { LiveService } = await import(new URL('../plugin/lib/live.js', import.meta.url).href)
    const published = []
    const store = new GatewayStore({ emit: (type, data) => published.push({ type, data }) })
    const bridge = {
      defaultModel: () => ({ provider: 'p', model: 'm' }),
      sandboxWorkspaceRoot: () => undefined,
      sessionEvents: async () => ({ records: [], hasMore: false }),
    }
    const sessions = new SessionService({
      bridge,
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 't',
      logger: () => {},
    })
    const fakeCtx = { on: () => () => {}, effect: () => () => {}, inject: () => () => {} }
    const live = new LiveService({ ctx: fakeCtx, bridge, store, sessions, logger: () => {} })
    const sessionId = 'stream-session-2'
    const itemPushes = () => published.filter((entry) => entry.type === 'item')
    live.handleFollowFrame(sessionId, { type: 'snapshot', records: [], header: { createdAt: Date.now(), cwd: 'D:\\x' }, hasMore: false })
    // Process-local stream frames delivered BEFORE the queued durable prompt.
    live.handleFollowFrame(sessionId, { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a2', revision: 1, turn: 1, step: 1 } })
    live.handleFollowFrame(sessionId, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a2', revision: 2, chunk: { type: 'block-start', index: 0, blockType: 'text' } } })
    live.handleFollowFrame(sessionId, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a2', revision: 3, chunk: { type: 'text-delta', index: 0, text: '早到' } } })
    assert.equal(itemPushes().length, 0, 'no assistant push before the prompt append')
    live.handleFollowFrame(sessionId, {
      type: 'event',
      event: ev(3, 'user/message', { id: 'u', role: 'user', content: [{ type: 'text', text: 'prompt' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    })
    live.flushStreamingItem(sessionId)
    const pushes = itemPushes()
    assert.ok(pushes.length >= 2, 'prompt and streaming pushes happened')
    assert.equal(pushes[0].data.item?.role, 'user', 'prompt append first even when stream frames arrive early')
    assert.ok(pushes.some((entry) => entry.data.item?.status === 'streaming' || entry.data.patch?.status === 'streaming'))
    live.dispose()
    return 'early stream held until prompt append'
  })

  group('offline: errors and uploads')
  await check('host error codes map to protocol errors', async () => {
    const mapped = toGatewayError({ code: 'session/not-found', message: 'nope' })
    assert.ok(mapped instanceof GatewayError)
    assert.equal(mapped.status, 404)
    assert.equal(mapped.code, 'not_found')
    assert.equal(toGatewayError({ code: 'session/model-unavailable', message: 'x' }).status, 409)
    assert.equal(toGatewayError(new Error('boom')).status, 500)
    return '404/409/500 mapped'
  })
  await check('png dimensions sniffed + malformed rejected', async () => {
    const png = makePng(8, 10)
    const size = uploads.imageDimensions(png, 'image/png')
    assert.equal(size.width, 8)
    assert.equal(size.height, 10)
    assert.equal(uploads.looksLikeImage(png, 'image/png'), true)
    assert.equal(uploads.looksLikeImage(BROKEN_PNG, 'image/png'), false, 'bad PNG CRC is rejected at upload')
    return `8x10 valid; ${BROKEN_PNG.length}B broken PNG rejected`
  })
  await check('upload store round-trip (save/read/persist)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-upload-'))
    const store = new uploads.UploadStore({ dir: tmp, logger: () => {} })
    const png = makePng(8, 10)
    const entry = store.save({ kind: 'image', name: 'a.png', mime: 'image/png', data: png })
    assert.equal(entry.size, png.length)
    assert.equal(entry.width, 8)
    const reopened = new uploads.UploadStore({ dir: tmp, logger: () => {} })
    assert.ok(reopened.get(entry.id) !== undefined, 'index persisted')
    assert.deepEqual(reopened.read(entry.id), png)
    fs.rmSync(tmp, { recursive: true, force: true })
    return `${entry.id} persisted+reloaded`
  })

  group('offline: interaction answerers')
  await check('approval answerer takes over and settles from the phone', async () => {
    const { InteractionService } = await import(new URL('../plugin/lib/interactions.js', import.meta.url).href)
    const listeners = {}
    const published = []
    const service = new InteractionService({
      ctx: { on: (event, handler) => { listeners[event] = handler; return () => {} } },
      bridge: { has: (name) => name === 'approval' || name === 'userQuestions', hasLiveClient: () => false },
      store: {
        publish: (type, data) => published.push({ type, data }),
        transcript: () => ({ loaded: false, events: [] }),
      },
      config: { approvals: 'auto' },
      hasPhone: () => true,
      logger: () => {},
      publish: (type, data) => published.push({ type, data }),
    })
    service.install()
    assert.equal(typeof listeners['approval/request'], 'function', 'approval listener registered')
    const controller = new AbortController()
    const outcomePromise = listeners['approval/request'](
      { agent: { session: { id: 's1' } }, toolName: 'pwsh', callId: 'c1', signal: controller.signal },
      async () => 'unavailable',
    )
    const approvalEvent = published.find((entry) => entry.type === 'approval')
    assert.ok(approvalEvent !== undefined, 'approval frame published')
    assert.equal(approvalEvent.data.approval.sessionId, 's1')
    assert.equal(approvalEvent.data.approval.options[0].kind, 'allow')
    service.answerApproval(approvalEvent.data.approval.id, 'allow')
    assert.equal(await outcomePromise, 'allowed-once')
    const resolved = published.find((entry) => entry.type === 'approval.resolved')
    assert.equal(resolved.data.decidedBy, 'phone')
    assert.equal(resolved.data.decision, 'allow')
    service.dispose()
    return 'auto+phone → allowed-once (decidedBy=phone)'
  })
  await check('approval policy never delegates to desktop', async () => {
    const { InteractionService } = await import(new URL('../plugin/lib/interactions.js', import.meta.url).href)
    const listeners = {}
    const service = new InteractionService({
      ctx: { on: (event, handler) => { listeners[event] = handler; return () => {} } },
      bridge: { has: (name) => name === 'approval', hasLiveClient: () => false },
      store: { publish: () => {}, transcript: () => ({ loaded: false, events: [] }) },
      config: { approvals: 'never' },
      hasPhone: () => true,
      logger: () => {},
      publish: () => {},
    })
    service.install()
    const outcome = await listeners['approval/request']({ agent: { session: { id: 's1' } }, toolName: 'pwsh' }, async () => 'desktop-answer')
    assert.equal(outcome, 'desktop-answer')
    service.dispose()
    return 'next() reached the desktop answerer'
  })
  await check('question answerer maps option ids to labels', async () => {
    const { InteractionService } = await import(new URL('../plugin/lib/interactions.js', import.meta.url).href)
    const listeners = {}
    const published = []
    const service = new InteractionService({
      ctx: { on: (event, handler) => { listeners[event] = handler; return () => {} } },
      bridge: { has: (name) => name === 'approval' || name === 'userQuestions', hasLiveClient: () => false },
      store: {
        publish: (type, data) => published.push({ type, data }),
        transcript: () => ({ loaded: false, events: [] }),
      },
      config: { approvals: 'auto' },
      hasPhone: () => true,
      logger: () => {},
      publish: (type, data) => published.push({ type, data }),
    })
    service.install()
    assert.equal(typeof listeners['user-questions/request'], 'function', 'question listener registered')
    const answerPromise = listeners['user-questions/request']({
      agent: { session: { id: 's1' } },
      signal: new AbortController().signal,
      wait: { callId: 'call_1' },
      questions: [{ id: 'q1', question: 'A or B?', header: '测试', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }],
    }, async () => { throw new Error('desktop answerer must not run') })
    const questionEvent = published.find((entry) => entry.type === 'question')
    assert.ok(questionEvent !== undefined, 'question frame published')
    assert.equal(questionEvent.data.question.id, 'call_1')
    const first = questionEvent.data.question.questions[0]
    assert.equal(first.options[0].id, 'o0')
    assert.equal(first.allowCustom, true)
    service.answerQuestion('call_1', [{ questionId: 'q1', selected: ['o1'] }])
    const answer = await answerPromise
    assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['B'] }] })
    const resolved = published.find((entry) => entry.type === 'question.resolved')
    assert.equal(resolved.data.cancelled, false)
    service.dispose()
    return 'o1 → label "B"'
  })

  group('offline: device & upload hygiene')
  await check('device table only accepts phone registrations', async () => {
    const { StateStore } = await import(new URL('../plugin/lib/state.js', import.meta.url).href)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-state-'))
    const store = new StateStore(tmp).load()
    assert.equal(store.touchDevice({ id: 'd1', name: 'Win32', platform: 'android' }), undefined, 'Win32 rejected')
    assert.equal(store.touchDevice({ id: 'd2', name: '浏览器', platform: 'android' }), undefined, '浏览器 rejected')
    assert.equal(store.touchDevice({ id: 'd3', name: 'Pixel 9', platform: 'windows' }), undefined, 'desktop platform rejected')
    assert.equal(store.touchDevice({ id: 'd4', name: 'Pixel 9' }), undefined, 'missing platform rejected')
    assert.equal(store.touchDevice({ id: 'd5', name: '', platform: 'android' }), undefined, 'empty name rejected')
    const accepted = store.touchDevice({ id: 'good1', name: 'Pixel 9', platform: 'android', address: '192.168.0.9' })
    assert.ok(accepted !== undefined, 'real phone accepted')
    assert.equal(store.data.devices.length, 1)
    assert.equal(store.data.devices[0].name, 'Pixel 9')
    assert.equal(store.touchActivity('good1', '192.168.0.10'), true)
    assert.equal(store.touchActivity('unknown-device'), false)
    for (let index = 0; index < 25; index += 1) {
      store.touchDevice({ id: `dev${index}`, name: `手机${index}`, platform: 'ios' })
    }
    assert.equal(store.data.devices.length, 20, 'device table capped at 20')
    assert.ok(!store.data.devices.some((device) => device.id === 'dev0'), 'least recently active evicted')
    const file = path.join(tmp, 'state.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.devices = raw.devices.map((device) => ({ ...device, lastSeenAt: Date.now() - 31 * 24 * 60 * 60 * 1000 }))
    fs.writeFileSync(file, JSON.stringify(raw, null, 2))
    const reloaded = new StateStore(tmp).load()
    assert.equal(reloaded.data.devices.length, 0, '31-day-old devices expire on load')
    fs.rmSync(tmp, { recursive: true, force: true })
    return 'bogus rejected, cap=20, 30d TTL enforced'
  })
  await check('upload store prunes expired and caps count', async () => {
    const { UploadStore, MAX_UPLOADS } = await import(new URL('../plugin/lib/uploads.js', import.meta.url).href)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-remote-uploads-'))
    const store = new UploadStore({ dir: tmp, logger: () => {} })
    const png = makePng(4, 4)
    const fresh = store.save({ kind: 'image', name: 'fresh.png', mime: 'image/png', data: png })
    const stale = store.save({ kind: 'file', name: 'stale.txt', mime: 'text/plain', data: Buffer.from('old') })
    const file = path.join(tmp, 'index.json')
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const entry of raw) {
      if (entry.id === stale.id) entry.createdAt = Date.now() - 8 * 24 * 60 * 60 * 1000
    }
    fs.writeFileSync(file, JSON.stringify(raw, null, 2))
    const reopened = new UploadStore({ dir: tmp, logger: () => {} })
    assert.equal(reopened.get(stale.id), undefined, '8-day-old upload expired')
    assert.equal(fs.existsSync(path.join(tmp, `${stale.id}.bin`)), false, 'expired bytes deleted')
    assert.ok(reopened.get(fresh.id) !== undefined, 'fresh upload kept')
    for (let index = 0; index < MAX_UPLOADS + 10; index += 1) {
      reopened.entries.set(`fake${index}`, { id: `fake${index}`, kind: 'file', name: 'x', mime: 'text/plain', size: 1, createdAt: Date.now() + index })
    }
    assert.equal(reopened.prune(), true)
    assert.equal(reopened.entries.size, MAX_UPLOADS, 'upload store capped')
    fs.rmSync(tmp, { recursive: true, force: true })
    return `TTL 7d, cap ${MAX_UPLOADS}`
  })

  group('offline: desktop panel origin policy')
  await check('panel origin allowlist covers the desktop shell scheme', async () => {
    const { isAllowedPanelOrigin } = await import(new URL('../plugin/lib/desktop.js', import.meta.url).href)
    assert.equal(isAllowedPanelOrigin(undefined), true, 'no Origin header (non-browser) allowed')
    assert.equal(isAllowedPanelOrigin('null'), true, 'file:// documents arrive as null')
    assert.equal(isAllowedPanelOrigin('http://127.0.0.1:61737'), true, 'loopback http any port')
    assert.equal(isAllowedPanelOrigin('http://localhost:1234'), true, 'localhost http any port')
    assert.equal(isAllowedPanelOrigin('dsh-app://app'), true, 'Electron shell custom scheme')
    assert.equal(isAllowedPanelOrigin('dsh-app://app/'), true, 'shell scheme with trailing slash')
    assert.equal(isAllowedPanelOrigin('dsh-app://'), false, 'scheme without host rejected')
    assert.equal(isAllowedPanelOrigin('https://evil.example.com'), false, 'external web origin rejected')
    assert.equal(isAllowedPanelOrigin('http://192.168.0.133:61737'), false, 'LAN http origin rejected (panel is same-machine)')
    assert.equal(isAllowedPanelOrigin('file://tmp/x.html'), false, 'explicit file origin rejected (browsers send null)')
    return 'null/loopback/dsh-app allowed; web+LAN rejected'
  })
  await check('panel handler echoes CORS for dsh-app and keeps X-Dsh-Panel guard', async () => {
    const { DesktopPanelService } = await import(new URL('../plugin/lib/desktop.js', import.meta.url).href)
    const service = new DesktopPanelService({
      state: { token: 'full-token-value', data: { devices: [] } },
      snapshot: () => ({ enabled: true, tokenShort: '••••alue', qrPayload: 'dshremote://pair', devices: [], activeConnections: 0 }),
      regenerateToken: async () => ({ tokenShort: '••••alue', qrPayload: 'x' }),
      removeDevice: () => true,
      setEnabled: async () => ({ restartRequired: true }),
      logger: () => {},
    })
    /**
     * Build one fake response recorder.
     * @returns {object} response record.
     */
    const makeRes = () => ({
      headers: {},
      status: 0,
      body: undefined,
      setHeader(name, value) {
        this.headers[String(name).toLowerCase()] = value
      },
      writeHead(status, headers) {
        this.status = status
        Object.assign(this.headers, headers ?? {})
      },
      end(payload) {
        this.body = payload
      },
    })
    const origin = 'dsh-app://app'
    const noHeaderReq = { method: 'POST', headers: { origin } }
    const getRes = makeRes()
    await service.handle({ method: 'GET', headers: { origin } }, getRes, async () => ({}))
    assert.equal(getRes.status, 200)
    assert.equal(getRes.headers['access-control-allow-origin'], origin, 'dsh-app origin echoed')
    assert.match(String(getRes.headers['access-control-allow-methods']), /GET,POST,OPTIONS/)
    const postRes = makeRes()
    await service.handle(noHeaderReq, postRes, async () => ({}))
    assert.equal(postRes.status, 403, 'missing X-Dsh-Panel still rejected')
    assert.equal(postRes.headers['access-control-allow-origin'], origin, 'error responses keep CORS for the shell')
    const allowedRes = makeRes()
    await service.handle({ method: 'POST', headers: { origin, 'x-dsh-panel': '1' } }, allowedRes, async () => ({ action: 'revealToken' }))
    assert.equal(allowedRes.status, 200)
    assert.match(String(allowedRes.body), /full-token-value/, 'revealToken still answers the full token')
    const optionsRes = makeRes()
    await service.handle({ method: 'OPTIONS', headers: { origin } }, optionsRes, async () => ({}))
    assert.equal(optionsRes.status, 204)
    assert.equal(optionsRes.headers['access-control-allow-origin'], origin)
    assert.match(String(optionsRes.headers['access-control-allow-headers']), /x-dsh-panel/)
    return 'dsh-app GET/POST/OPTIONS ok, X-Dsh-Panel guard intact'
  })

  group('offline: LAN discovery')
  await check('discovery probe parsing and reply shape', async () => {
    const discovery = await import(new URL('../plugin/lib/discovery.js', import.meta.url).href)
    assert.equal(discovery.isDiscoveryRequest(Buffer.from(discovery.DISCOVERY_REQUEST)), true)
    assert.equal(discovery.isDiscoveryRequest(Buffer.from(`${discovery.DISCOVERY_REQUEST}\r\n`)), true, 'trailing newline tolerated')
    assert.equal(discovery.isDiscoveryRequest(Buffer.from('HELLO')), false)
    assert.equal(discovery.isDiscoveryRequest(Buffer.alloc(0)), false)
    assert.equal(discovery.isDiscoveryRequest(Buffer.alloc(discovery.DISCOVERY_MAX_DATAGRAM + 1)), false, 'oversized datagram ignored')
    const reply = JSON.parse(discovery.buildDiscoveryReply({
      protocol: 1,
      version: '0.1.0',
      hostName: 'TEST-PC',
      urls: ['http://192.168.0.133:8765', 'http://10.0.0.5:8765'],
    }))
    assert.equal(reply.protocol, 1)
    assert.equal(reply.name, 'dsh-remote')
    assert.equal(reply.version, '0.1.0')
    assert.equal(reply.hostName, 'TEST-PC')
    assert.deepEqual(reply.urls, ['http://192.168.0.133:8765', 'http://10.0.0.5:8765'])
    assert.ok(!JSON.stringify(reply).includes('token'), 'reply carries no secret')
    return 'probe/reply validated, no secrets'
  })
  await check('UDP discovery answers a real probe and ignores garbage', async () => {
    const discovery = await import(new URL('../plugin/lib/discovery.js', import.meta.url).href)
    const service = new discovery.DiscoveryService({
      port: 0,
      urls: () => ['http://192.168.0.133:8765'],
      identity: () => ({ hostName: 'SELFTEST-PC', version: '0.1.0', protocol: 1 }),
      logger: () => {},
    })
    const started = await service.start()
    assert.equal(started.started, true, 'ephemeral discovery socket bound')
    assert.ok(Number.isInteger(started.port) && started.port > 0)
    /**
     * Send one datagram and collect the first reply.
     * @param {string} payload ASCII payload.
     * @param {number} waitMs wait budget.
     * @returns {Promise<string | undefined>} reply text.
     */
    const probe = async (payload, waitMs) => {
      const client = dgram.createSocket('udp4')
      const received = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(undefined), waitMs)
        client.once('message', (message) => {
          clearTimeout(timer)
          resolve(message.toString('utf8'))
        })
      })
      client.send(Buffer.from(payload), started.port, '127.0.0.1')
      const reply = await received
      client.close()
      return reply
    }
    const replyText = await probe(discovery.DISCOVERY_REQUEST, 2000)
    assert.ok(replyText !== undefined, 'valid probe answered')
    const reply = JSON.parse(replyText)
    assert.equal(reply.protocol, 1)
    assert.equal(reply.name, 'dsh-remote')
    assert.equal(reply.hostName, 'SELFTEST-PC')
    assert.deepEqual(reply.urls, ['http://192.168.0.133:8765'])
    const garbage = await probe('HELLO-FROM-SELFTEST', 400)
    assert.equal(garbage, undefined, 'non-probe datagram ignored')
    service.dispose()
    return `bound :${started.port}, round-trip + garbage ignored`
  })

  group('offline: subagent sessions (read-only)')
  await check('subagent rows are listed with parent/origin and read-only flags', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    const service = new SessionService({
      bridge: { defaultModel: () => null, sandboxWorkspaceRoot: () => undefined },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    store.upsertSummary({ sessionId: 'parent', updatedAt: 300, running: false, blank: false, cwd: 'D:\\proj\\thomemoria' })
    store.upsertSummary({
      sessionId: 'child',
      updatedAt: 200,
      running: true,
      blank: false,
      cwd: 'D:\\proj\\thomemoria',
      origin: 'subagent',
      parentSessionId: 'parent',
    })
    // Seeded child: parentSession metadata but no Host origin → ordinary writable.
    store.upsertSummary({
      sessionId: 'seeded',
      updatedAt: 180,
      running: false,
      blank: false,
      cwd: 'D:\\proj\\thomemoria',
      parentSessionId: 'parent',
    })
    store.workspaces.archived.add('child')
    store.workspaces.archived.add('seeded')
    const snapshot = await service.buildList()
    const child = snapshot.sessions.find((session) => session.id === 'child')
    assert.ok(child !== undefined, 'true subagent child is listed')
    assert.equal(child.subagent, true)
    assert.equal(child.isSubagent, true)
    assert.equal(child.origin, 'subagent')
    assert.equal(child.parentSessionId, 'parent')
    assert.equal(child.readOnly, true)
    assert.equal(child.archived, false, 'subagent rows never join the archive set')
    assert.equal(child.status, 'running')
    assert.equal(child.workspaceId, 'dir:D:\\proj\\thomemoria', 'grouped by cwd fallback')
    assert.equal(snapshot.sessions.some((session) => session.id === 'seeded'), false, 'archived seeded child hidden by default')
    const parent = snapshot.sessions.find((session) => session.id === 'parent')
    assert.equal(parent.subagent, false)
    assert.equal(parent.origin, 'session')
    assert.equal(parent.readOnly, false)
    const archivedView = await service.buildList({ archived: true })
    assert.ok(archivedView.sessions.some((session) => session.id === 'child'), 'archive view keeps true subagent rows')
    const seededArchived = archivedView.sessions.find((session) => session.id === 'seeded')
    assert.ok(seededArchived !== undefined, 'archive view lists the archived seeded child')
    assert.equal(seededArchived.archived, true, 'seeded child keeps its real Host archive state')
    assert.equal(seededArchived.subagent, false)
    assert.equal(seededArchived.isSubagent, false)
    assert.equal(seededArchived.origin, 'session')
    assert.equal(seededArchived.readOnly, false)
    assert.equal(seededArchived.parentSessionId, 'parent', 'parentSessionId stays an information field')
    return `${snapshot.sessions.length} visible rows; seeded child archived=${seededArchived.archived} writable`
  })
  await check('subagent wire address and read-only detail', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const { DshBridge } = await import(new URL('../plugin/lib/bridge.js', import.meta.url).href)
    const bridge = new DshBridge({}, { logger: () => {} })
    assert.deepEqual(
      bridge.sessionAddress({ origin: 'subagent', parentSessionId: 'p1' }, 'c1'),
      { kind: 'subagent', parentSessionId: 'p1', childSessionId: 'c1', mode: 'unknown' },
    )
    assert.deepEqual(bridge.sessionAddress({}, 's1'), { kind: 'session', sessionId: 's1' })
    assert.deepEqual(
      bridge.sessionAddress({ origin: 'subagent' }, 'c2'),
      { kind: 'session', sessionId: 'c2' },
      'subagent row without a parent falls back to the ordinary address',
    )
    assert.deepEqual(
      bridge.sessionAddress({ parentSessionId: 'p1' }, 'c3'),
      { kind: 'session', sessionId: 'c3' },
      'seeded child without origin is addressed as an ordinary session',
    )
    const calls = []
    const stateCalls = []
    const store = new GatewayStore({ emit: () => {} })
    store.upsertSummary({
      sessionId: 'child',
      updatedAt: 100,
      running: false,
      blank: false,
      cwd: 'D:\\proj\\x',
      origin: 'subagent',
      parentSessionId: 'parent',
    })
    store.upsertSummary({ sessionId: 'seeded', updatedAt: 90, running: false, blank: false, cwd: 'D:\\proj\\x', parentSessionId: 'parent' })
    const fakeBridge = {
      defaultModel: () => null,
      sandboxWorkspaceRoot: () => undefined,
      sessionAddress: (row, sessionId) => bridge.sessionAddress(row, sessionId),
      sessionState: async (sessionId) => {
        stateCalls.push(sessionId)
        throw new Error('state() must not be called for subagent children')
      },
      sessionEvents: async (address) => {
        calls.push(address)
        return {
          records: [
            { event: { type: 'user/message', seq: 1, time: 1, data: { message: { role: 'user', content: [{ type: 'text', text: '子代理历史' }] }, source: { kind: 'user' } } } },
            { event: { type: 'assistant/message', seq: 2, time: 2, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '完成' }], source: { kind: 'model', provider: 'p', model: 'm' } } } } },
          ],
          hasMore: false,
        }
      },
    }
    const service = new SessionService({
      bridge: fakeBridge,
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    const detail = await service.buildDetail('child')
    assert.equal(detail.session.readOnly, true)
    assert.equal(detail.session.subagent, true)
    assert.equal(detail.session.parentSessionId, 'parent')
    assert.deepEqual(detail.session.queue, [])
    assert.deepEqual(detail.session.pending, { approvals: [], questions: [] })
    assert.equal(detail.session.workspaceId, 'dir:D:\\proj\\x')
    assert.equal(calls[0].kind, 'subagent')
    assert.equal(calls[0].parentSessionId, 'parent')
    assert.equal(calls[0].childSessionId, 'child')
    // A seeded child (parentSession but no Host subagent origin) is an ordinary
    // writable session that happens to carry parent metadata.
    const seededDetail = await service.buildDetail('seeded')
    assert.equal(seededDetail.session.readOnly, false)
    assert.equal(seededDetail.session.subagent, false)
    assert.equal(seededDetail.session.origin, 'session')
    assert.equal(seededDetail.session.parentSessionId, 'parent')
    assert.equal(stateCalls.length, 1, 'state() is used for the ordinary seeded child, not the true subagent')
    assert.equal(stateCalls[0], 'seeded')
    const seededAddress = service.addressOf('seeded')
    assert.deepEqual(seededAddress, { kind: 'session', sessionId: 'seeded' })
    const page = await service.messages('child', { limit: 10 })
    assert.ok(page.items.length >= 2, 'subagent history renders through the subagent address')
    return 'readOnly true subagent + writable seeded child + addresses'
  })
  await check('subagent agent-message initial tasks are not shown as human prompts (DSH 0.3)', async () => {
    const { foldTranscript } = await import(new URL('../plugin/lib/transcript.js', import.meta.url).href)
    const events = [
      ev(1, 'user/message', {
        message: {
          role: 'user',
          content: [{ type: 'text', text: '设计一个视觉小说角色' }],
          source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' },
        },
      }, { surfaceOp: 'append' }),
      ev(2, 'assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '收到，开始设计。' }], source: { kind: 'model', provider: 'p', model: 'm' } },
      }),
    ]
    const folded = foldTranscript(events, { sessionId: 'child', notices: 'essential' })
    assert.equal(folded.items.some((item) => item.role === 'user'), false, 'agent-message is not a human user item')
    assert.ok(folded.items.some((item) => item.role === 'assistant'), 'assistant output still renders')
    assert.equal(folded.lastRole, 'assistant')
    assert.equal(folded.preview, '收到，开始设计。')
    const all = foldTranscript(events, { sessionId: 'child', notices: 'all' })
    assert.equal(all.items.some((item) => item.role === 'user'), false, 'even notices:all keeps it out of user role')
    return 'agent-message relay ignored as human prompt; assistant folding intact'
  })

  group('offline: context, composer & commands')
  await check('contextOf prefers TokenMeter projections', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    store.upsertSummary({ sessionId: 's1', updatedAt: 1, running: false, blank: false, cwd: 'D:\\proj' })
    const service = new SessionService({
      bridge: {
        defaultModel: () => null,
        sandboxWorkspaceRoot: () => undefined,
        sessionProjections: async () => ({
          asOfSeq: 10,
          values: {
            contextPressure: { pressureTokens: 120000, projectedTokens: 123456, contextWindow: 1000000 },
            contextBreakdown: { systemTokens: 8000, toolsTokens: 12000, messageTokens: 103456 },
            modelSelection: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
          },
        }),
        sessionEvents: async () => ({ records: [], hasMore: false }),
      },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    const context = await service.contextOf('s1')
    assert.equal(context.usedTokens, 123456)
    assert.equal(context.pressureTokens, 120000)
    assert.equal(context.projectedTokens, 123456)
    assert.equal(context.contextWindow, 1000000)
    assert.equal(context.percent, 12)
    assert.deepEqual(context.breakdown, { systemTokens: 8000, toolsTokens: 12000, messageTokens: 103456 })
    assert.equal(context.model.provider, 'opencode-go')
    assert.equal(context.model.model, 'deepseek-v4.1-flash')
    return `used=${context.usedTokens} percent=${context.percent}% model=${context.model.model}`
  })
  await check('contextOf falls back to the transcript scan', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    store.upsertSummary({ sessionId: 'cold', updatedAt: 1, running: false, blank: false, cwd: 'D:\\proj' })
    const records = [
      { event: ev(1, 'request/context', { provider: 'p', model: 'm', contextWindow: 200000 }) },
      {
        event: ev(2, 'assistant/message', {
          turn: 1,
          step: 1,
          message: { id: 'a', role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', provider: 'p', model: 'm' } },
          usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 30 },
        }),
      },
    ]
    const service = new SessionService({
      bridge: {
        defaultModel: () => null,
        sandboxWorkspaceRoot: () => undefined,
        sessionAddress: (_row, sessionId) => ({ kind: 'session', sessionId }),
        sessionProjections: async () => null,
        sessionEvents: async () => ({ records, hasMore: false }),
      },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    const context = await service.contextOf('cold')
    assert.equal(context.pressureTokens, 1230, 'input + cacheRead + cacheWrite')
    assert.equal(context.usedTokens, 1230)
    assert.equal(context.contextWindow, 200000)
    assert.equal(context.percent, 1)
    assert.equal(context.model.provider, 'p')
    const empty = new GatewayStore({ emit: () => {} })
    empty.upsertSummary({ sessionId: 'blank', updatedAt: 1, running: false, blank: false })
    const emptyService = new SessionService({
      bridge: {
        defaultModel: () => null,
        sandboxWorkspaceRoot: () => undefined,
        sessionProjections: async () => null,
        sessionEvents: async () => ({ records: [], hasMore: false }),
      },
      store: empty,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    assert.equal(await emptyService.contextOf('blank'), null, 'no usage and no window → null')
    return `fallback pressure=${context.pressureTokens} window=${context.contextWindow}`
  })
  await check('composer catalog localizes, filters and groups commands', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    store.upsertSummary({ sessionId: 's1', updatedAt: 1, running: false, blank: false, cwd: 'D:\\proj' })
    const descriptors = [
      { definitionId: '@deepseek-ai/dsh-command-compact', name: 'compact', description: 'compress the context' },
      { definitionId: '@deepseek-ai/dsh-command-goal', name: 'goal', description: 'goal', input: { hint: '<目标描述>' } },
      { definitionId: '@deepseek-ai/dsh-command-feedback', name: 'feedback', description: 'feedback', input: { hint: '<反馈内容>' } },
      { definitionId: '@deepseek-ai/dsh-plan-mode', name: 'plan', description: 'plan', input: { hint: '<计划>' } },
      { definitionId: '@deepseek-ai/dsh-permission-presets', name: 'permission', description: 'desktop popup' },
      { definitionId: '@deepseek-ai/dsh-session-log-export', name: 'export', description: 'desktop popup' },
      { name: 'model', description: 'desktop popup' },
      { definitionId: '@acme/dsh-deploy', name: 'deploy', description: 'Run deployment', input: { hint: '<env>' } },
      { name: 'custom', description: 'plain custom command' },
      // Live FastFollow contribution: no definitionId, needs input, untranslated name.
      { name: 'computer-use', description: 'Toggle computer use', input: { hint: '[off|message]' } },
    ]
    const service = new SessionService({
      bridge: {
        defaultModel: () => null,
        sandboxWorkspaceRoot: () => undefined,
        liveAgent: () => ({ id: 'agent' }),
        has: (name) => name === 'commands' || name === 'sessionSkillCatalog',
        commandsList: () => descriptors,
        skillCatalog: async () => [{ name: 'office-xlsx', description: 'Excel tables', modelInvocable: true }],
      },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    const catalog = await service.composerCatalog('s1')
    const names = catalog.commands.map((command) => command.name)
    for (const hidden of ['permission', 'export', 'model']) assert.equal(names.includes(hidden), false, `hidden command ${hidden} filtered`)
    const compact = catalog.commands.find((command) => command.name === 'compact')
    assert.equal(compact.title, '压缩上下文')
    assert.equal(compact.needsInput, false)
    assert.equal(compact.group, 'command')
    const goal = catalog.commands.find((command) => command.name === 'goal')
    assert.equal(goal.title, '目标')
    assert.equal(goal.needsInput, true)
    assert.equal(goal.hint, '<目标描述>')
    const deploy = catalog.commands.find((command) => command.name === 'deploy')
    assert.equal(deploy.group, 'plugin')
    assert.equal(deploy.plugin, 'dsh-deploy')
    const plain = catalog.commands.find((command) => command.name === 'custom')
    assert.equal(plain.group, 'plugin', 'every non-core command is a plugin row')
    assert.equal(plain.title, 'custom')
    assert.equal(plain.plugin, 'custom')
    const computerUseSource = descriptors.find((descriptor) => descriptor.name === 'computer-use')
    assert.equal(Object.hasOwn(computerUseSource, 'definitionId'), false, 'live computer-use descriptor carries no definitionId')
    const computerUse = catalog.commands.find((command) => command.name === 'computer-use')
    assert.equal(computerUse.group, 'plugin')
    assert.equal(computerUse.title, '电脑操作')
    assert.equal(computerUse.description, '开启或关闭 Computer Use')
    assert.equal(computerUse.hint, '[off|message]')
    assert.equal(computerUse.needsInput, true)
    assert.equal(computerUse.plugin, 'FastFollow')
    const pluginOrder = catalog.commands.filter((command) => command.group === 'plugin').map((command) => command.plugin)
    assert.deepEqual(pluginOrder, ['custom', 'dsh-deploy', 'FastFollow'], 'plugin rows group by plugin label')
    const commandNames = catalog.commands.filter((command) => command.group === 'command').map((command) => command.name)
    assert.deepEqual(commandNames, ['compact', 'goal', 'plan', 'feedback'], 'only the four core commands stay group command')
    const pluginIndex = catalog.commands.findIndex((command) => command.group === 'plugin')
    const lastCommandIndex = catalog.commands.map((command) => command.group).lastIndexOf('command')
    assert.ok(pluginIndex > lastCommandIndex, 'first-party command group sorts before plugin group')
    const firstPartyOrder = catalog.commands
      .filter((command) => ['compact', 'goal', 'plan', 'feedback'].includes(command.name))
      .map((command) => command.name)
    assert.deepEqual(firstPartyOrder, ['compact', 'goal', 'plan', 'feedback'], 'desktop first-party order')
    assert.equal(catalog.skills.length, 1)
    assert.equal(catalog.skills[0].title, 'office-xlsx')
    assert.equal(catalog.skills[0].modelInvocable, true)
    return `${names.join(',')} + ${catalog.skills.length} skill`
  })
  await check('composer catalog works cold with the static fallback', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    store.upsertSummary({ sessionId: 'cold', updatedAt: 1, running: false, blank: false })
    const service = new SessionService({
      bridge: {
        defaultModel: () => null,
        sandboxWorkspaceRoot: () => undefined,
        liveAgent: () => undefined,
        has: (name) => name === 'sessionSkillCatalog',
        skillCatalog: async () => ({ skills: [] }),
      },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    const catalog = await service.composerCatalog('cold')
    assert.deepEqual(catalog.commands.map((command) => command.name), ['compact', 'goal', 'plan', 'feedback'], 'desktop order')
    assert.ok(catalog.commands.every((command) => command.group === 'command'))
    return 'cold fallback: compact/goal/plan/feedback'
  })
  await check('transcript folds command run/done into notices', async () => {
    const { foldTranscript } = await import(new URL('../plugin/lib/transcript.js', import.meta.url).href)
    const events = [
      ev(1, 'command/run', { commandId: 'c1', name: 'compact', source: { kind: 'user' } }),
      ev(2, 'command/done', { commandId: 'c1', kind: 'success', text: '已压缩 3 条消息' }),
      ev(3, 'command/run', { commandId: 'c2', name: 'goal', source: { kind: 'user' } }),
      ev(4, 'command/done', { commandId: 'c2', kind: 'error', text: '缺少参数' }),
      ev(5, 'command/run', { commandId: 'c3', name: 'plan', source: { kind: 'user' } }),
    ]
    const folded = foldTranscript(events, { sessionId: 's1', notices: 'essential' })
    const done = folded.items.find((item) => item.id === 'cmd_c1')
    assert.equal(done.role, 'system')
    assert.equal(done.status, 'complete')
    assert.equal(done.blocks[0].type, 'notice')
    assert.equal(done.blocks[0].level, 'info')
    assert.equal(done.blocks[0].text, '/compact 已完成：已压缩 3 条消息')
    const failed = folded.items.find((item) => item.id === 'cmd_c2')
    assert.equal(failed.status, 'error')
    assert.equal(failed.blocks[0].level, 'error')
    assert.equal(failed.blocks[0].text, '/goal 失败：缺少参数')
    const running = folded.items.find((item) => item.id === 'cmd_c3')
    assert.equal(running.status, 'running')
    assert.equal(running.blocks[0].text, '/plan 执行中…')
    return 'run/done merged per commandId; error + running states'
  })
  await check('executeCommandLine validates and admits asynchronously', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    store.upsertSummary({ sessionId: 's1', updatedAt: 1, running: false, blank: false })
    const executed = []
    const definitions = {
      compact: { definitionId: '@deepseek-ai/dsh-command-compact', name: 'compact' },
      permission: { definitionId: '@deepseek-ai/dsh-permission-presets', name: 'permission' },
    }
    const service = new SessionService({
      bridge: {
        defaultModel: () => null,
        sandboxWorkspaceRoot: () => undefined,
        liveAgent: () => ({ id: 'agent' }),
        resolveAgent: async () => ({ agent: { id: 'resumed-agent' } }),
        has: () => true,
        commandFind: (_agent, name) => definitions[name],
        executeCommand: async (_agent, line) => {
          executed.push(line)
          return { commandId: 'cmd-1', result: { kind: 'success' } }
        },
      },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    assert.deepEqual(await service.executeCommandLine('s1', 'compact'), { ok: false, code: 'unknown_command' })
    assert.deepEqual(await service.executeCommandLine('s1', '/nope'), { ok: false, code: 'unknown_command' })
    assert.deepEqual(await service.executeCommandLine('s1', '/permission'), { ok: false, code: 'unknown_command' })
    const admitted = await service.executeCommandLine('s1', '/compact')
    assert.deepEqual(admitted, { ok: true, accepted: true })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(executed, ['/compact'])
    return `validation ok; admitted ${executed[0]}`
  })

  group('offline: SSE socket timeout immunity')
  await check('SSE attaches survive a server-level socket idle timeout', async () => {
    const { SseHub } = await import(new URL('../plugin/lib/sse.js', import.meta.url).href)
    const hub = new SseHub({ heartbeatMs: 60, logger: () => {} })
    let timedOut = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/events') hub.attach(req, res, {})
      else {
        res.writeHead(204)
        res.end()
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    server.setTimeout(150)
    server.on('timeout', (socket) => {
      timedOut += 1
      socket.destroy()
    })
    const port = server.address().port
    const controller = new AbortController()
    let reading
    try {
      const response = await fetch(`http://127.0.0.1:${port}/events`, { signal: controller.signal })
      assert.equal(response.status, 200)
      assert.match(String(response.headers.get('content-type')), /text\/event-stream/)
      const reader = response.body.getReader()
      let pings = 0
      let closed = false
      const decoder = new TextDecoder()
      let buffer = ''
      reading = (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) {
              closed = true
              return
            }
            buffer += decoder.decode(value, { stream: true })
            let split
            while ((split = buffer.indexOf('\n\n')) !== -1) {
              const frame = buffer.slice(0, split)
              buffer = buffer.slice(split + 2)
              if (frame.includes('event: ping')) pings += 1
            }
          }
        } catch {
          // Cleanup aborts the stream.
        }
      })()
      await new Promise((resolve) => setTimeout(resolve, 800)) // > 5× the 150ms socket timeout
      assert.equal(closed, false, 'SSE stream survived past the socket idle timeout')
      assert.equal(timedOut, 0, 'no socket timeout fired for the SSE socket')
      assert.ok(pings >= 3, `heartbeat pings kept flowing (got ${pings})`)
      controller.abort()
      await reading
      return `${pings} pings over 800ms; 150ms socket timeout fired ${timedOut}×`
    } finally {
      controller.abort()
      if (reading !== undefined) await reading.catch(() => {})
      hub.dispose()
      await new Promise((resolve) => server.close(resolve))
    }
  })
  await check('gateway timeout policy uses HTTP request budgets, not socket idle timeout', async () => {
    const gateway = await import(new URL('../plugin/lib/gateway.js', import.meta.url).href)
    const server = http.createServer()
    try {
      assert.equal(typeof gateway.configureGatewayTimeouts, 'function')
      gateway.configureGatewayTimeouts(server)
      assert.equal(server.timeout, 0, 'no socket idle timeout')
      assert.ok(server.requestTimeout >= 10 * 60_000, 'whole-request receipt budget covers slow big uploads')
      assert.ok(server.headersTimeout > 0 && server.headersTimeout <= server.requestTimeout)
      assert.ok(server.keepAliveTimeout > 0)
      return `requestTimeout=${server.requestTimeout}ms headersTimeout=${server.headersTimeout}ms keepAliveTimeout=${server.keepAliveTimeout}ms socketTimeout=${server.timeout}`
    } finally {
      server.close()
    }
  })

  group('offline: list grouping fallback')
  await check('sessions group by cwd when the registry is empty', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    const service = new SessionService({
      bridge: { defaultModel: () => null, sandboxWorkspaceRoot: () => undefined },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    store.upsertSummary({ sessionId: 's1', updatedAt: 200, running: false, blank: false, cwd: 'D:\\proj\\alpha' })
    store.upsertSummary({ sessionId: 's3', updatedAt: 150, running: false, blank: true, cwd: 'D:\\proj\\alpha' })
    store.upsertSummary({ sessionId: 's2', updatedAt: 100, running: false, blank: false, cwd: 'D:\\proj\\beta' })
    store.upsertSummary({ sessionId: 's4', updatedAt: 50, running: false, blank: false })
    const snapshot = await service.buildList()
    assert.deepEqual(snapshot.workspaces.map((workspace) => workspace.title), ['alpha', 'beta', '未分组'])
    assert.equal(snapshot.workspaces[0].id, 'dir:D:\\proj\\alpha')
    assert.deepEqual(snapshot.workspaces[0].sessionIds, ['s1', 's3'])
    assert.equal(snapshot.workspaces[2].id, null)
    assert.equal(snapshot.sessions.length, 4)
    const s3 = snapshot.sessions.find((session) => session.id === 's3')
    assert.equal(s3.blank, true)
    assert.equal(s3.cwd, 'D:\\proj\\alpha')
    assert.equal(s3.workspaceId, 'dir:D:\\proj\\alpha')
    return snapshot.workspaces.map((workspace) => `${workspace.title}(${workspace.sessionIds.length})`).join(' ')
  })
  await check('registered workspaces absorb strays into one ungrouped group (DSH 0.3)', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    const service = new SessionService({
      bridge: { defaultModel: () => null, sandboxWorkspaceRoot: () => undefined },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    store.workspaces.items = [
      { workspaceId: 'ws-alpha', title: 'alpha', path: 'D:\\proj\\alpha', sessionIds: ['a1', 'a2', 'ghost'] },
      { workspaceId: 'ws-beta', title: 'beta', path: 'D:\\proj\\beta', sessionIds: ['b1'] },
    ]
    store.workspaces.pinned.add('a2')
    store.upsertSummary({ sessionId: 'a1', updatedAt: 100, running: false, blank: false, cwd: 'D:\\proj\\alpha' })
    store.upsertSummary({ sessionId: 'a2', updatedAt: 50, running: false, blank: false, cwd: 'D:\\proj\\alpha' })
    store.upsertSummary({ sessionId: 'b1', updatedAt: 90, running: false, blank: false, cwd: 'D:\\proj\\beta' })
    // Strays share registered cwds: with a registry they must go to 未分组,
    // never to a second same-named cwd group.
    store.upsertSummary({ sessionId: 'stray1', updatedAt: 300, running: false, blank: false, cwd: 'D:\\proj\\alpha' })
    store.upsertSummary({ sessionId: 'stray2', updatedAt: 200, running: false, blank: false, cwd: 'D:\\proj\\beta' })
    store.upsertSummary({ sessionId: 'stray3', updatedAt: 10, running: false, blank: false })
    const snapshot = await service.buildList()
    assert.deepEqual(snapshot.workspaces.map((workspace) => workspace.title), ['alpha', 'beta', '未分组'])
    assert.deepEqual(snapshot.workspaces[0].sessionIds, ['a2', 'a1'], 'pinned first, then updatedAt')
    assert.deepEqual(snapshot.workspaces[1].sessionIds, ['b1'])
    const ungrouped = snapshot.workspaces[2]
    assert.equal(ungrouped.id, null)
    assert.equal(ungrouped.path, null)
    assert.equal(ungrouped.title, '未分组')
    assert.deepEqual(ungrouped.sessionIds, ['stray1', 'stray2', 'stray3'], 'stray order: pinned-first then updatedAt')
    assert.equal(snapshot.workspaces.filter((workspace) => workspace.id === null).length, 1, 'one ungrouped group')
    assert.equal(snapshot.workspaces.some((workspace) => String(workspace.id).startsWith('dir:')), false, 'no cwd fallback groups while registered workspaces exist')
    const grouped = snapshot.workspaces.flatMap((workspace) => workspace.sessionIds)
    assert.equal(grouped.length, snapshot.sessions.length, 'every session grouped exactly once')
    assert.equal(new Set(grouped).size, grouped.length, 'no duplicate session ids')
    assert.deepEqual([...grouped].sort(), ['a1', 'a2', 'b1', 'stray1', 'stray2', 'stray3'], 'no session lost')
    assert.equal(snapshot.sessions.find((session) => session.id === 'stray1').workspaceId, null, 'stray summary workspaceId is null')
    assert.equal(snapshot.sessions.find((session) => session.id === 'a1').workspaceId, 'ws-alpha')
    return `alpha(${snapshot.workspaces[0].sessionIds.length}) beta(${snapshot.workspaces[1].sessionIds.length}) 未分组(${ungrouped.sessionIds.length})`
  })
  await check('side-origin conversations stay out of the sidebar list', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    const service = new SessionService({
      bridge: { defaultModel: () => null, sandboxWorkspaceRoot: () => undefined },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    store.workspaces.items = [{ workspaceId: 'ws-1', title: 'alpha', path: 'D:\\proj\\alpha', sessionIds: ['a1', 'side1'] }]
    store.upsertSummary({ sessionId: 'a1', updatedAt: 100, running: false, blank: false, cwd: 'D:\\proj\\alpha' })
    store.upsertSummary({ sessionId: 'side1', updatedAt: 999, running: false, blank: false, cwd: 'D:\\proj\\alpha', origin: 'side', parentSessionId: 'a1' })
    store.upsertSummary({ sessionId: 'side-stray', updatedAt: 999, running: false, blank: false, cwd: 'D:\\proj\\alpha', origin: 'side', parentSessionId: 'a1' })
    const snapshot = await service.buildList()
    assert.deepEqual(snapshot.sessions.map((session) => session.id), ['a1'])
    assert.deepEqual(snapshot.workspaces[0].sessionIds, ['a1'], 'side rows are not counted as workspace members')
    assert.equal(snapshot.workspaces.some((workspace) => (workspace.sessionIds ?? []).includes('side-stray')), false)
    const archivedView = await service.buildList({ archived: true })
    assert.equal(archivedView.sessions.some((session) => session.id === 'side1' || session.id === 'side-stray'), false, 'side rows stay hidden in archived view too')
    return 'origin=side excluded (desktop sessionVisible parity)'
  })
  await check('authoritative title/model beat stale projection hints', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    const service = new SessionService({
      bridge: { defaultModel: () => ({ provider: 'default', model: 'default' }), sandboxWorkspaceRoot: () => undefined },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    store.upsertSummary({
      sessionId: 's1',
      updatedAt: 100,
      running: false,
      blank: false,
      cwd: 'D:\\proj',
      projections: { kind: 'cached', asOfSeq: 1, values: { title: '旧标题', modelSelection: { provider: 'old', model: 'old' } } },
    })
    store.setTitle('s1', '新标题')
    store.setModel('s1', { provider: 'new', model: 'new-model', reasoningEffort: 'max' })
    const row = store.session('s1')
    const summary = service.summaryObject(row, 'dir:D:\\proj')
    assert.equal(summary.title, '新标题')
    assert.equal(summary.model.provider, 'new')
    assert.equal(summary.model.model, 'new-model')
    const detailTitle = service.titleOf(row, 's1')
    assert.equal(detailTitle, '新标题')
    return `title=${summary.title} model=${summary.model.provider}/${summary.model.model}`
  })

  group('offline: blank reconciliation (agent-created sessions)')
  await check('preview content clears the list blank bit', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    const service = new SessionService({
      bridge: { defaultModel: () => null, sandboxWorkspaceRoot: () => undefined },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    store.upsertSummary({ sessionId: 'agent-made', updatedAt: 100, running: false, blank: true, cwd: 'D:\\proj' })
    const before = (await service.buildList()).sessions.find((session) => session.id === 'agent-made')
    assert.equal(before.blank, true, 'no preview → still blank (hidden on the phone)')
    store.setPreview('agent-made', '【代码审查agent】报告已交主控，原地待命。', 'assistant')
    const after = (await service.buildList()).sessions.find((session) => session.id === 'agent-made')
    assert.equal(after.blank, false, 'preview content → no longer blank (shown on the phone)')
    assert.equal(after.lastPreview, '【代码审查agent】报告已交主控，原地待命。')
    return `blank ${before.blank} -> ${after.blank}`
  })
  await check('activity / running / engagement clear the blank bit', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const store = new GatewayStore({ emit: () => {} })
    store.upsertSummary({ sessionId: 'activity', updatedAt: 10, running: false, blank: true })
    store.setActivity('activity', 20)
    assert.equal(store.session('activity').blank, false, 'activity clears blank')
    store.upsertSummary({ sessionId: 'running', updatedAt: 10, running: false, blank: true })
    store.setRunning('running', true)
    assert.equal(store.session('running').blank, false, 'running clears blank')
    store.upsertSummary({ sessionId: 'engaged', updatedAt: 10, running: false, blank: true })
    store.markEngaged('engaged')
    assert.equal(store.session('engaged').blank, false, 'markEngaged clears blank')
    store.upsertSummary({ sessionId: 'preview', updatedAt: 10, running: false, blank: true })
    store.setPreview('preview', '内容', 'user')
    assert.equal(store.session('preview').blank, false, 'preview clears blank')
    store.upsertSummary({ sessionId: 'empty', updatedAt: 10, running: false, blank: true })
    assert.equal(store.session('empty').blank, true, 'untouched empty session stays blank')
    return 'activity/running/engaged/preview clear; untouched stays blank'
  })

  group('offline: per-session model resolution')
  await check('modelSelection wire view resolves the session model', async () => {
    const { GatewayStore } = await import(new URL('../plugin/lib/store.js', import.meta.url).href)
    const { SessionService, projectionModel } = await import(new URL('../plugin/lib/sessions.js', import.meta.url).href)
    // Host wire view is `{lastUsed, next}`; `next = pending ?? lastUsed`.
    assert.equal(
      projectionModel({ lastUsed: { provider: 'p', model: 'm1' }, next: { provider: 'p', model: 'm2' } }).model,
      'm2',
      'next wins',
    )
    assert.equal(
      projectionModel({ lastUsed: { provider: 'p', model: 'm1' }, next: null }).model,
      'm1',
      'lastUsed when nothing pending',
    )
    assert.equal(projectionModel({ provider: 'p', model: 'm3', reasoningEffort: 'max' }).reasoningEffort, 'max')
    const store = new GatewayStore({ emit: () => {} })
    const service = new SessionService({
      bridge: { defaultModel: () => ({ provider: 'default', model: 'glm-5.3' }), sandboxWorkspaceRoot: () => undefined },
      store,
      interactions: { pendingFor: () => ({ approvals: [], questions: [] }) },
      token: () => 'selftest-token',
      logger: () => {},
    })
    store.upsertSummary({ sessionId: 'row-projected', updatedAt: 1, running: false, blank: false })
    store.upsertSummary({
      sessionId: 'row-projected-2',
      updatedAt: 2,
      running: false,
      blank: false,
      projections: { kind: 'cached', asOfSeq: 1, values: { modelSelection: { lastUsed: { provider: 'qianfan', model: 'deepseek-v4.1-flash' }, next: null } } },
    })
    service.projectionValues.set('row-projected', {
      modelSelection: { lastUsed: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }, next: null },
    })
    assert.equal(
      service.modelOf(store.session('row-projected'), 'row-projected').model,
      'deepseek-v4.1-flash',
      'exact projection values win over the deployment default',
    )
    assert.equal(
      service.modelOf(store.session('row-projected-2'), 'row-projected-2').model,
      'deepseek-v4.1-flash',
      'cached list projection also unwraps',
    )
    store.setModel('row-projected', { provider: 'opencode-go', model: 'glm-5.3', reasoningEffort: 'max' })
    assert.equal(
      service.modelOf(store.session('row-projected'), 'row-projected').model,
      'glm-5.3',
      'a live switch wins over the projection',
    )
    return 'next/lastUsed unwrap + exact/cached projection + live switch precedence'
  })
}

// ---------------------------------------------------------------------------
// Integration checks
// ---------------------------------------------------------------------------

/** Run the live-gateway suite. @returns {Promise<void>} resolves when done. */
async function integrationSuite() {
  assert.ok(TOKEN !== undefined && TOKEN.length >= 32, 'pairing token is missing (pass --token or check ~/.dsh/dsh-remote/state.json)')
  console.log(`base=${BASE} token=${TOKEN.slice(0, 6)}… write=${WRITE ? 'yes' : 'no (--write to enable)'}`)

  group('health & capabilities')
  await check('GET /health (no token)', async () => {
    const response = await request('GET', '/api/v1/health')
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.protocol, 1)
    return `version=${response.json.version} host=${response.json.hostName}`
  })
  await check('GET /server advertises capabilities', async () => {
    const response = await request('GET', '/api/v1/server', { token: TOKEN })
    assert.equal(response.status, 200)
    const server = response.json
    for (const feature of ['approvals', 'questions', 'uploads', 'downloads', 'deliverables', 'modelSwitch', 'createSession']) {
      assert.equal(server.features?.[feature], true, `features.${feature}=${String(server.features?.[feature])}`)
    }
    assert.ok(['auto', 'always', 'never'].includes(server.approvalMode), `approvalMode=${String(server.approvalMode)}`)
    assert.ok(server.limits?.maxUploadBytes > 0)
    return `approvalMode=${server.approvalMode} features=${Object.keys(server.features ?? {}).length} defaults=${JSON.stringify(server.defaults)}`
  })
  await check('401 without token', async () => {
    const response = await request('GET', '/api/v1/sessions')
    assert.equal(response.status, 401)
    assert.equal(response.json?.error?.code, 'unauthorized')
    return 'unauthorized envelope'
  })

  group('sessions list')
  let snapshot
  await check('GET /sessions snapshot shape', async () => {
    const response = await request('GET', '/api/v1/sessions', { token: TOKEN })
    assert.equal(response.status, 200)
    snapshot = response.json
    assert.equal(typeof snapshot.rev, 'number')
    assert.ok(Array.isArray(snapshot.workspaces))
    assert.ok(Array.isArray(snapshot.sessions))
    for (const workspace of snapshot.workspaces) {
      assert.equal(typeof workspace.id === 'string' || workspace.id === null, true)
      assert.ok(Array.isArray(workspace.sessionIds))
    }
    const order = snapshot.workspaces.flatMap((workspace) => workspace.sessionIds)
    assert.equal(order.length, snapshot.sessions.length, 'every grouped session appears once')
    for (let index = 0; index < snapshot.sessions.length; index += 1) {
      const session = snapshot.sessions[index]
      assert.equal(typeof session.id, 'string')
      assert.equal(typeof session.title, 'string')
      assert.ok(SESSION_STATUS.has(session.status), `status ${String(session.status)}`)
      assert.equal(typeof session.createdAt, 'number')
      assert.equal(typeof session.updatedAt, 'number')
      assert.equal(typeof session.pinned, 'boolean')
      assert.equal(typeof session.archived, 'boolean')
      assert.equal(typeof session.blank, 'boolean', 'blank flag')
      assert.ok(session.cwd === null || typeof session.cwd === 'string', 'cwd is string|null')
      assert.equal(typeof session.isSubagent, 'boolean')
      if (session.isSubagent === true) {
        assert.equal(session.subagent, true)
        assert.equal(session.origin, 'subagent')
        assert.equal(session.readOnly, true)
        assert.equal(typeof session.parentSessionId, 'string', 'subagent row carries its parent')
        assert.equal(session.pinned, false)
        assert.equal(session.archived, false)
      } else {
        assert.equal(session.readOnly, false)
      }
      assert.equal(session.id, order[index], `sessions[${index}] matches grouped order`)
      assert.ok(session.workspaceId === null || typeof session.workspaceId === 'string')
      const owner = snapshot.workspaces.find((workspace) => workspace.sessionIds.includes(session.id))
      assert.ok(owner !== undefined, `session ${session.id} belongs to a group`)
      assert.equal(session.workspaceId, owner.id, `workspaceId matches its owning group (${String(owner.id)})`)
      if (typeof session.lastPreview === 'string') {
        assert.ok(!/\*\*|\]\(|```|^\s*\|/m.test(session.lastPreview), `preview is plain text: ${session.lastPreview.slice(0, 80)}`)
      }
    }
    const registeredGroups = snapshot.workspaces.filter((workspace) => workspace.id !== null && String(workspace.id).startsWith('dir:') === false)
    const dirGroups = snapshot.workspaces.filter((workspace) => String(workspace.id).startsWith('dir:'))
    const ungroupedGroups = snapshot.workspaces.filter((workspace) => workspace.id === null)
    assert.ok(ungroupedGroups.length <= 1, 'at most one ungrouped group')
    if (registeredGroups.length > 0) {
      // DSH 0.3 desktop `groupByWorkspace`: registered Workspaces + one 未分组
      // group; cwd `dir:` groups are fallback-only (empty registry).
      assert.equal(dirGroups.length, 0, 'registered workspaces suppress cwd fallback groups')
      for (const group of ungroupedGroups) {
        assert.equal(group.title, '未分组')
        assert.equal(group.path, null)
      }
    }
    return `${snapshot.workspaces.length} groups (${registeredGroups.length} registered, ${dirGroups.length} dir, ${ungroupedGroups.length} ungrouped), ${snapshot.sessions.length} sessions, rev=${snapshot.rev}`
  })
  let target
  await check('select a real session', async () => {
    target = snapshot.sessions[0]
    assert.ok(target !== undefined, 'no session available to inspect')
    return `session=${target.id} (${target.status})`
  })

  group('subagent classification (origin-only)')
  /** Seeded child fixture: desktop shows it as an ordinary session. */
  const SEEDED_ID = 'session-c8b1e7b0-cae2-4dba-8ee1-8bc2103a51ce'
  const SEEDED_PARENT_ID = 'session-69fa2b7c-9d3e-4079-b166-e4b2184e85a3'
  /** @type {object | undefined} */
  let seededRow
  /** @type {object | undefined} */
  let trueSubagentRow
  await check('seeded child with parentSession is an ordinary writable session', async () => {
    const response = await request('GET', '/api/v1/sessions?archived=1', { token: TOKEN })
    assert.equal(response.status, 200)
    const rows = response.json?.sessions ?? []
    seededRow = rows.find((session) => session.id === SEEDED_ID)
    if (seededRow === undefined) return 'skipped (fixture not present in this DSH profile)'
    assert.equal(seededRow.subagent, false)
    assert.equal(seededRow.isSubagent, false)
    assert.equal(seededRow.origin, 'session')
    assert.equal(seededRow.readOnly, false)
    assert.equal(seededRow.parentSessionId, SEEDED_PARENT_ID, 'parentSessionId stays an information field')
    assert.equal(seededRow.archived, false)
    const parent = rows.find((session) => session.id === SEEDED_PARENT_ID)
    const parentArchived = parent === undefined ? 'absent' : parent.archived
    if (parent !== undefined) assert.equal(parent.archived, true, 'the seeded parent 69fa is archived in the Host')
    return `设计agent: subagent=false readOnly=false archived=${seededRow.archived}; parent69fa archived=${parentArchived}`
  })
  await check('default list hides the archived seeded parent and keeps 设计agent', async () => {
    if (seededRow === undefined) return 'skipped (fixture missing)'
    const response = await request('GET', '/api/v1/sessions', { token: TOKEN })
    const rows = response.json?.sessions ?? []
    assert.ok(rows.some((session) => session.id === SEEDED_ID), '设计agent is plain-listed')
    assert.ok(!rows.some((session) => session.id === SEEDED_PARENT_ID), 'archived seeded parent is hidden by default')
    const workspace = (response.json?.workspaces ?? []).find((entry) => (entry.sessionIds ?? []).includes(SEEDED_ID))
    assert.ok(workspace !== undefined, '设计agent stays inside its workspace group')
    assert.ok(workspace.sessionIds.length >= 7, `Thomemoria workspace keeps its ordinary sessions (got ${workspace.sessionIds.length})`)
    assert.ok(workspace.sessionIds.every((id) => rows.some((session) => session.id === id)), 'group ids all exist in the list')
    return `${workspace.title}: ${workspace.sessionIds.length} sessions`
  })
  await check('seeded child detail/history are readable without readOnly', async () => {
    if (seededRow === undefined) return 'skipped (fixture missing)'
    const detail = await request('GET', `/api/v1/sessions/${encodeURIComponent(SEEDED_ID)}`, { token: TOKEN })
    assert.equal(detail.status, 200, detail.buffer.toString('utf8').slice(0, 200))
    const session = detail.json?.session
    assert.equal(session.readOnly, false)
    assert.equal(session.subagent, false)
    assert.equal(session.parentSessionId, SEEDED_PARENT_ID)
    const messages = await request('GET', `/api/v1/sessions/${encodeURIComponent(SEEDED_ID)}/messages?limit=30`, { token: TOKEN })
    assert.equal(messages.status, 200, messages.buffer.toString('utf8').slice(0, 200))
    assert.ok((messages.json?.items ?? []).length > 0, 'seeded child history is readable')
    return `${session.title}: detail 200, ${messages.json.items.length} items`
  })
  await check('seeded child write guard is gone (400 not 409 on bad input)', async () => {
    if (seededRow === undefined) return 'skipped (fixture missing)'
    const title = await request('POST', `/api/v1/sessions/${encodeURIComponent(SEEDED_ID)}/title`, { token: TOKEN, body: {} })
    assert.equal(title.status, 400, 'write guard removed: the request reaches payload validation')
    assert.equal(title.json?.error?.code, 'invalid_request')
    const prompt = await request('POST', `/api/v1/sessions/${encodeURIComponent(SEEDED_ID)}/messages`, { token: TOKEN, body: {} })
    assert.equal(prompt.status, 400)
    return 'seeded child is writable (bad body → 400, not 409)'
  })
  await check('seeded parent 69fa remains readable (archived ordinary session)', async () => {
    if (seededRow === undefined) return 'skipped (fixture missing)'
    const detail = await request('GET', `/api/v1/sessions/${encodeURIComponent(SEEDED_PARENT_ID)}`, { token: TOKEN })
    assert.equal(detail.status, 200, detail.buffer.toString('utf8').slice(0, 200))
    assert.equal(detail.json?.session?.readOnly, false)
    assert.equal(detail.json?.session?.subagent, false)
    const messages = await request('GET', `/api/v1/sessions/${encodeURIComponent(SEEDED_PARENT_ID)}/messages?limit=20`, { token: TOKEN })
    assert.equal(messages.status, 200, messages.buffer.toString('utf8').slice(0, 200))
    return `parent detail 200, ${(messages.json?.items ?? []).length} items`
  })
  await check('true Host subagent stays read-only', async () => {
    const list = await request('GET', '/api/v1/sessions?archived=1', { token: TOKEN })
    const rows = list.json?.sessions ?? []
    trueSubagentRow = rows.find((session) => session.subagent === true)
    const count = rows.filter((session) => session.subagent === true).length
    if (trueSubagentRow === undefined) return 'skipped (no origin=subagent session in this profile)'
    const detail = await request('GET', `/api/v1/sessions/${encodeURIComponent(trueSubagentRow.id)}`, { token: TOKEN })
    assert.equal(detail.status, 200, detail.buffer.toString('utf8').slice(0, 200))
    assert.equal(detail.json?.session?.readOnly, true)
    const title = await request('POST', `/api/v1/sessions/${encodeURIComponent(trueSubagentRow.id)}/title`, { token: TOKEN, body: { title: 'x' } })
    assert.equal(title.status, 409, 'true subagent write is refused')
    assert.equal(title.json?.error?.code, 'subagent_read_only')
    return `${count} true subagent rows; sample ${trueSubagentRow.id.slice(0, 16)}… readOnly + 409`
  })
  await check('SSE watch on a true subagent works', async () => {
    if (trueSubagentRow === undefined) return 'skipped (no true subagent)'
    const sse = new SseClient('/api/v1/events', TOKEN)
    try {
      await sse.ready
      await sse.waitFor((event) => event.event === 'hello', 8000)
      const response = await request('POST', '/api/v1/watch', { token: TOKEN, body: { sessionIds: [trueSubagentRow.id] } })
      assert.equal(response.status, 200)
      assert.deepEqual(response.json?.watching, [trueSubagentRow.id])
      const frame = await sse.waitFor(
        (event) => (event.event === 'transcript' && event.json?.sessionId === trueSubagentRow.id)
          || (event.event === 'session' && event.json?.session?.id === trueSubagentRow.id)
          || (event.event === 'sessions' && (event.json?.sessions ?? []).some((session) => session.id === trueSubagentRow.id)),
        12_000,
      )
      return `${frame.event} received for true subagent`
    } finally {
      sse.close()
    }
  })

  group('session detail & models')
  await check('GET /sessions/{id}', async () => {
    if (target === undefined) throw new Error('no target session')
    const response = await request('GET', `/api/v1/sessions/${encodeURIComponent(target.id)}`, { token: TOKEN })
    assert.equal(response.status, 200)
    const session = response.json?.session
    assert.ok(session !== undefined)
    assert.equal(session.id, target.id)
    assert.ok(SESSION_STATUS.has(session.status))
    assert.ok(Array.isArray(session.queue))
    assert.ok(Array.isArray(session.pending?.approvals))
    assert.ok(Array.isArray(session.pending?.questions))
    assert.ok(Array.isArray(session.deliverables))
    for (const deliverable of session.deliverables) {
      assert.equal(typeof deliverable.name, 'string')
      assert.equal(typeof deliverable.downloadUrl, 'string')
    }
    return `queue=${session.queue.length} pendingApprovals=${session.pending.approvals.length} deliverables=${session.deliverables.length}`
  })
  await check('GET /models catalog', async () => {
    const response = await request('GET', '/api/v1/models', { token: TOKEN })
    assert.equal(response.status, 200)
    assert.ok(Array.isArray(response.json?.providers))
    assert.ok(response.json.providers.length > 0)
    const first = response.json.providers[0]
    assert.equal(typeof first.id, 'string')
    assert.ok(Array.isArray(first.models))
    assert.ok(first.models.length > 0)
    assert.equal(typeof first.models[0].id, 'string')
    return `${response.json.providers.length} providers, default=${JSON.stringify(response.json.default)}`
  })

  group('messages page')
  let page
  await check('GET /sessions/{id}/messages?limit=5', async () => {
    if (target === undefined) throw new Error('no target session')
    const response = await request('GET', `/api/v1/sessions/${encodeURIComponent(target.id)}/messages?limit=5`, { token: TOKEN })
    assert.equal(response.status, 200)
    page = response.json
    assert.equal(page.sessionId, target.id)
    assert.ok(Array.isArray(page.items))
    assert.equal(typeof page.hasMore, 'boolean')
    assert.equal(typeof page.oldestSeq, 'number')
    assert.equal(typeof page.revision, 'number')
    for (let index = 0; index < page.items.length; index += 1) {
      assertMessageItem(page.items[index], index)
      if (index > 0) assert.ok(page.items[index].seq >= page.items[index - 1].seq, 'items ascending by seq')
    }
    return `${page.items.length} items, hasMore=${page.hasMore}, revision=${page.revision}`
  })
  await check('older page via before=<seq>', async () => {
    if (target === undefined || page === undefined) throw new Error('no target session')
    if (page.hasMore !== true) return 'skipped (session history has one page only)'
    const response = await request('GET', `/api/v1/sessions/${encodeURIComponent(target.id)}/messages?limit=5&before=${page.oldestSeq}`, { token: TOKEN })
    assert.equal(response.status, 200)
    const older = response.json
    assert.ok(older.items.every((item) => item.seq < page.oldestSeq), 'older page strictly before cut')
    return `${older.items.length} older items, hasMore=${older.hasMore}`
  })

  group('SSE live stream')
  /** @type {SseClient | undefined} */
  let sse
  await check('connect /events → hello', async () => {
    sse = new SseClient('/api/v1/events', TOKEN)
    await sse.ready
    const hello = await sse.waitFor((event) => event.event === 'hello', 8000)
    assert.equal(hello.json?.protocol, 1)
    assert.equal(typeof hello.json?.server?.hostName, 'string')
    await sse.waitFor((event) => event.event === 'sessions', 8000)
    return `connectionId=${hello.json?.connectionId}`
  })
  await check('POST /watch → transcript + session', async () => {
    if (sse === undefined || target === undefined) throw new Error('no SSE stream')
    const response = await request('POST', '/api/v1/watch', { token: TOKEN, body: { sessionIds: [target.id] } })
    assert.equal(response.status, 200)
    assert.equal(response.json?.ok, true)
    assert.deepEqual(response.json?.watching, [target.id])
    const transcriptEvent = await sse.waitFor(
      (event) => (event.event === 'transcript' && event.json?.sessionId === target.id)
        || (event.event === 'session' && event.json?.session?.id === target.id),
      12_000,
    )
    if (transcriptEvent.event === 'transcript') {
      assert.ok(Array.isArray(transcriptEvent.json.items))
      for (let index = 0; index < Math.min(transcriptEvent.json.items.length, 5); index += 1) {
        assertMessageItem(transcriptEvent.json.items[index], index)
      }
    }
    return `${transcriptEvent.event} received for ${target.id}`
  })

  group('uploads & files')
  await check('POST /uploads + GET /attachments', async () => {
    const png = makePng(8, 10)
    const response = await request('POST', '/api/v1/uploads?name=selftest.png&kind=image&mediaType=image%2Fpng', { token: TOKEN, raw: png })
    assert.equal(response.status, 200, `upload status ${response.status} ${response.buffer.toString('utf8').slice(0, 200)}`)
    const attachment = response.json?.attachment
    assert.equal(attachment?.kind, 'image')
    assert.equal(attachment?.size, png.length)
    assert.equal(attachment?.width, 8)
    assert.equal(attachment?.height, 10)
    assert.match(attachment.url, /\/api\/v1\/attachments\//)
    const download = await request('GET', attachment.url, { token: TOKEN })
    assert.equal(download.status, 200)
    assert.equal(download.buffer.length, png.length)
    assert.deepEqual(download.buffer, png)
    return `${attachment.id} ${attachment.width}x${attachment.height} round-trip ok`
  })
  await check('malformed image upload is rejected', async () => {
    const response = await request('POST', '/api/v1/uploads?name=broken.png&kind=image&mediaType=image%2Fpng', { token: TOKEN, raw: BROKEN_PNG })
    assert.equal(response.status, 400, `expected 400, got ${response.status}`)
    assert.equal(response.json?.error?.code, 'invalid_request')
    return 'bad CRC rejected with 400'
  })
  await check('POST /files/resolve + GET /files', async () => {
    const candidates = ['docs/PROTOCOL.md', 'package.json', 'README.md', 'plugin/package.json']
    let chosen
    for (const session of snapshot?.sessions ?? []) {
      if (typeof session.cwd !== 'string' || session.cwd === '') continue
      for (const candidate of candidates) {
        const absolute = path.join(session.cwd, candidate)
        if (fs.existsSync(absolute)) {
          chosen = { sessionId: session.id, relative: candidate, absolute }
          break
        }
      }
      if (chosen !== undefined) break
    }
    if (chosen === undefined) return 'skipped (no session cwd exposes a known fixture file)'
    const resolved = await request('POST', '/api/v1/files/resolve', { token: TOKEN, body: { sessionId: chosen.sessionId, path: chosen.relative } })
    assert.equal(resolved.status, 200, resolved.buffer.toString('utf8').slice(0, 200))
    const file = resolved.json?.file
    assert.equal(typeof file?.downloadUrl, 'string')
    const expected = fs.statSync(chosen.absolute)
    assert.equal(file.size, expected.size)
    const download = await request('GET', file.downloadUrl, { token: TOKEN })
    assert.equal(download.status, 200)
    assert.equal(download.buffer.length, expected.size)
    return `${chosen.relative} (${expected.size} bytes) resolved+downloaded`
  })
  await check('path traversal is refused', async () => {
    if (target === undefined) throw new Error('no target session')
    const response = await request('POST', '/api/v1/files/resolve', { token: TOKEN, body: { sessionId: target.id, path: '../../../../Windows/win.ini' } })
    assert.ok([403, 404].includes(response.status), `expected refusal, got ${response.status}`)
    return `refused with ${response.status}`
  })

  group('interactions surface')
  await check('POST /approvals/{id} on unknown id → 409', async () => {
    const response = await request('POST', '/api/v1/approvals/ap_selftest', { token: TOKEN, body: { decision: 'allow' } })
    assert.equal(response.status, 409)
    assert.equal(response.json?.error?.code, 'conflict')
    return 'conflict envelope'
  })
  await check('POST /questions/{id} on unknown id → 409', async () => {
    const response = await request('POST', '/api/v1/questions/q_selftest', { token: TOKEN, body: { answers: [] } })
    assert.equal(response.status, 409)
    return 'conflict envelope'
  })

  group('device registration hygiene')
  await check('browser test registrations are ignored, phone is stored and removable', async () => {
    const browserAttempt = await request('POST', '/api/v1/devices', {
      token: TOKEN,
      headers: { 'x-dsh-device-id': 'selftest-browser-device' },
      body: { name: 'Win32', platform: 'android' },
    })
    assert.equal(browserAttempt.status, 200)
    assert.equal(browserAttempt.json?.registered, false, 'Win32 must not register')
    const noPlatform = await request('POST', '/api/v1/devices', {
      token: TOKEN,
      headers: { 'x-dsh-device-id': 'selftest-no-platform' },
      body: { name: 'Pixel 9' },
    })
    assert.equal(noPlatform.json?.registered, false, 'missing platform must not register')
    const phone = await request('POST', '/api/v1/devices', {
      token: TOKEN,
      headers: { 'x-dsh-device-id': 'selftest-phone-device' },
      body: { name: '自检 Pixel 9', platform: 'android' },
    })
    assert.equal(phone.json?.registered, true, 'phone registration accepted')
    const panel = await fetch(`${BASE}/api/v1/desktop/panel`, { headers: { origin: 'null' } })
    assert.equal(panel.status, 200)
    const snapshot = await panel.json()
    assert.ok(Array.isArray(snapshot.devices))
    assert.ok(snapshot.devices.some((device) => device.id === 'selftest-phone-device'), 'panel lists the phone')
    assert.ok(!snapshot.devices.some((device) => device.id === 'selftest-browser-device'), 'panel never lists the browser')
    const removed = await request('POST', '/api/v1/desktop/panel', {
      headers: { 'x-dsh-panel': '1', origin: 'null' },
      body: { action: 'removeDevice', deviceId: 'selftest-phone-device' },
    })
    assert.equal(removed.status, 200)
    assert.equal(removed.json?.ok, true)
    return 'browser=ignored, phone=listed+removed'
  })

  await check('panel CORS allows shell origin, rejects web origins', async () => {
    const shell = await request('GET', '/api/v1/desktop/panel', { headers: { origin: 'dsh-app://app' } })
    assert.equal(shell.status, 200, 'Electron shell origin allowed')
    assert.equal(shell.headers.get('access-control-allow-origin'), 'dsh-app://app')
    const loopback = await request('GET', '/api/v1/desktop/panel', { headers: { origin: 'http://127.0.0.1:61737' } })
    assert.equal(loopback.status, 200, 'loopback http origin allowed')
    const evil = await request('GET', '/api/v1/desktop/panel', { headers: { origin: 'https://evil.example.com' } })
    assert.equal(evil.status, 403, 'external web origin rejected')
    const lan = await request('GET', '/api/v1/desktop/panel', { headers: { origin: 'http://192.168.0.133:61737' } })
    assert.equal(lan.status, 403, 'LAN http origin rejected')
    const preflight = await request('OPTIONS', '/api/v1/desktop/panel', {
      headers: {
        origin: 'dsh-app://app',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-dsh-panel',
      },
    })
    assert.equal(preflight.status, 204, 'preflight answered')
    assert.match(String(preflight.headers.get('access-control-allow-headers')), /x-dsh-panel/)
    return 'dsh-app/loopback 200, evil/LAN 403, preflight 204'
  })

  group('LAN pairing & discovery')
  await check('pairing payload carries multi-address urls', async () => {
    const response = await request('GET', '/api/v1/pairing', { token: TOKEN })
    assert.equal(response.status, 200)
    const snapshot = response.json
    assert.ok(Array.isArray(snapshot.urls) && snapshot.urls.length >= 1, 'urls array present')
    assert.equal(snapshot.preferredUrl, snapshot.urls[0], 'preferredUrl is the first candidate')
    const payload = String(snapshot.qrPayload)
    assert.match(payload, /^dshremote:\/\/pair\?/)
    const params = new URLSearchParams(payload.slice(payload.indexOf('?') + 1))
    assert.equal(params.get('v'), '1')
    assert.equal(params.get('u'), snapshot.preferredUrl)
    assert.equal(params.get('t'), TOKEN)
    const urls = String(params.get('urls') ?? '').split(',')
    assert.deepEqual(urls, snapshot.urls, 'QR urls list matches snapshot')
    assert.ok(urls.includes(snapshot.preferredUrl), 'preferred URL is part of the candidate list')
    return `${urls.length} candidate URL(s) in pairing payload`
  })
  await check('UDP 8766 discovery answers a real probe', async () => {
    const discovery = await import(new URL('../plugin/lib/discovery.js', import.meta.url).href)
    /**
     * Send one UDP probe and wait for an optional reply.
     * @param {string} payload ASCII payload.
     * @param {number} waitMs wait budget.
     * @returns {Promise<string | undefined>} reply text.
     */
    const probe = async (payload, waitMs) => {
      const client = dgram.createSocket('udp4')
      const reply = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(undefined), waitMs)
        client.once('message', (message) => {
          clearTimeout(timer)
          resolve(message.toString('utf8'))
        })
        client.send(Buffer.from(payload), 8766, '127.0.0.1')
      })
      client.close()
      return reply
    }
    const replyText = await probe(discovery.DISCOVERY_REQUEST, 3000)
    assert.ok(replyText !== undefined, 'gateway did not answer UDP 8766 discovery')
    const reply = JSON.parse(replyText)
    assert.equal(reply.protocol, 1)
    assert.equal(reply.name, 'dsh-remote')
    assert.equal(typeof reply.version, 'string')
    assert.equal(typeof reply.hostName, 'string')
    assert.ok(Array.isArray(reply.urls) && reply.urls.length >= 1)
    for (const url of reply.urls) assert.match(url, /^http:\/\/\d+\.\d+\.\d+\.\d+:8765$/)
    assert.ok(!replyText.includes('token'), 'discovery reply carries no token')
    const garbage = await probe('SELFTEST-GARBAGE', 500)
    assert.equal(garbage, undefined, 'non-probe datagram ignored')
    return `reply urls=${JSON.stringify(reply.urls)}`
  })
  await check('GET /health leaks nothing and may carry hints', async () => {
    const response = await request('GET', '/api/v1/health')
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.ok(!response.buffer.toString('utf8').includes(TOKEN), 'health never contains the pairing token')
    if (response.json.hints !== undefined) {
      assert.equal(typeof response.json.hints, 'object')
      if (response.json.hints.lanIsolationHint !== undefined) {
        assert.equal(typeof response.json.hints.lanIsolationHint, 'string')
      }
    }
    return response.json.hints === undefined ? 'no hints' : `hints=${Object.keys(response.json.hints).join(',')}`
  })

  group('context & composer (v1 additions)')
  /** @type {Record<string, boolean>} */
  let composerFeatures = {}
  const ordinarySession = (snapshot?.sessions ?? []).find((session) => session.subagent !== true)
  await check('GET /sessions/{id}/context', async () => {
    const server = await request('GET', '/api/v1/server', { token: TOKEN })
    composerFeatures = server.json?.features ?? {}
    if (composerFeatures.context !== true) return 'skipped (features.context is false on this build)'
    if (ordinarySession === undefined) return 'skipped (no ordinary session)'
    const response = await request('GET', `/api/v1/sessions/${encodeURIComponent(ordinarySession.id)}/context`, { token: TOKEN })
    assert.equal(response.status, 200, response.buffer.toString('utf8').slice(0, 200))
    assert.ok(Object.hasOwn(response.json ?? {}, 'context'), 'context envelope')
    const context = response.json.context
    if (context !== null && context !== undefined) {
      if (context.usedTokens !== undefined) assert.ok(Number.isFinite(context.usedTokens))
      if (context.percent !== undefined) assert.ok(context.percent >= 0 && context.percent <= 100)
      if (context.contextWindow !== undefined) assert.ok(context.contextWindow > 0)
    }
    return context === null || context === undefined ? 'context=null (new session)' : `used=${context.usedTokens ?? '?'} percent=${context.percent ?? '?'}`
  })
  await check('GET /sessions/{id}/composer', async () => {
    if (composerFeatures.composer !== true) return 'skipped (features.composer is false on this build)'
    if (ordinarySession === undefined) return 'skipped (no ordinary session)'
    const response = await request('GET', `/api/v1/sessions/${encodeURIComponent(ordinarySession.id)}/composer`, { token: TOKEN })
    assert.equal(response.status, 200, response.buffer.toString('utf8').slice(0, 200))
    assert.ok(Array.isArray(response.json?.commands), 'commands array')
    assert.ok(Array.isArray(response.json?.skills), 'skills array')
    for (const command of response.json.commands) {
      assert.equal(typeof command.name, 'string')
      assert.equal(typeof command.title, 'string')
      assert.equal(typeof command.needsInput, 'boolean')
      assert.ok(command.group === 'command' || command.group === 'plugin', `group ${String(command.group)}`)
    }
    const pluginIndex = response.json.commands.findIndex((command) => command.group === 'plugin')
    const lastCommandIndex = response.json.commands.map((command) => command.group).lastIndexOf('command')
    assert.ok(pluginIndex === -1 || pluginIndex > lastCommandIndex, 'plugin commands sort after first-party ones')
    return `${response.json.commands.length} commands, ${response.json.skills.length} skills`
  })
  await check('POST /sessions/{id}/commands validation', async () => {
    if (composerFeatures.composer !== true) return 'skipped (features.composer is false on this build)'
    if (ordinarySession === undefined) return 'skipped (no ordinary session)'
    const noSlash = await request('POST', `/api/v1/sessions/${encodeURIComponent(ordinarySession.id)}/commands`, { token: TOKEN, body: { line: 'not-a-command' } })
    assert.equal(noSlash.status, 200, noSlash.buffer.toString('utf8').slice(0, 200))
    assert.deepEqual(noSlash.json, { ok: false, code: 'unknown_command' })
    const unknown = await request('POST', `/api/v1/sessions/${encodeURIComponent(ordinarySession.id)}/commands`, { token: TOKEN, body: { line: '/definitely-unknown-xyz' } })
    assert.equal(unknown.status, 200)
    assert.equal(unknown.json?.code, 'unknown_command')
    return 'no-slash and unknown name → 200 unknown_command'
  })

  await check('session detail and session SSE frame carry context', async () => {
    if (composerFeatures.context !== true) return 'skipped (features.context is false on this build)'
    if (ordinarySession === undefined) return 'skipped (no ordinary session)'
    const detail = await request('GET', `/api/v1/sessions/${encodeURIComponent(ordinarySession.id)}`, { token: TOKEN })
    assert.equal(detail.status, 200, detail.buffer.toString('utf8').slice(0, 200))
    assert.ok(Object.hasOwn(detail.json?.session ?? {}, 'context'), 'detail embeds context')
    const sse = new SseClient('/api/v1/events', TOKEN)
    try {
      await sse.ready
      await sse.waitFor((event) => event.event === 'hello', 8000)
      const watch = await request('POST', '/api/v1/watch', { token: TOKEN, body: { sessionIds: [ordinarySession.id] } })
      assert.equal(watch.status, 200)
      const frame = await sse.waitFor(
        (event) => event.event === 'session' && event.json?.session?.id === ordinarySession.id,
        12_000,
      )
      assert.ok(Object.hasOwn(frame.json.session, 'context'), 'session frame carries context')
      return `detail+session frame context=${frame.json.session.context === null ? 'null' : 'object'}`
    } finally {
      sse.close()
    }
  })

  if (WRITE) {
    group('write path (create / prompt / cancel / pin / archive)')
    // A throwaway cwd keeps the write checks away from the user's Workspaces:
    // DSH reuses a same-directory blank Session, so sharing a workspace with a
    // human (or another concurrent test) can merge two prompts into one Session.
    const testRoots = []
    /**
     * Create one isolated test directory.
     * @param {string} label directory label.
     * @returns {string} absolute directory path.
     */
    const testDir = (label) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-remote-${label}-`))
      testRoots.push(dir)
      return dir
    }
    /** @type {string | undefined} */
    let createdId
    let createdTitle
    let createdCwd
    await check('POST /sessions create', async () => {
      createdCwd = testDir('create')
      createdTitle = `自检会话-${Date.now().toString(36)}`
      const response = await request('POST', '/api/v1/sessions', {
        token: TOKEN,
        body: { cwd: createdCwd, title: createdTitle },
      })
      assert.equal(response.status, 200, response.buffer.toString('utf8').slice(0, 200))
      createdId = response.json?.session?.id
      assert.equal(typeof createdId, 'string')
      assert.equal(response.json.session.title, createdTitle)
      assert.equal(response.json.session.cwd, createdCwd)
      return `${createdId} @ ${createdCwd}`
    })
    await check('POST /sessions/{id}/pinned toggles', async () => {
      if (createdId === undefined) throw new Error('no created session')
      const pinned = await request('POST', `/api/v1/sessions/${encodeURIComponent(createdId)}/pinned`, { token: TOKEN, body: { pinned: true } })
      assert.equal(pinned.status, 200)
      const unpinned = await request('POST', `/api/v1/sessions/${encodeURIComponent(createdId)}/pinned`, { token: TOKEN, body: { pinned: false } })
      assert.equal(unpinned.status, 200)
      return 'pin/unpin ok'
    })
    await check('POST /sessions/{id}/title renames', async () => {
      if (createdId === undefined || createdTitle === undefined) throw new Error('no created session')
      const nextTitle = `${createdTitle}-改名`
      const response = await request('POST', `/api/v1/sessions/${encodeURIComponent(createdId)}/title`, { token: TOKEN, body: { title: nextTitle } })
      assert.equal(response.status, 200, response.buffer.toString('utf8').slice(0, 200))
      assert.equal(response.json?.title, nextTitle)
      const detail = await request('GET', `/api/v1/sessions/${encodeURIComponent(createdId)}`, { token: TOKEN })
      assert.equal(detail.json?.session?.title, nextTitle)
      return 'rename visible in detail'
    })
    await check('POST /sessions/{id}/model switches', async () => {
      if (createdId === undefined) throw new Error('no created session')
      const catalog = await request('GET', '/api/v1/models', { token: TOKEN })
      const selection = catalog.json?.default
      assert.ok(typeof selection?.provider === 'string' && typeof selection?.model === 'string')
      const response = await request('POST', `/api/v1/sessions/${encodeURIComponent(createdId)}/model`, { token: TOKEN, body: selection })
      assert.equal(response.status, 200, response.buffer.toString('utf8').slice(0, 300))
      const detail = await request('GET', `/api/v1/sessions/${encodeURIComponent(createdId)}`, { token: TOKEN })
      assert.equal(detail.json?.session?.model?.provider, selection.provider, 'detail reflects the switched provider')
      assert.equal(detail.json?.session?.model?.model, selection.model, 'detail reflects the switched model')
      return `selected ${selection.provider}/${selection.model} and detail reflects it`
    })
    await check('POST /sessions with dir:<cwd> workspace id', async () => {
      const dirCwd = testDir('dirworkspace')
      const response = await request('POST', '/api/v1/sessions', {
        token: TOKEN,
        body: { workspaceId: `dir:${dirCwd}`, title: '目录会话自检' },
      })
      assert.equal(response.status, 200, response.buffer.toString('utf8').slice(0, 300))
      assert.equal(response.json?.session?.workspaceId, `dir:${dirCwd}`)
      assert.equal(response.json?.session?.cwd, dirCwd)
      const cleanup = await request('POST', `/api/v1/sessions/${encodeURIComponent(response.json.session.id)}/archived`, { token: TOKEN, body: { archived: true } })
      assert.equal(cleanup.status, 200)
      return `grouped under ${path.basename(dirCwd)}`
    })
    await check('POST /sessions/{id}/messages → turn starts', async () => {
      if (createdId === undefined || sse === undefined) throw new Error('no created session')
      await request('POST', '/api/v1/watch', { token: TOKEN, body: { sessionIds: [createdId] } })
      const response = await request('POST', `/api/v1/sessions/${encodeURIComponent(createdId)}/messages`, {
        token: TOKEN,
        body: { text: '自检：请只回复 OK，不要调用工具。', mode: 'queue' },
      })
      assert.equal(response.status, 202, response.buffer.toString('utf8').slice(0, 300))
      assert.equal(response.json?.ok, true)
      const turn = await sse.waitFor(
        (event) => (event.event === 'turn' && event.json?.sessionId === createdId && event.json?.state === 'started')
          || (event.event === 'item' && event.json?.sessionId === createdId && event.json?.op === 'append' && event.json?.item?.role === 'user'),
        120_000,
      )
      const cancelled = await request('POST', `/api/v1/sessions/${encodeURIComponent(createdId)}/cancel`, { token: TOKEN })
      assert.equal(cancelled.status, 200)
      return `${turn.event} observed, cancel ok`
    })
    await check('POST /sessions/{id}/archived archives', async () => {
      if (createdId === undefined) throw new Error('no created session')
      const response = await request('POST', `/api/v1/sessions/${encodeURIComponent(createdId)}/archived`, { token: TOKEN, body: { archived: true } })
      assert.equal(response.status, 200, response.buffer.toString('utf8').slice(0, 200))
      for (const dir of testRoots) {
        try {
          fs.rmSync(dir, { recursive: true, force: true })
        } catch {
          // A still-running turn may hold the directory; the OS cleans temp later.
        }
      }
      return `archived ok, ${testRoots.length} temp dir(s) removed`
    })
  } else {
    group('write path (skipped, pass --write)')
    pass('write path skipped', 'run with --write to create a session, send one prompt and cancel it')
  }

  sse?.close()
}

/**
 * Long-run SSE soak: hold one real `/api/v1/events` stream open and verify it
 * survives past the legacy 60s socket timeout with heartbeats still arriving.
 * Run after a reload on the real gateway: `node tools/host-selftest.mjs --soak-sse 160`.
 * @param {number} seconds hold duration.
 * @returns {Promise<void>} resolves after reporting.
 */
async function soakSseSuite(seconds) {
  group(`SSE soak (${String(seconds)}s)`)
  await check(`GET /api/v1/events stays connected for ${String(seconds)}s`, async () => {
    const startedAt = Date.now()
    const controller = new AbortController()
    const response = await fetch(`${BASE}/api/v1/events`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: controller.signal,
    })
    assert.equal(response.status, 200, `SSE status ${response.status}`)
    assert.match(String(response.headers.get('content-type')), /text\/event-stream/)
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let pings = 0
    let otherEvents = 0
    let lastPingAt = 0
    let maxPingGap = 0
    let closedAt = 0
    const reading = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) {
            if (closedAt === 0) closedAt = Date.now()
            return
          }
          buffer += decoder.decode(value, { stream: true })
          let split
          while ((split = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, split)
            buffer = buffer.slice(split + 2)
            let event = 'message'
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) event = line.slice(6).trim()
            }
            const now = Date.now()
            if (event === 'ping') {
              if (lastPingAt !== 0) maxPingGap = Math.max(maxPingGap, now - lastPingAt)
              lastPingAt = now
              pings += 1
            } else {
              otherEvents += 1
            }
          }
        }
      } catch {
        // Abort after the hold window ends lands here.
      }
    })()
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
    const aliveAtDeadline = closedAt === 0
    controller.abort()
    await reading.catch(() => {})
    assert.ok(aliveAtDeadline, `SSE closed before the hold window ended (after ${((closedAt - startedAt) / 1000).toFixed(1)}s)`)
    const expectedPings = seconds >= 30 ? Math.max(1, Math.floor(seconds / 15) - 2) : 0
    assert.ok(pings >= expectedPings, `expected ≥${expectedPings} ping frames, got ${pings}`)
    assert.ok(otherEvents >= 2, `hello + opening sessions frames arrived (got ${otherEvents} non-ping frames)`)
    assert.ok(maxPingGap === 0 || maxPingGap <= 45_000, `max ping gap ${maxPingGap}ms must stay under the 45s client read timeout`)
    return `alive ${((Date.now() - startedAt) / 1000).toFixed(1)}s, pings=${pings}, otherEvents=${otherEvents}, maxPingGap=${maxPingGap}ms`
  })
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

try {
  if (SOAK_SSE_SECONDS > 0) await soakSseSuite(SOAK_SSE_SECONDS)
  else if (OFFLINE) await offlineSuite()
  else await integrationSuite()
} catch (error) {
  fail('suite aborted', error)
}

const failed = results.filter((result) => result.ok === false)
const passed = results.length - failed.length
console.log(`\n${passed}/${results.length} checks passed${failed.length === 0 ? ' — ALL GREEN' : ''}`)
if (failed.length > 0) {
  console.log('\nfailed checks:')
  for (const result of failed) console.log(`  - ${result.name}: ${result.detail}`)
  process.exitCode = 1
}
