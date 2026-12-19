#!/usr/bin/env node
/**
 * DSH 远程 — 协议 mock 网关（开发用，零依赖）
 *
 * 按 docs/PROTOCOL.md 实现全部接口的假数据服务，并直接托管 plugin/mobile 的静态文件（/m/）。
 * 手机端 Web UI 与 Android 外壳在真实 Host 网关完成前都连这个服务开发。
 *
 * 启动：
 *   node tools/mock-gateway.mjs
 *
 * 默认监听 0.0.0.0:8787，令牌宽松（任意 token 都通过；--strict 才校验）。打开：
 *   http://127.0.0.1:8787/m/?token=mock
 *   http://<电脑局域网IP>:8787/m/?token=mock    ← 手机 / Android WebView 用这个
 *
 * 常用参数（也可用同名环境变量）：
 *   --port=8787        端口                     环境变量 MOCK_PORT
 *   --host=0.0.0.0     监听地址                 环境变量 MOCK_HOST
 *   --token=mock-token 严格模式下的令牌          环境变量 MOCK_TOKEN
 *   --strict           校验令牌（默认任意放行）   环境变量 MOCK_STRICT=1
 *   --fast             审批/问答自动推进快进到 3s 环境变量 MOCK_FAST=1
 *   --approval-mode=auto|always|never  审批接管模式，写进 /server 供手机端判断按钮
 *   --verbose          打印每个请求
 *
 * 演示流：任意会话发一条消息后，服务端按时间自动推进：
 *   回合开始 → 审批卡（12s 内不回答则自动允许）→ 问答卡（12s 内不回答则自动选第一项）
 *   → 流式回复（思考 + Markdown/LaTeX/表格/代码）→ 工具调用 → 图片/文件 → 回合结束。
 *   用 --fast 可把两个等待各缩短到 3 秒。
 *
 * mock 数据：3 个工作区、10 个会话（运行中/等待审批/等待问题/空闲/错误、置顶、归档），
 * 会话 s_1 带 40+ 条富文本历史（Markdown、行内与块 LaTeX、表格、代码块、图片、文件、
 * 工具调用、思考、notice），可以完整验证分页、渲染、附件下载。
 *
 * 其它：GET /api/v1/health 免令牌；/pair 为配对提示页；/dsh-remote/panel.json 为桌面面板
 * 假数据（仅 127.0.0.1）；上传的附件与工作区文件都真实可下载。
 */

import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------------------
// 启动参数与常量
// ---------------------------------------------------------------------------

/** @param {string[]} argv 命令行参数 @returns {Record<string, string | boolean>} 解析结果 */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const out = {}
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue
    const body = raw.slice(2)
    const eq = body.indexOf('=')
    if (eq < 0) out[body] = true
    else out[body.slice(0, eq)] = body.slice(eq + 1)
  }
  return out
}

const ARGS = parseArgs(process.argv.slice(2))
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MOBILE_ROOT = path.join(ROOT_DIR, 'plugin', 'mobile')
let PORT = Number(ARGS.port ?? process.env.MOCK_PORT ?? 8787)
const HOST = String(ARGS.host ?? process.env.MOCK_HOST ?? '0.0.0.0')
const TOKEN = String(ARGS.token ?? process.env.MOCK_TOKEN ?? 'mock-token')
const STRICT = ARGS.strict === true || process.env.MOCK_STRICT === '1'
const FAST = ARGS.fast === true || process.env.MOCK_FAST === '1'
const VERBOSE = ARGS.verbose === true
const APPROVAL_MODE = String(ARGS['approval-mode'] ?? process.env.MOCK_APPROVAL_MODE ?? 'auto')
const AUTO_APPROVAL_MS = FAST ? 3000 : 12000
const AUTO_QUESTION_MS = FAST ? 3000 : 12000
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024
const MAX_MESSAGE_CHARS = 100000

/** 测试可切换的能力开关（POST /api/v1/mock/features）。 */
const MOCK_FEATURES = { context: true, composer: true }
/** 模型目录形态：providers（0.2.x）或 groups（0.3 原始 groups，探针通过 /mock/models-mode 切换）。 */
let modelCatalogMode = 'providers'
const PROTOCOL_VERSION = 1
const PLUGIN_VERSION = '1.0.0-mock'
const HOST_NAME = 'MOCK-PC'
const STARTED_AT = Date.now()
const NOW = Date.now()
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const TOKEN_COOKIE = 'dsh_remote_token'

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** @param {string} message @returns {void} */
function log(message) {
  console.log(`[mock-gateway] ${message}`)
}

/**
 * 生成一个极简 PNG（真彩色 8bit，无依赖）。
 * @param {number} width 宽
 * @param {number} height 高
 * @param {(x: number, y: number) => [number, number, number]} pixel 像素颜色
 * @returns {Buffer} PNG 字节
 */
function createPng(width, height, pixel) {
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixel(x, y)
      const offset = y * stride + 1 + x * 3
      raw[offset] = r & 0xff
      raw[offset + 1] = g & 0xff
      raw[offset + 2] = b & 0xff
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** @type {Int32Array} */
const CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

/** @param {Buffer} buffer 数据 @returns {number} CRC32 */
function crc32(buffer) {
  let c = -1
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ -1) >>> 0
}

/**
 * @param {string} type 块类型
 * @param {Buffer} data 块数据
 * @returns {Buffer} PNG 块
 */
function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBytes = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0)
  return Buffer.concat([length, typeBytes, data, crc])
}

/**
 * 生成一张演示用「界面截图」的假图片。
 * @param {number} width 宽
 * @param {number} height 高
 * @param {'transcript' | 'plan'} variant 样式
 * @returns {Buffer} PNG
 */
function createDemoImage(width, height, variant) {
  return createPng(width, height, (x, y) => {
    // 背景
    let r = 15
    let g = 17
    let b = 21
    if (variant === 'plan') {
      const t = x / width
      r = 18 + Math.round(t * 20)
      g = 24 + Math.round(t * 48)
      b = 38 + Math.round(t * 60)
    }
    // 顶部栏
    if (y < Math.round(height * 0.09)) {
      r = 27
      g = 33
      b = 45
    }
    // 左侧强调竖条
    if (y > height * 0.12 && y < height * 0.9 && x > width * 0.045 && x < width * 0.045 + 3) {
      r = 76
      g = 141
      b = 246
    }
    // 正文里的「文字条」
    const lineTop = height * 0.16
    const lineStep = height * 0.075
    if (y > lineTop && y < height * 0.9 && x > width * 0.08 && x < width * 0.9) {
      const lineIndex = Math.floor((y - lineTop) / lineStep)
      const lineY = y - lineTop - lineIndex * lineStep
      if (lineIndex >= 0 && lineIndex < 9 && lineY < lineStep * 0.38) {
        const widths = [0.82, 0.62, 0.74, 0.45, 0.86, 0.58, 0.7, 0.38, 0.66]
        const ratio = widths[lineIndex % widths.length]
        if ((x - width * 0.08) / (width * 0.82) < ratio) {
          r = lineIndex === 3 ? 76 : 55
          g = lineIndex === 3 ? 141 : 62
          b = lineIndex === 3 ? 246 : 76
        }
      }
    }
    // 一个公式区域
    if (y > height * 0.66 && y < height * 0.78 && x > width * 0.2 && x < width * 0.8) {
      const t = (x - width * 0.2) / (width * 0.6)
      if (Math.sin(t * Math.PI * 6) > 0.72) {
        r = 190
        g = 205
        b = 230
      }
    }
    return [r, g, b]
  })
}

/** @param {string} text @returns {string} HTML 转义 */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (character) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
  ))
}

/**
 * 从图片字节里识别尺寸（PNG/JPEG/GIF/WebP）。
 * @param {Buffer} bytes 图片字节
 * @returns {{ width?: number, height?: number }} 尺寸
 */
function imageSizeOf(bytes) {
  try {
    if (bytes.length > 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    }
    if (bytes.length > 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) }
    }
    if (bytes.length > 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) {
      return {
        width: bytes.readUInt16LE(26) + 1,
        height: bytes.readUInt16LE(28) + 1,
      }
    }
    if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let offset = 2
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1
          continue
        }
        const marker = bytes[offset + 1]
        const length = bytes.readUInt16BE(offset + 2)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) }
        }
        offset += 2 + length
      }
    }
  } catch {
    // 不是可识别的图片，忽略尺寸。
  }
  return {}
}

/** @param {string} name 文件名 @returns {string} mime */
function mimeOfName(name) {
  const ext = path.extname(name).toLowerCase()
  /** @type {Record<string, string>} */
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.md': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.apk': 'application/vnd.android.package-archive',
    '.zip': 'application/zip',
    '.pdf': 'application/pdf',
  }
  return map[ext] ?? 'application/octet-stream'
}

/** @param {string} text @returns {string} 去掉 Markdown 标记的纯文本（≤140 字） */
function previewOf(text) {
  const plain = String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?[\s:|-]{4,}\|?\s*$/gm, ' ')
    .replace(/[|#>*_~]/g, ' ')
    .replace(/-{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > 140 ? `${plain.slice(0, 140)}…` : plain
}

// ---------------------------------------------------------------------------
// HTTP 小工具
// ---------------------------------------------------------------------------

/**
 * @param {import('node:http').ServerResponse} res 响应
 * @param {number} status 状态码
 * @param {unknown} body JSON
 * @returns {void}
 */
function sendJson(res, status, body) {
  if (res.headersSent) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/**
 * @param {import('node:http').ServerResponse} res 响应
 * @param {number} status 状态码
 * @param {string} code 错误码
 * @param {string} message 消息
 * @returns {void}
 */
function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message, details: null } })
}

/**
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {number} maxBytes 上限
 * @returns {Promise<Buffer>} 请求体
 */
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(Object.assign(new Error('body too large'), { code: 'too_large' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
    req.on('aborted', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })))
  })
}

/**
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {number} [maxBytes] 上限
 * @returns {Promise<Record<string, any>>} JSON 对象
 */
async function readJson(req, maxBytes = 2 * 1024 * 1024) {
  const buffer = await readBody(req, maxBytes)
  if (buffer.length === 0) return {}
  try {
    const parsed = JSON.parse(buffer.toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    throw Object.assign(new Error('invalid JSON'), { code: 'invalid_json' })
  }
}

/**
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {string} name cookie 名
 * @returns {string | undefined} 值
 */
function readCookie(req, name) {
  const header = req.headers.cookie
  if (typeof header !== 'string' || header === '') return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() !== name) continue
    try {
      return decodeURIComponent(part.slice(index + 1).trim())
    } catch {
      return undefined
    }
  }
  return undefined
}

/** @type {Record<string, string>} */
const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
}

/**
 * 安全解析 /m/ 下的文件路径。
 * @param {string} urlPath 路径
 * @returns {string | undefined} 绝对路径
 */
function resolveMobileFile(urlPath) {
  let relative = urlPath.startsWith('/m/') ? urlPath.slice(3) : urlPath.replace(/^\//, '')
  try {
    relative = decodeURIComponent(relative)
  } catch {
    return undefined
  }
  if (relative === '' || relative.endsWith('/')) relative += 'index.html'
  const candidate = path.resolve(MOBILE_ROOT, relative)
  if (candidate !== MOBILE_ROOT && !candidate.startsWith(MOBILE_ROOT + path.sep)) return undefined
  return candidate
}

/**
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @param {string} filePath 文件
 * @returns {boolean} 是否已响应
 */
function serveStatic(req, res, filePath) {
  let stat
  try {
    stat = fs.statSync(filePath)
  } catch {
    return false
  }
  if (!stat.isFile()) return false
  res.writeHead(200, {
    'content-type': STATIC_MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
  })
  if (req.method === 'HEAD') {
    res.end()
    return true
  }
  fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res)
  return true
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

let eventSeq = 0
let sseConnectionTotal = 0
let watchRequests = 0
let sessionsRequests = 0
let messagePageRequests = 0
let sessionDetailRequests = 0
/** @typedef {{ res: import('node:http').ServerResponse, id: number, watched: Set<string>, closed: boolean, deviceId?: string, address?: string }} SseClient */
/** @type {Set<SseClient>} */
const sseClients = new Set()

/** @param {SseClient} client 连接 @param {string} type 事件名 @param {unknown} data 数据 @returns {void} */
function sendEvent(client, type, data) {
  if (client.closed) return
  try {
    client.res.write(`id: ${++eventSeq}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
  } catch {
    client.closed = true
    sseClients.delete(client)
  }
}

/** @param {string} type 事件名 @param {unknown} data 数据 @returns {void} */
function broadcast(type, data) {
  for (const client of sseClients) sendEvent(client, type, data)
}

/**
 * 只发给 watch 了某会话的连接（协议：未 watch 的会话只推 sessions 列表）。
 * @param {string} sessionId 会话 id
 * @param {string} type 事件名
 * @param {unknown} data 数据
 * @param {boolean} [includeAll] 是否发给所有连接
 * @returns {void}
 */
function broadcastSessionEvent(sessionId, type, data, includeAll = false) {
  for (const client of sseClients) {
    if (includeAll || client.watched.has(sessionId)) sendEvent(client, type, data)
  }
}

// ---------------------------------------------------------------------------
// 附件与工作区文件
// ---------------------------------------------------------------------------

let attachmentSeq = 0
/** @type {Map<string, { id: string, kind: 'image' | 'file', name: string, mime: string, size: number, width?: number, height?: number, bytes: Buffer, createdAt: number }>} */
const attachments = new Map()

/**
 * @param {{ kind: 'image' | 'file', name: string, mime?: string, bytes: Buffer }} input 附件
 * @returns {Record<string, any>} AttachmentRef
 */
function addAttachment(input) {
  const id = `att_${++attachmentSeq}`
  const sizeInfo = input.kind === 'image' ? imageSizeOf(input.bytes) : {}
  const record = {
    id,
    kind: input.kind,
    name: input.name,
    mime: input.mime ?? mimeOfName(input.name),
    size: input.bytes.length,
    ...sizeInfo,
    bytes: input.bytes,
    createdAt: Date.now(),
  }
  attachments.set(id, record)
  return attachmentRef(record)
}

/** @param {ReturnType<typeof addAttachment> | Record<string, any>} attachment 附件记录 @returns {Record<string, any>} 协议 AttachmentRef */
function attachmentRef(attachment) {
  /** @type {Record<string, any>} */
  const ref = {
    id: attachment.id,
    kind: attachment.kind,
    name: attachment.name,
    mime: attachment.mime,
    size: attachment.size,
    url: `/api/v1/attachments/${attachment.id}?token=${encodeURIComponent(TOKEN)}`,
  }
  if (attachment.kind === 'image' && attachment.width !== undefined) {
    ref.width = attachment.width
    ref.height = attachment.height
  }
  return ref
}

/** @param {string} id 附件 id @returns {Record<string, any> | undefined} 协议 AttachmentRef */
function attachmentRefById(id) {
  const attachment = attachments.get(id)
  return attachment === undefined ? undefined : attachmentRef(attachment)
}

const DEMO_IMAGE = addAttachment({
  kind: 'image',
  name: '网关联调截图.png',
  mime: 'image/png',
  bytes: createDemoImage(720, 420, 'transcript'),
})
const DEMO_IMAGE_2 = addAttachment({
  kind: 'image',
  name: '渲染效果.png',
  mime: 'image/png',
  bytes: createDemoImage(640, 360, 'plan'),
})

/** 假 APK 内容（有可读头部，方便下载验证）。 */
const FAKE_APK = Buffer.concat([
  Buffer.from('PK\u0003\u0004mock-apk\n', 'utf8'),
  Buffer.alloc(96 * 1024, 0x44),
])

/** 验收记录文本，作为文件附件/交付物。 */
const ACCEPTANCE_MD = [
  '# DSH 远程 · 验收记录',
  '',
  '## 已验证',
  '',
  '- [x] 网关启动在 8765，`/api/v1/health` 免令牌',
  '- [x] 会话列表按工作区分组，置顶在前',
  '- [x] SSE 推送 `item` 增量，revision 单调',
  '- [x] 审批与问答卡片在手机端可回答',
  '- [ ] Android 真机扫码配对',
  '',
  '## 待验证',
  '',
  '1. 断网 30 秒后自动重连并 resync；',
  '2. 图片双向传输 ≤ 20MB；',
  '3. 深色/浅色主题切换不闪白。',
  '',
  '> 记录时间：11 月 28 日。',
  '',
].join('\n')

/** 周报文本。 */
const WEEKLY_MD = [
  '# 本周进展',
  '',
  '| 事项 | 状态 |',
  '| --- | :---: |',
  '| 网关协议 | 完成 |',
  '| 移动端 UI | 进行中 |',
  '| Android 外壳 | 进行中 |',
  '',
  '下周把真机联调跑通。',
  '',
].join('\n')

/**
 * 工作区文件目录（下载演示用）。
 * @param {string} sessionId 会话 id
 * @returns {Array<{ name: string, path: string, mime: string, size: number, bytes: Buffer }>} 文件
 */
function filesOf(sessionId) {
  if (sessionId === 's_2') {
    return [
      {
        name: 'app-debug.apk',
        path: 'Android\\app\\build\\outputs\\apk\\debug\\app-debug.apk',
        mime: 'application/vnd.android.package-archive',
        size: FAKE_APK.length,
        bytes: FAKE_APK,
      },
    ]
  }
  if (sessionId === 's_1') {
    return [
      { name: '验收记录.md', path: 'docs\\VERIFICATION.md', mime: 'text/markdown; charset=utf-8', size: Buffer.byteLength(ACCEPTANCE_MD), bytes: Buffer.from(ACCEPTANCE_MD, 'utf8') },
    ]
  }
  if (sessionId === 's_8') {
    return [
      { name: '周报.md', path: 'docs\\weekly.md', mime: 'text/markdown; charset=utf-8', size: Buffer.byteLength(WEEKLY_MD), bytes: Buffer.from(WEEKLY_MD, 'utf8') },
    ]
  }
  return []
}

// ---------------------------------------------------------------------------
// 会话与消息数据
// ---------------------------------------------------------------------------

/** @typedef {Record<string, any>} Session */

let sessionSeq = 0
let messageSeq = 0
let approvalSeq = 0
let questionSeq = 0
let rev = 1
let sessionsBroadcastTimer = /** @type {ReturnType<typeof setTimeout> | undefined} */ (undefined)

/** @type {Array<{ id: string | null, title: string, path: string | null }>} */
const workspaces = [
  { id: 'ws_1', title: 'dsh-remote', path: 'D:\\Programs\\dsh-remote' },
  { id: 'ws_2', title: 'dsh-agent-manager', path: 'D:\\Programs\\dsh-agent-manager' },
  { id: 'ws_3', title: '笔记库', path: 'D:\\Programs\\notes' },
  // 真实注册工作区：只有 subagent 也要显示（真机 Thomemoria 的场景）。
  { id: 'ws_thome', title: 'Thomemoria', path: 'D:\\Programs\\Thomemoria' },
  // dir: 兜底工作区：只有 subagent 时整组应隐藏。
  { id: 'dir:D:\\Programs\\math', title: '数学一轮复习', path: 'D:\\Programs\\math' },
  // dir: 兜底工作区里有普通会话时正常显示。
  { id: 'dir:D:\\Programs\\mixed', title: '混合目录', path: 'D:\\Programs\\mixed' },
  // 重复组防御：同名同路径的注册工作区 + dir: 兜底组（旧 Host 同时给两份）。
  { id: 'ws_dup_a', title: '重名项目', path: 'D:\\Programs\\dup' },
  { id: 'dir:D:\\Programs\\dup', title: '重名项目', path: 'D:\\Programs\\dup' },
  // 新 Host 语义：id:null 的未分组组；再放一个 id:'' 的同名项验证只渲染一次。
  { id: null, title: '未分组', path: null },
  { id: '', title: '未分组', path: null },
]

/** @type {Map<string, Session>} */
const sessions = new Map()

/**
 * 新建一个 mock 会话。
 * @param {{ id: string, title: string | null, workspaceId: string | null, cwd: string, status: string, updatedAt: number, createdAt?: number, pinned?: boolean, archived?: boolean, lastPreview?: string | null, lastRole?: string, model?: Record<string, any>, subagent?: boolean, parentSessionId?: string | null, origin?: string, readOnly?: boolean, hideFromWorkspaceList?: boolean }} input 参数
 * @returns {Session} 会话
 */
function createSession(input) {
  const session = {
    id: input.id,
    title: input.title,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
    status: input.status,
    createdAt: input.createdAt ?? input.updatedAt - 3 * HOUR,
    updatedAt: input.updatedAt,
    pinned: input.pinned === true,
    archived: input.archived === true,
    isSubagent: input.subagent === true,
    subagent: input.subagent === true,
    parentSessionId: input.parentSessionId ?? null,
    origin: input.origin ?? (input.subagent === true ? 'subagent' : 'session'),
    readOnly: input.readOnly === true || input.subagent === true,
    hideFromWorkspaceList: input.hideFromWorkspaceList === true,
    model: input.model ?? { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
    lastPreview: input.lastPreview ?? null,
    lastRole: input.lastRole ?? 'assistant',
    context: input.context ?? null,
    revision: 1,
    lastSeq: 0,
    items: [],
    turnStartedAt: null,
    queue: [],
    pending: { approvals: [], questions: [] },
    demo: null,
    resolutions: new Map(),
  }
  sessions.set(session.id, session)
  return session
}

/**
 * 追加一条历史消息。
 * @param {Session} session 会话
 * @param {'user' | 'assistant' | 'system'} role 角色
 * @param {number} at 时间
 * @param {Array<Record<string, any>>} blocks blocks
 * @param {{ status?: string, meta?: Record<string, any> }} [extra] 其它
 * @returns {Record<string, any>} MessageItem
 */
function addHistoryItem(session, role, at, blocks, extra = {}) {
  const seq = ++session.lastSeq
  const item = {
    id: extra.id ?? `m_${session.id}_${seq}`,
    seq,
    role,
    at,
    status: extra.status ?? 'complete',
    blocks,
    meta: extra.meta,
  }
  session.items.push(item)
  session.revision += 1
  if (role !== 'system') {
    session.lastRole = role
    const preview = blocks
      .filter((block) => block.type === 'text' || block.type === 'notice')
      .map((block) => block.text ?? '')
      .join(' ')
    if (preview !== '') session.lastPreview = previewOf(preview)
  }
  return item
}

/** @param {Session} session 会话 @returns {Record<string, any>} 协议 SessionSummary */
function sessionSummary(session) {
  return {
    id: session.id,
    title: session.title,
    workspaceId: session.workspaceId,
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    pinned: session.pinned,
    archived: session.archived,
    model: { ...session.model },
    lastPreview: session.lastPreview,
    lastRole: session.lastRole,
    isSubagent: session.isSubagent,
    subagent: session.subagent,
    parentSessionId: session.parentSessionId,
    origin: session.origin,
    readOnly: session.readOnly,
    context: session.context ?? null,
  }
}

/** @param {Session} session 会话 @returns {Record<string, any>} 协议 SessionDetail */
function sessionDetail(session) {
  return {
    ...sessionSummary(session),
    cwd: session.cwd,
    turnStartedAt: session.turnStartedAt,
    queue: session.queue.map((entry) => ({ id: entry.id, text: entry.text })),
    pending: {
      approvals: session.pending.approvals.map((approval) => ({ ...approval })),
      questions: session.pending.questions.map((question) => ({ ...question })),
    },
    deliverables: filesOf(session.id).map((file) => ({
      id: `d_${session.id}_${file.name}`,
      name: file.name,
      path: file.path,
      size: file.size,
      mime: file.mime,
      downloadUrl: fileDownloadUrl(session.id, file.path),
      createdAt: session.updatedAt,
    })),
  }
}

/**
 * @param {string} sessionId 会话
 * @param {string} filePath 路径
 * @returns {string} 下载 URL
 */
function fileDownloadUrl(sessionId, filePath) {
  return `/api/v1/files?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(filePath)}&token=${encodeURIComponent(TOKEN)}`
}

/**
 * 一个工作区里按桌面顺序排列的会话 id。
 * @param {string | null} workspaceId 工作区
 * @param {boolean} includeArchived 是否包含归档
 * @returns {string[]} 会话 id
 */
function sessionIdsOf(workspaceId, includeArchived) {
  return [...sessions.values()]
    .filter((session) => session.workspaceId === workspaceId && (includeArchived || !session.archived) && session.hideFromWorkspaceList !== true)
    .sort((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
      return right.updatedAt - left.updatedAt
    })
    .map((session) => session.id)
}

/**
 * @param {boolean} [includeArchived] 是否包含归档
 * @returns {Record<string, any>} 协议 SessionsSnapshot
 */
function sessionsSnapshot(includeArchived = false) {
  /** @type {Record<string, any>[]} */
  const listed = []
  for (const workspace of workspaces) {
    const sessionIds = sessionIdsOf(workspace.id, includeArchived)
    listed.push({ ...workspace, sessionIds })
  }
  // 不属于任何工作区的会话放在末尾虚拟分组。
  const loose = sessionIdsOf(null, includeArchived)
  if (loose.length > 0) listed.push({ id: 'ws_none', title: '未分组', path: null, sessionIds: loose })
  /** @type {Record<string, any>[]} */
  const summaries = [...sessions.values()]
    .filter((session) => includeArchived || !session.archived)
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .map((session) => sessionSummary(session))
  return { rev: ++rev, workspaces: listed, sessions: summaries }
}

/** 稍后广播一次会话列表（节流 ≥ 120ms，远低于协议上限）。@returns {void} */
function scheduleSessionsBroadcast() {
  if (sessionsBroadcastTimer !== undefined) return
  sessionsBroadcastTimer = setTimeout(() => {
    sessionsBroadcastTimer = undefined
    broadcast('sessions', sessionsSnapshot())
  }, 120)
}

/** @param {Session} session 会话 @returns {void} */
function pushSession(session) {
  session.updatedAt = Date.now()
  session.revision += 1
  scheduleSessionsBroadcast()
  broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
}

/**
 * 推送一条消息增量。
 * @param {Session} session 会话
 * @param {'append' | 'update' | 'remove'} op 操作
 * @param {Record<string, any>} payload 负载
 * @returns {void}
 */
function pushItem(session, op, payload) {
  session.revision += 1
  broadcastSessionEvent(session.id, 'item', { sessionId: session.id, revision: session.revision, op, ...payload })
}

/**
 * 新增一条消息。
 * @param {Session} session 会话
 * @param {'user' | 'assistant' | 'system'} role 角色
 * @param {Array<Record<string, any>>} blocks blocks
 * @param {{ status?: string, meta?: Record<string, any> }} [extra]
 * @returns {Record<string, any>} 消息
 */
function appendItem(session, role, blocks, extra = {}) {
  const item = addHistoryItem(session, role, Date.now(), blocks, extra)
  pushItem(session, 'append', { item })
  return item
}

/**
 * 更新一条消息。
 * @param {Session} session 会话
 * @param {Record<string, any>} item 消息
 * @param {Record<string, any>} patch 补丁
 * @returns {void}
 */
function updateItem(session, item, patch) {
  Object.assign(item, patch)
  if (Array.isArray(patch.blocks)) item.blocks = patch.blocks
  pushItem(session, 'update', { id: item.id, patch })
  if (patch.status === 'complete' || patch.blocks !== undefined) {
    const preview = item.blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join(' ')
    if (preview !== '') {
      session.lastPreview = previewOf(preview)
      session.lastRole = item.role
      scheduleSessionsBroadcast()
    }
  }
}

/**
 * 移除一条消息。
 * @param {Session} session 会话
 * @param {string} id 消息 id
 * @returns {void}
 */
function removeItem(session, id) {
  session.items = session.items.filter((item) => item.id !== id)
  pushItem(session, 'remove', { id })
}

// ---------------------------- 初始历史内容 ---------------------------------

/** 富文本：网关联调结果（含表格/公式/代码/引用）。 */
const GATEWAY_RESULT_MARKDOWN = [
  '## 联调结果',
  '',
  '网关的三条链路都通了：',
  '',
  '1. `GET /api/v1/sessions` 返回 10 个会话，按工作区分组；',
  '2. SSE 的 `item` 事件按 revision 单调递增，客户端只丢弃过期事件；',
  '3. 上传图片后能从 `/api/v1/attachments/:id` 原样取回。',
  '',
  '| 链路 | 状态 | 耗时 |',
  '| --- | :---: | ---: |',
  '| 列表 | 通过 | 38 ms |',
  '| 历史消息 | 通过 | 52 ms |',
  '| SSE | 通过 | 96 ms |',
  '',
  '行内公式 $\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}$，块公式：',
  '',
  '$$',
  '\\int_{0}^{1} x^{2}\\,\\mathrm{d}x = \\frac{1}{3}',
  '$$',
  '',
  '> 下一步：把审批和问答卡接到手机界面上。',
].join('\n')

/** 富文本：KaTeX 覆盖测试。 */
const MATH_MARKDOWN = [
  '公式渲染分三类，逐一验证：',
  '',
  '**行内**：质能方程 $E = mc^{2}$，欧拉公式 $e^{i\\pi} + 1 = 0$。',
  '',
  '**行间**：',
  '',
  '$$',
  'f(x) = \\frac{1}{\\sqrt{2\\pi\\sigma^{2}}} \\exp\\left(-\\frac{(x-\\mu)^{2}}{2\\sigma^{2}}\\right)',
  '$$',
  '',
  '**矩阵与分段函数**：',
  '',
  '$$',
  '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix} \\begin{pmatrix} x \\\\ y \\end{pmatrix} = \\begin{pmatrix} ax + by \\\\ cx + dy \\end{pmatrix}',
  '$$',
  '',
  '$$',
  '|x| = \\begin{cases} x, & x \\ge 0 \\\\ -x, & x < 0 \\end{cases}',
  '$$',
  '',
  '都没问题的话，下一步测小屏上的表格横向滚动。',
].join('\n')

/** 演示流里助手的流式回复。 */
const DEMO_REPLY_MARKDOWN = [
  '收到。先把这一轮的结论记下来：',
  '',
  '**一、断线重连**',
  '',
  '- 退避序列：`0.5s → 1s → 2s → 4s → 8s`，之后固定 8s 重试；',
  '- 恢复后依次拉列表、当前会话消息，再重新 watch；',
  '- 40 秒收不到任何事件视为断线。',
  '',
  '**二、渲染顺序**',
  '',
  '流式期间按纯文本增量渲染，结束后一次性做 Markdown 与 KaTeX：',
  '',
  '$$',
  'T_{\\text{total}} \\approx n \\cdot t_{\\text{parse}} + \\sum_{i=1}^{n} t_{\\text{math}_i}',
  '$$',
  '',
  '**三、分工**',
  '',
  '| 模块 | 负责 | 状态 |',
  '| --- | --- | :---: |',
  '| 移动端缓存 | mobile-ui | 进行中 |',
  '| Android 桥 | android-shell | 进行中 |',
  '',
  '```js',
  '// 断线后只用一次 resync 收敛状态',
  'await api.refreshSessions()',
  'await api.refreshMessages(sessionId)',
  'await api.watch([sessionId])',
  '```',
  '',
  '截图和文件在下面。',
].join('\n')

/** 演示流里助手的思考过程。 */
const DEMO_REASONING = [
  '先确认三件事：',
  '1. 审批与问答都走 SSE 事件，不轮询；',
  '2. 流式文本 10 次/秒以内，结束后补一次完整 blocks；',
  '3. 图片和文件用同一套附件接口，不额外开路由。',
].join('\n')

/** 生成演示用的审批请求。@param {Session} session 会话 @returns {Record<string, any>} ApprovalRequest */
function makeDemoApproval(session) {
  return {
    id: `ap_${++approvalSeq}`,
    sessionId: session.id,
    createdAt: Date.now(),
    title: '允许执行命令？',
    toolName: 'pwsh',
    description: 'node tools/mock-gateway.mjs --port=8787',
    options: [
      { id: 'allow', label: '允许', kind: 'allow' },
      { id: 'allow_always', label: '本次会话总是允许', kind: 'allow', remember: true },
      { id: 'deny', label: '拒绝', kind: 'deny' },
    ],
    details: { args: { command: 'node tools/mock-gateway.mjs --port=8787', cwd: session.cwd, timeoutMs: 120000 } },
    expiresAt: Date.now() + 90000,
  }
}

/** 生成演示用的问答请求。@param {Session} session 会话 @returns {Record<string, any>} QuestionRequest */
function makeDemoQuestion(session) {
  return {
    id: `q_${++questionSeq}`,
    sessionId: session.id,
    createdAt: Date.now(),
    questions: [
      {
        id: 'q1',
        header: '范围',
        question: '第一版做到什么程度？',
        multiSelect: false,
        options: [
          { id: 'o1', label: '一次做齐' },
          { id: 'o2', label: '先最小可用' },
          { id: 'o3', label: '只做列表和对话' },
        ],
        allowCustom: true,
      },
      {
        id: 'q2',
        header: '缓存',
        question: 'IndexedDB 里每个会话保留多少条消息？',
        multiSelect: false,
        options: [
          { id: 'o1', label: '50 条' },
          { id: 'o2', label: '100 条' },
          { id: 'o3', label: '全部' },
        ],
        allowCustom: false,
      },
    ],
    expiresAt: Date.now() + 90000,
  }
}

/**
 * @param {Session} session 会话
 * @param {Record<string, any>} approval 审批
 * @returns {void}
 */
function addPendingApproval(session, approval) {
  session.pending.approvals = [...session.pending.approvals.filter((entry) => entry.id !== approval.id), approval]
  session.status = 'waiting_approval'
  session.updatedAt = Date.now()
  session.revision += 1
  scheduleSessionsBroadcast()
  broadcastSessionEvent(session.id, 'approval', { approval }, true)
  broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
}

/**
 * @param {Session} session 会话
 * @param {Record<string, any>} question 问答
 * @returns {void}
 */
function addPendingQuestion(session, question) {
  session.pending.questions = [...session.pending.questions.filter((entry) => entry.id !== question.id), question]
  session.status = 'waiting_question'
  session.updatedAt = Date.now()
  session.revision += 1
  scheduleSessionsBroadcast()
  broadcastSessionEvent(session.id, 'question', { question }, true)
  broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
}

/** @param {Session} session 会话 @param {string} id 审批 id @param {string} decision 决定 @returns {boolean} 是否找到 */
function resolveApproval(session, id, decision) {
  const before = session.pending.approvals.length
  session.pending.approvals = session.pending.approvals.filter((approval) => approval.id !== id)
  if (session.pending.approvals.length === before) return false
  session.resolutions.set(id, { decision })
  session.status = session.demo === null || session.demo === undefined ? 'idle' : 'running'
  session.updatedAt = Date.now()
  session.revision += 1
  scheduleSessionsBroadcast()
  broadcastSessionEvent(session.id, 'approval.resolved', { id, decision, decidedBy: 'mobile' }, true)
  broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
  return true
}

/** @param {Session} session 会话 @param {string} id 问答 id @param {boolean} cancelled 是否取消 @returns {boolean} 是否找到 */
function resolveQuestion(session, id, cancelled = false) {
  const before = session.pending.questions.length
  session.pending.questions = session.pending.questions.filter((question) => question.id !== id)
  if (session.pending.questions.length === before) return false
  session.resolutions.set(id, { cancelled })
  session.status = session.demo === null || session.demo === undefined ? 'idle' : 'running'
  session.updatedAt = Date.now()
  session.revision += 1
  scheduleSessionsBroadcast()
  broadcastSessionEvent(session.id, 'question.resolved', { id, cancelled }, true)
  broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
  return true
}

// ---------------------------- 初始 mock 会话 -------------------------------

const s1 = createSession({
  id: 's_1',
  title: '网关 SSE 联调',
  workspaceId: 'ws_1',
  cwd: 'D:\\Programs\\dsh-remote',
  status: 'running',
  updatedAt: NOW - 20 * 1000,
  pinned: true,
  lastPreview: 'SSE 心跳已经加上，接下来处理断线重连…',
  lastRole: 'assistant',
})
// s_1 带上下文用量（演示顶栏圆环与面板，compact 后会回落）。
s1.context = {
  usedTokens: 24000,
  pressureTokens: 23000,
  projectedTokens: 24000,
  contextWindow: 200000,
  percent: 12,
  breakdown: { systemTokens: 2500, toolsTokens: 2500, messageTokens: 15000 },
  model: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
}
const s2 = createSession({
  id: 's_2',
  title: 'Android 外壳构建',
  workspaceId: 'ws_1',
  cwd: 'D:\\Programs\\dsh-remote',
  status: 'waiting_approval',
  updatedAt: NOW - 6 * MINUTE,
  lastPreview: '正在等待你允许执行构建命令',
  lastRole: 'assistant',
})
// s_2 带上下文用量但没有 breakdown：长条应只有一个按 percent 的强调色段。
s2.context = {
  usedTokens: 90000,
  pressureTokens: 88000,
  projectedTokens: 90000,
  contextWindow: 200000,
  percent: 45,
  model: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
}
const s3 = createSession({
  id: 's_3',
  title: '移动端渲染与缓存',
  workspaceId: 'ws_1',
  cwd: 'D:\\Programs\\dsh-remote',
  status: 'idle',
  updatedAt: NOW - 26 * MINUTE,
  lastPreview: 'KaTeX 的字体已经拷进 vendor 了',
  lastRole: 'assistant',
})
const s4 = createSession({
  id: 's_4',
  title: '旧版桥接清理',
  workspaceId: 'ws_1',
  cwd: 'D:\\Programs\\dsh-agent-manager',
  status: 'idle',
  updatedAt: NOW - 3 * HOUR,
  archived: true,
  lastPreview: '旧版云端桥接代码已删除',
})
const s5 = createSession({
  id: 's_5',
  title: 'Hub 事件映射复盘',
  workspaceId: 'ws_2',
  cwd: 'D:\\Programs\\dsh-agent-manager',
  status: 'waiting_question',
  updatedAt: NOW - 14 * MINUTE,
  lastPreview: '需要确认转录模型的分页大小',
})
const s6 = createSession({
  id: 's_6',
  title: '会话列表排序修复',
  workspaceId: 'ws_2',
  cwd: 'D:\\Programs\\dsh-agent-manager',
  status: 'idle',
  updatedAt: NOW - 42 * MINUTE,
  lastPreview: '排序已经和桌面侧边栏一致',
})
const s7 = createSession({
  id: 's_7',
  title: '审批通路调研',
  workspaceId: 'ws_2',
  cwd: 'D:\\Programs\\dsh-agent-manager',
  status: 'error',
  updatedAt: NOW - 5 * HOUR,
  lastPreview: '第三方插件无法拿到审批回答通路，已记录',
  model: { provider: 'anthropic', model: 'claude-sonnet-4.5', reasoningEffort: 'high' },
})
const s8 = createSession({
  id: 's_8',
  title: '周报整理',
  workspaceId: 'ws_3',
  cwd: 'D:\\Programs\\notes',
  status: 'idle',
  updatedAt: NOW - 2 * HOUR,
  lastPreview: '本周完成网关、面板和 Android 外壳',
})
const s9 = createSession({
  id: 's_9',
  title: '行情数据清洗',
  workspaceId: 'ws_3',
  cwd: 'D:\\Programs\\notes',
  status: 'idle',
  updatedAt: NOW - 20 * HOUR,
  lastPreview: '缺失值按前值填充，导出了 CSV',
})
const s10 = createSession({
  id: 's_10',
  title: '临时实验',
  workspaceId: 'ws_3',
  cwd: 'D:\\Programs\\notes',
  status: 'idle',
  updatedAt: NOW - 3 * 24 * HOUR,
  lastPreview: null,
  lastRole: 'user',
})

// subagent（子代理）会话：手机端要显示「子代理」标记，打开后只读。
const sub1 = createSession({
  id: 's_sub_1',
  title: '设计agent',
  workspaceId: 'ws_1',
  cwd: 'D:\\Programs\\dsh-remote',
  status: 'idle',
  updatedAt: NOW - 8 * MINUTE,
  lastPreview: '子代理：配色和间距按桌面端对齐，方案已发父会话。',
  lastRole: 'assistant',
  subagent: true,
  parentSessionId: 's_1',
  origin: 'subagent',
  readOnly: true,
})
const sub2 = createSession({
  id: 's_sub_2',
  title: '设计agent（子任务）',
  workspaceId: 'ws_2',
  cwd: 'D:\\Programs\\dsh-agent-manager',
  status: 'idle',
  updatedAt: NOW - 32 * MINUTE,
  lastPreview: '子代理：检查了组件命名和间距 token。',
  lastRole: 'assistant',
  subagent: true,
  parentSessionId: 's_5',
  origin: 'subagent',
  readOnly: true,
  // 故意不放进 workspace.sessionIds：验证手机端对「会话在 sessions 里但没被工作区列出」的兜底归组。
  hideFromWorkspaceList: true,
})
// Thomemoria：只有 parentSessionId、没有 origin=subagent 的普通会话「设计agent」→ 平铺、可直接输入。
const thomeDesign = createSession({
  id: 's_thome_design',
  title: '设计agent',
  workspaceId: 'ws_thome',
  cwd: 'D:\\Programs\\Thomemoria',
  status: 'idle',
  updatedAt: NOW - 5 * MINUTE,
  lastPreview: '设计稿已同步到父会话，可以继续对话。',
  lastRole: 'assistant',
  parentSessionId: 's_1',
  // 后端修复后这类会话是 subagent:false / origin:'session' / readOnly:false（这里用默认值）。
})
// 真正的子代理：origin='subagent'，仍然折叠 + 只读。
const subThome = createSession({
  id: 's_sub_thome',
  title: '设计agent 视觉稿子任务',
  workspaceId: 'ws_thome',
  cwd: 'D:\\Programs\\Thomemoria',
  status: 'idle',
  updatedAt: NOW - 10 * MINUTE,
  lastPreview: '子代理：按设计稿切了一版首页视觉稿。',
  lastRole: 'assistant',
  subagent: true,
  parentSessionId: 's_thome_design',
  origin: 'subagent',
  readOnly: true,
})
// dir: 兜底工作区里只有 subagent：整组应被手机端隐藏。
const subMath1 = createSession({
  id: 's_sub_math_1',
  title: '数学一轮复习 · 子任务 1',
  workspaceId: 'dir:D:\\Programs\\math',
  cwd: 'D:\\Programs\\math',
  status: 'idle',
  updatedAt: NOW - 2 * HOUR,
  lastPreview: '子代理：整理了函数专题的错题。',
  subagent: true,
  parentSessionId: null,
  origin: 'subagent',
  readOnly: true,
})
const subMath2 = createSession({
  id: 's_sub_math_2',
  title: '数学一轮复习 · 子任务 2',
  workspaceId: 'dir:D:\\Programs\\math',
  cwd: 'D:\\Programs\\math',
  status: 'idle',
  updatedAt: NOW - 3 * HOUR,
  lastPreview: '子代理：生成了立体几何的思维导图。',
  subagent: true,
  parentSessionId: null,
  origin: 'subagent',
  readOnly: true,
})
// dir: 兜底工作区里有普通会话：分组正常显示，subagent 折叠在末尾。
const mixNormal = createSession({
  id: 's_mix_1',
  title: '混合目录普通会话',
  workspaceId: 'dir:D:\\Programs\\mixed',
  cwd: 'D:\\Programs\\mixed',
  status: 'idle',
  updatedAt: NOW - 90 * MINUTE,
  lastPreview: '普通会话照常显示。',
})
const mixSub = createSession({
  id: 's_sub_mix',
  title: '混合目录子任务',
  workspaceId: 'dir:D:\\Programs\\mixed',
  cwd: 'D:\\Programs\\mixed',
  status: 'idle',
  updatedAt: NOW - 2 * HOUR,
  lastPreview: '子代理：整理目录结构。',
  subagent: true,
  parentSessionId: 's_mix_1',
  origin: 'subagent',
  readOnly: true,
})
void subMath1
void subMath2
void mixNormal
void mixSub

// 新版 Host 分组语义 / 重复组回归 fixtures（--workspace-groups-test）：
// - 未分组：id:null 与 id:'' 的 workspace 各一份（应只渲染一个「未分组」）；
// - 未列在任何 workspace.sessionIds 的 null / 缺省 workspaceId 会话 → 并入同一个未分组组；
// - 同 cwd stray（workspaceId 为 dir:，未被任何组列出）→ registry 非空时也并入未分组，不造 dir 幽灵组；
// - 同名同路径重复组「重名项目」（ws_dup_a + dir:D:\Programs\dup）→ 只渲染一个组、会话不丢、子代理可展开。
const ungroupedNormal = createSession({
  id: 's_ung_1',
  title: '未分组会话一',
  workspaceId: null,
  cwd: 'D:\\Programs\\stray-a',
  status: 'idle',
  updatedAt: NOW - 14 * MINUTE,
  lastPreview: '没有登记工作区的普通会话。',
})
const ungroupedSub = createSession({
  id: 's_ung_2',
  title: '未分组的子任务',
  workspaceId: null,
  cwd: 'D:\\Programs\\stray-a',
  status: 'idle',
  updatedAt: NOW - 18 * MINUTE,
  lastPreview: '子代理：未分组里的子任务。',
  subagent: true,
  parentSessionId: 's_ung_1',
  origin: 'subagent',
  readOnly: true,
})
const ungroupedLoose = createSession({
  id: 's_ung_loose',
  title: '未列入清单的会话',
  // 旧数据可能完全没有 workspaceId 字段 → 视同未分组。
  workspaceId: undefined,
  cwd: 'D:\\Programs\\stray-b',
  status: 'idle',
  updatedAt: NOW - 24 * MINUTE,
  lastPreview: '不在任何 workspace.sessionIds 里的会话。',
})
const ungroupedStray = createSession({
  id: 's_ung_stray',
  title: '同 cwd 的游离会话',
  workspaceId: 'dir:D:\\Programs\\stray-c',
  cwd: 'D:\\Programs\\stray-c',
  status: 'idle',
  updatedAt: NOW - 28 * MINUTE,
  lastPreview: '旧 dir: 兜底会话，应并入未分组而不是新建组。',
})
const dupA = createSession({
  id: 's_dup_a',
  title: '重名项目会话 A',
  workspaceId: 'ws_dup_a',
  cwd: 'D:\\Programs\\dup',
  status: 'idle',
  updatedAt: NOW - 34 * MINUTE,
  lastPreview: '注册工作区里的会话。',
})
const dupB = createSession({
  id: 's_dup_b',
  title: '重名项目会话 B',
  workspaceId: 'dir:D:\\Programs\\dup',
  cwd: 'D:\\Programs\\dup',
  status: 'idle',
  updatedAt: NOW - 38 * MINUTE,
  lastPreview: '同路径 dir: 兜底组里的会话。',
})
const dupSub = createSession({
  id: 's_dup_sub',
  title: '重名项目子任务',
  workspaceId: 'dir:D:\\Programs\\dup',
  cwd: 'D:\\Programs\\dup',
  status: 'idle',
  updatedAt: NOW - 4 * MINUTE,
  lastPreview: '子代理：重名项目里的任务。',
  subagent: true,
  parentSessionId: 's_dup_a',
  origin: 'subagent',
  readOnly: true,
})
void ungroupedNormal
void ungroupedSub
void ungroupedLoose
void ungroupedStray
void dupA
void dupB
void dupSub
addHistoryItem(ungroupedNormal, 'assistant', NOW - 14 * MINUTE, [{ type: 'text', text: '未分组会话的历史消息。' }])
addHistoryItem(ungroupedLoose, 'assistant', NOW - 24 * MINUTE, [{ type: 'text', text: '不在清单里的会话也能显示。' }])
addHistoryItem(dupA, 'assistant', NOW - 34 * MINUTE, [{ type: 'text', text: '重名项目 A 的消息。' }])
addHistoryItem(dupB, 'assistant', NOW - 38 * MINUTE, [{ type: 'text', text: '重名项目 B 的消息。' }])
addHistoryItem(sub1, 'user', NOW - 20 * MINUTE, [{ type: 'text', text: '（父会话委派）整理一下移动端预览页的设计要点。' }])
addHistoryItem(sub1, 'assistant', NOW - 19 * MINUTE, [{ type: 'text', text: '收到。我会从配色、间距、图标三部分整理。' }])
addHistoryItem(sub1, 'assistant', NOW - 8 * MINUTE, [
  {
    type: 'text',
    text: '设计要点：\n\n1. 顶栏下载图标沿用 `icon-btn` 尺寸；\n2. 预览正文左右各 16px；\n3. 深色背景用 `#0e1116`，浅色用 `#f6f7f9`；\n4. 文件名过长时中间省略，不换行。',
  },
  {
    type: 'tool',
    callId: 'call_sub_1',
    name: 'read',
    title: '读取文件',
    status: 'ok',
    summary: 'plugin/mobile/app.css',
    output: '（已读取 120 行）',
    truncated: false,
    startedAt: NOW - 9 * MINUTE,
    endedAt: NOW - 9 * MINUTE + 500,
  },
])
addHistoryItem(sub2, 'user', NOW - 40 * MINUTE, [{ type: 'text', text: '（父会话委派）检查一下组件命名和间距 token。' }])
addHistoryItem(sub2, 'assistant', NOW - 32 * MINUTE, [{ type: 'text', text: '检查完了：命名统一用 kebab-case，间距 token 只有 4/8/12/16/24 五档，没有硬编码 px。' }])
addHistoryItem(thomeDesign, 'user', NOW - 30 * MINUTE, [{ type: 'text', text: 'Thomemoria 首页的视觉方向整理一下。' }])
addHistoryItem(thomeDesign, 'assistant', NOW - 5 * MINUTE, [{ type: 'text', text: '视觉方向：暖灰底色 + 衬线标题，卡片圆角 12px，强调色只用在主按钮和链接上；间距用 8 的倍数。' }])
addHistoryItem(subThome, 'user', NOW - 20 * MINUTE, [{ type: 'text', text: '（父会话委派）按这个方向切一版首页视觉稿。' }])
addHistoryItem(subThome, 'assistant', NOW - 10 * MINUTE, [{ type: 'text', text: '视觉稿已切好，主按钮用强调色，卡片圆角 12px。' }])

// s_1：40+ 条历史，前面是短的联调问答，最后是一条完整的富文本回复 + 一条流式中的回复。
{
  const userLines = [
    '先看下发消息的路径。',
    'SSE 的 revision 是会话级还是连接级？',
    '审批卡先按只读处理吗？',
    '历史消息分页默认多少条？',
    '流式更新多久推一次？',
    '断线后 resync 的步骤列一下。',
    '图片上传走哪个接口？',
    '工具调用的 input 会被截断吗？',
    '会话列表的排序规则是什么？',
    '置顶和归档的状态放哪了？',
    '新建会话要传模型吗？',
    '面包屑里要显示工作区吗？',
    '把网关跑起来。',
    '再压测一下 SSE。',
    '最后截个图。',
    '公式渲染也补一下。',
    '移动端表格会超宽吗？',
    '空会话怎么显示？',
    '错误态文案怎么写？',
    '好了，准备提交。',
  ]
  const assistantLines = [
    '发消息走 `POST /api/v1/sessions/:id/messages`，附件先上传拿 attachmentIds。',
    'revision 是会话级，客户端只丢弃 `revision <= 已知值` 的事件。',
    'API_NOTES 还没结论，先保持 `features.approvals=false` 时的只读降级分支。',
    '默认 30 条，用 `before=<seq>` 向前翻页。',
    '节流到 10 次/秒以内，完成时再补一次完整 blocks。',
    '先拉 `/sessions`，再拉当前会话消息，最后 `POST /watch`。',
    '`POST /api/v1/uploads?name=...&kind=image`，Body 是原始字节。',
    '超过 8KB 会截断，并带 `truncated: true`。',
    '置顶在前，其余按 updatedAt 倒序，和桌面侧边栏一致。',
    '都在 SessionSummary 里，手机端不用额外接口。',
    '传 workspaceId 和可选模型，不传就用服务端默认。',
    '对话页标题下面显示工作区名就够了。',
    '已在 127.0.0.1:8765 启动，健康检查正常。',
    '压测结果：120 个连接稳定，事件延迟 p95 约 46ms。',
    '截图发你了，注意看表格和公式的渲染。',
    '补充了行内与块公式的用例返回。',
    '给 table 包了一层横向滚动容器，不会撑破页面。',
    '空会话显示「开始对话」和输入框，不显示欢迎语。',
    '错误只保留原因和一个动作，不写安慰性文案。',
    '收到，最后一遍自检后提交。',
  ]
  let at = NOW - 8 * HOUR
  for (let index = 0; index < 62; index += 1) {
    const role = index % 2 === 0 ? 'user' : 'assistant'
    const text = role === 'user'
      ? userLines[Math.floor(index / 2) % userLines.length]
      : assistantLines[Math.floor(index / 2) % assistantLines.length]
    addHistoryItem(s1, role, at, [{ type: 'text', text }], {
      meta: role === 'assistant' ? { model: 'deepseek-v4.1-flash', durationMs: 1200 + (index % 5) * 300 } : undefined,
    })
    at += 3 * MINUTE
  }
  addHistoryItem(s1, 'user', NOW - 9 * MINUTE, [{ type: 'text', text: '把最后这版网关跑起来，然后把渲染效果截图发我。' }])
  addHistoryItem(s1, 'assistant', NOW - 5 * MINUTE, [
    { type: 'reasoning', text: '先确认端口没有被占用；再检查 /m/ 的静态文件是否在打包范围内；最后截一张会话页。', durationMs: 3200 },
    { type: 'text', text: GATEWAY_RESULT_MARKDOWN },
    {
      type: 'tool',
      callId: 'call_mock_1',
      name: 'pwsh',
      title: '运行命令',
      status: 'ok',
      summary: 'node tools/mock-gateway.mjs --port=8787',
      input: JSON.stringify({ command: 'node tools/mock-gateway.mjs --port=8787', timeoutMs: 20000 }, null, 2),
      output: 'mock-gateway listening on http://127.0.0.1:8787\nGET /api/v1/health 200 3ms',
      truncated: false,
      startedAt: NOW - 5 * MINUTE,
      endedAt: NOW - 5 * MINUTE + 1500,
    },
    { type: 'tool', callId: 'call_mock_2', name: 'pwsh', title: '运行命令', status: 'error', summary: 'npm run build', input: '{"command":"npm run build"}', output: 'npm ERR! Missing script: "build"', truncated: false, startedAt: NOW - 5 * MINUTE + 2000, endedAt: NOW - 5 * MINUTE + 2600 },
    { type: 'text', text: '网关返回的截图：' },
    { type: 'image', attachment: DEMO_IMAGE },
    { type: 'image', attachment: DEMO_IMAGE_2 },
    { type: 'file', attachment: { id: 'att_acceptance', kind: 'file', name: '验收记录.md', mime: 'text/markdown; charset=utf-8', size: Buffer.byteLength(ACCEPTANCE_MD), url: `/api/v1/files?sessionId=s_1&path=${encodeURIComponent('docs\\VERIFICATION.md')}&token=${encodeURIComponent(TOKEN)}` } },
    { type: 'notice', level: 'info', text: '上下文已压缩（保留最近 40 条消息）' },
  ], { meta: { model: 'deepseek-v4.1-flash', durationMs: 8421, tokensIn: 1234, tokensOut: 567 } })
  // 会话仍在运行：最后一条流式中的回复。
  addHistoryItem(s1, 'assistant', NOW - 20 * 1000, [
    { type: 'text', text: '补一条 SSE 心跳的实现说明：服务端每 15 秒发一次 `ping`，客户端 40 秒没有收到任何事' },
  ], { status: 'streaming' })
  s1.lastPreview = '补一条 SSE 心跳的实现说明：服务端每 15 秒发一次…'
  s1.turnStartedAt = NOW - 20 * 1000
}

// s_2：等待审批
{
  addHistoryItem(s2, 'user', NOW - 40 * MINUTE, [{ type: 'text', text: '把 Android debug 包构建出来。' }])
  addHistoryItem(s2, 'assistant', NOW - 38 * MINUTE, [
    { type: 'text', text: '先检查本地 JDK 和 Gradle 缓存，然后执行 `assembleDebug`。' },
    {
      type: 'tool',
      callId: 'call_s2_1',
      name: 'pwsh',
      title: '运行命令',
      status: 'ok',
      summary: 'Test-Path "F:\\Program Files\\Android Studio\\jbr"',
      input: '{"command":"Test-Path \\"F:\\\\Program Files\\\\Android Studio\\\\jbr\\""}',
      output: 'True',
      truncated: false,
      startedAt: NOW - 38 * MINUTE,
      endedAt: NOW - 38 * MINUTE + 600,
    },
  ])
  addHistoryItem(s2, 'user', NOW - 20 * MINUTE, [{ type: 'text', text: '好，继续。' }])
  addHistoryItem(s2, 'assistant', NOW - 18 * MINUTE, [
    { type: 'text', text: '构建命令需要在你的电脑上执行，等待审批。' },
  ])
  addPendingApproval(s2, {
    id: 'ap_2',
    sessionId: s2.id,
    createdAt: NOW - 6 * MINUTE,
    title: '允许执行命令？',
    toolName: 'pwsh',
    description: '.\\gradlew.bat assembleDebug -x lint',
    options: [
      { id: 'allow', label: '允许', kind: 'allow' },
      { id: 'allow_always', label: '本次会话总是允许', kind: 'allow', remember: true },
      { id: 'deny', label: '拒绝', kind: 'deny' },
    ],
    details: { args: { command: '.\\gradlew.bat assembleDebug -x lint', cwd: 'D:\\Programs\\dsh-remote\\Android' } },
    expiresAt: NOW + 30 * MINUTE,
  })
  s2.status = 'waiting_approval'
}

// s_3：渲染与公式
{
  addHistoryItem(s3, 'user', NOW - 3 * HOUR, [{ type: 'text', text: '移动端的 Markdown 和公式渲染怎么保证不闪？' }])
  addHistoryItem(s3, 'assistant', NOW - 3 * HOUR + 2 * MINUTE, [
    { type: 'reasoning', text: '流式期间如果每 100ms 重跑一次 markdown-it + KaTeX，会抖动且公式可能半截。', durationMs: 2100 },
    {
      type: 'text',
      text: [
        '分两阶段：',
        '',
        '- 流式期间：只做纯文本增量渲染，保留换行；',
        '- 完成后：一次性做 Markdown + KaTeX + 代码高亮。',
        '',
        '这样公式不会出现半截，滚动位置也不会跳。',
      ].join('\n'),
    },
  ])
  addHistoryItem(s3, 'user', NOW - 40 * MINUTE, [{ type: 'text', text: '把行内、行间、矩阵都测一遍。' }])
  addHistoryItem(s3, 'assistant', NOW - 26 * MINUTE, [
    { type: 'text', text: MATH_MARKDOWN },
  ], { meta: { model: 'deepseek-v4.1-flash', durationMs: 4100 } })
  s3.lastPreview = 'KaTeX 的字体已经拷进 vendor 了'
}

// s_5：等待问答
{
  addHistoryItem(s5, 'user', NOW - 1 * HOUR, [{ type: 'text', text: '转录模型的 item 结构要再对一遍。' }])
  addHistoryItem(s5, 'assistant', NOW - 1 * HOUR + 3 * MINUTE, [
    { type: 'text', text: '已经按 PROTOCOL §6 对齐：`text`、`reasoning`、`tool`、`image`、`file`、`notice` 六种 block。' },
    {
      type: 'tool',
      callId: 'call_s5_1',
      name: 'read',
      title: '读取文件',
      status: 'ok',
      summary: 'docs/PROTOCOL.md',
      input: '{"path":"docs/PROTOCOL.md","offset":348,"limit":60}',
      output: '(已读取 60 行，省略)',
      truncated: true,
      startedAt: NOW - 1 * HOUR + 3 * MINUTE,
      endedAt: NOW - 1 * HOUR + 3 * MINUTE + 400,
    },
  ])
  addHistoryItem(s5, 'user', NOW - 20 * MINUTE, [{ type: 'text', text: '分页参数用 30 还是 50？' }])
  addPendingQuestion(s5, {
    id: 'qq_1',
    sessionId: s5.id,
    createdAt: NOW - 14 * MINUTE,
    questions: [
      {
        id: 'q1',
        header: '分页',
        question: '手机端历史消息一页取多少条？',
        multiSelect: false,
        options: [
          { id: 'o1', label: '30 条' },
          { id: 'o2', label: '50 条' },
          { id: 'o3', label: '100 条' },
        ],
        allowCustom: true,
      },
    ],
    expiresAt: NOW + 20 * MINUTE,
  })
  s5.status = 'waiting_question'
}

// s_6 / s_7 / s_8 / s_9 / s_10：简短历史
{
  addHistoryItem(s6, 'user', NOW - 2 * HOUR, [{ type: 'text', text: '列表排序为什么和桌面不一样？' }])
  addHistoryItem(s6, 'assistant', NOW - 2 * HOUR + MINUTE, [{ type: 'text', text: '之前按 updatedAt 全局排了，现在改成先按工作区内置顶/更新时间，再按工作区顺序。' }])
  addHistoryItem(s7, 'user', NOW - 6 * HOUR, [{ type: 'text', text: '第三方插件能回答 DSH 的审批吗？' }])
  addHistoryItem(s7, 'assistant', NOW - 5 * HOUR, [{ type: 'text', text: '调研结论：宿主没有暴露回答通路。首版按 `features.approvals=false` 降级，只提示去电脑处理。' }], { status: 'error' })
  addHistoryItem(s8, 'user', NOW - 2 * HOUR - 5 * MINUTE, [{ type: 'text', text: '整理一份本周进展。' }])
  addHistoryItem(s8, 'assistant', NOW - 2 * HOUR, [{ type: 'text', text: WEEKLY_MD }])
  addHistoryItem(s9, 'user', NOW - 21 * HOUR, [{ type: 'text', text: '把缺失值处理一下，导出 CSV。' }])
  addHistoryItem(s9, 'assistant', NOW - 20 * HOUR, [{ type: 'text', text: '缺失值按前值填充，导出了 `cleaned.csv`，共 4,812 行。' }])
  addHistoryItem(s10, 'user', NOW - 3 * 24 * HOUR, [{ type: 'text', text: '随便试试。' }])
}

// ---------------------------------------------------------------------------
// 演示回合引擎
// ---------------------------------------------------------------------------

/** @typedef {{ cancelled: boolean, timers: Set<ReturnType<typeof setTimeout>>, sleepers: Set<(value: boolean) => void> }} DemoContext */

/**
 * @param {Session} session 会话
 * @param {DemoContext} context 上下文
 * @param {number} ms 毫秒
 * @returns {Promise<boolean>} 未被取消时为 true
 */
function sleep(session, context, ms) {
  return new Promise((resolve) => {
    if (context.cancelled) {
      resolve(false)
      return
    }
    const timer = setTimeout(() => {
      context.timers.delete(timer)
      context.sleepers.delete(resolve)
      resolve(!context.cancelled)
    }, ms)
    context.timers.add(timer)
    context.sleepers.add(resolve)
  })
}

/**
 * 停止并清理一个演示回合。
 * @param {Session} session 会话
 * @returns {DemoContext | undefined} 被取消的上下文
 */
function stopDemo(session) {
  const context = session.demo
  if (context === null || context === undefined) return undefined
  context.cancelled = true
  for (const timer of context.timers) clearTimeout(timer)
  context.timers.clear()
  for (const resolve of context.sleepers) resolve(false)
  context.sleepers.clear()
  session.demo = null
  return context
}

/**
 * 结束回合：状态回到 idle，推送 turn/ended 与列表变化。
 * @param {Session} session 会话
 * @param {'complete' | 'cancelled' | 'error'} reason 原因
 * @returns {void}
 */
function endTurn(session, reason) {
  session.status = reason === 'error' ? 'error' : 'idle'
  session.turnStartedAt = null
  session.updatedAt = Date.now()
  session.revision += 1
  scheduleSessionsBroadcast()
  broadcastSessionEvent(session.id, 'turn', { sessionId: session.id, state: 'ended', at: Date.now(), reason })
  broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
}

/**
 * 取消当前回合（用户点「停止」或发送时选「打断」）。
 * @param {Session} session 会话
 * @returns {boolean} 是否本来在运行
 */
function cancelSession(session) {
  const wasBusy = session.status !== 'idle' || session.demo !== null
  stopDemo(session)
  for (const approval of [...session.pending.approvals]) {
    session.pending.approvals = session.pending.approvals.filter((entry) => entry.id !== approval.id)
    broadcastSessionEvent(session.id, 'approval.resolved', { id: approval.id, decision: 'deny', decidedBy: 'cancelled' }, true)
  }
  for (const question of [...session.pending.questions]) {
    session.pending.questions = session.pending.questions.filter((entry) => entry.id !== question.id)
    broadcastSessionEvent(session.id, 'question.resolved', { id: question.id, cancelled: true }, true)
  }
  const streaming = session.items.filter((item) => item.status === 'streaming')
  for (const item of streaming) {
    item.status = 'cancelled'
    updateItem(session, item, { status: 'cancelled' })
  }
  if (wasBusy) {
    endTurn(session, 'cancelled')
  } else {
    session.queue = []
    scheduleSessionsBroadcast()
  }
  return wasBusy
}

/**
 * 启动一个演示回合：审批 → 问答 → 流式回复 → 工具/图片/文件 → 结束。
 * @param {Session} session 会话
 * @returns {void}
 */
function startDemoTurn(session) {
  stopDemo(session)
  session.status = 'running'
  session.turnStartedAt = Date.now()
  session.updatedAt = Date.now()
  session.revision += 1
  scheduleSessionsBroadcast()
  broadcastSessionEvent(session.id, 'turn', { sessionId: session.id, state: 'started', at: session.turnStartedAt })
  broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
  /** @type {DemoContext} */
  const context = { cancelled: false, timers: new Set(), sleepers: new Set() }
  session.demo = context
  runDemo(session, context)
    .catch((error) => {
      console.error('[mock-gateway] demo turn failed:', error)
      if (!context.cancelled) {
        endTurn(session, 'error')
        session.demo = null
      }
    })
    .finally(() => {
      if (session.demo === context) session.demo = null
    })
}

/**
 * 启动一个不经过审批/问答、直接流式输出的回合（探针验证 running spinner 用）。
 * @param {Session} session 会话
 * @returns {void}
 */
function startStreamingTurn(session) {
  stopDemo(session)
  session.status = 'running'
  session.turnStartedAt = Date.now()
  session.updatedAt = Date.now()
  session.revision += 1
  scheduleSessionsBroadcast()
  broadcastSessionEvent(session.id, 'turn', { sessionId: session.id, state: 'started', at: session.turnStartedAt })
  broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
  /** @type {DemoContext} */
  const context = { cancelled: false, timers: new Set(), sleepers: new Set() }
  session.demo = context
  ;(async () => {
    const reasoning = { type: 'reasoning', text: '', durationMs: 0 }
    const item = appendItem(session, 'assistant', [reasoning], { status: 'streaming' })
    for (const line of ['先确认接口状态；', '再跑一遍冒烟；', '最后把结果整理出来。']) {
      if (context.cancelled) {
        updateItem(session, item, { status: 'cancelled' })
        return
      }
      reasoning.text += line
      updateItem(session, item, { blocks: [{ type: 'reasoning', text: reasoning.text, durationMs: 0 }] })
      await sleep(session, context, 240)
    }
    reasoning.durationMs = 2200
    const textBlock = { type: 'text', text: '' }
    updateItem(session, item, { blocks: [reasoning, textBlock] })
    for (const line of ['收到，开始处理。', '第一步已完成。', '第二步跑完，结果正常。', '正在整理输出…']) {
      if (context.cancelled) {
        updateItem(session, item, { status: 'cancelled' })
        return
      }
      textBlock.text += `${line}\n`
      updateItem(session, item, { blocks: [reasoning, textBlock] })
      await sleep(session, context, 260)
    }
    updateItem(session, item, {
      status: 'complete',
      blocks: [reasoning, textBlock],
      meta: { model: 'deepseek-v4.1-flash', durationMs: 2600, tokensIn: 128, tokensOut: 64 },
    })
    endTurn(session, 'complete')
    if (session.demo === context) session.demo = null
  })().catch((error) => {
    console.error('[mock-gateway] streaming turn failed:', error)
    if (!context.cancelled) endTurn(session, 'error')
    if (session.demo === context) session.demo = null
  })
}

/**
 * 等待审批被回答或自动放行。
 * @param {Session} session 会话
 * @param {DemoContext} context 上下文
 * @param {Record<string, any>} approval 审批
 * @returns {Promise<boolean>} 是否继续回合
 */
async function waitApproval(session, context, approval) {
  const deadline = Date.now() + AUTO_APPROVAL_MS
  while (!context.cancelled) {
    if (!session.pending.approvals.some((entry) => entry.id === approval.id)) {
      return true
    }
    if (Date.now() >= deadline) {
      session.pending.approvals = session.pending.approvals.filter((entry) => entry.id !== approval.id)
      session.resolutions.set(approval.id, { decision: 'allow' })
      session.status = 'running'
      session.revision += 1
      scheduleSessionsBroadcast()
      broadcastSessionEvent(session.id, 'approval.resolved', { id: approval.id, decision: 'allow', decidedBy: 'timeout-auto' }, true)
      broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
      return true
    }
    await sleep(session, context, 250)
  }
  return false
}

/**
 * 等待问答被回答或自动代答。
 * @param {Session} session 会话
 * @param {DemoContext} context 上下文
 * @param {Record<string, any>} question 问答
 * @returns {Promise<boolean>} 是否继续回合
 */
async function waitQuestion(session, context, question) {
  const deadline = Date.now() + AUTO_QUESTION_MS
  while (!context.cancelled) {
    if (!session.pending.questions.some((entry) => entry.id === question.id)) {
      return true
    }
    if (Date.now() >= deadline) {
      session.pending.questions = session.pending.questions.filter((entry) => entry.id !== question.id)
      session.resolutions.set(question.id, { cancelled: false })
      session.status = 'running'
      session.revision += 1
      scheduleSessionsBroadcast()
      broadcastSessionEvent(session.id, 'question.resolved', { id: question.id, cancelled: false }, true)
      broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })
      return true
    }
    await sleep(session, context, 250)
  }
  return false
}

/**
 * @param {Session} session 会话
 * @param {DemoContext} context 上下文
 * @returns {Promise<void>}
 */
async function runDemo(session, context) {
  // 1. 审批卡
  const approval = makeDemoApproval(session)
  addPendingApproval(session, approval)
  if (!(await waitApproval(session, context, approval))) return

  if (!(await sleep(session, context, 300))) return
  // 2. 问答卡
  const question = makeDemoQuestion(session)
  addPendingQuestion(session, question)
  const answered = await waitQuestion(session, context, question)
  if (!answered || context.cancelled) return
  session.status = 'running'
  session.revision += 1
  broadcastSessionEvent(session.id, 'session', { rev: session.revision, session: sessionDetail(session) })

  if (!(await sleep(session, context, 250))) return

  // 3. 流式回复
  const reasoning = { type: 'reasoning', text: '', durationMs: 0 }
  const item = appendItem(session, 'assistant', [reasoning], { status: 'streaming' })
  /** @type {string[]} */
  const reasoningChunks = []
  for (let offset = 0; offset < DEMO_REASONING.length; offset += 12) {
    reasoningChunks.push(DEMO_REASONING.slice(offset, offset + 12))
  }
  while (reasoningChunks.length > 0) {
    if (context.cancelled) {
      updateItem(session, item, { status: 'cancelled' })
      return
    }
    reasoning.text += reasoningChunks.shift()
    const blocks = [{ type: 'reasoning', text: reasoning.text, durationMs: 0 }]
    updateItem(session, item, { blocks })
    // 协议要求流式 update ≤ 10 次/秒。
    if (!(await sleep(session, context, 110))) return
  }
  reasoning.durationMs = 3200

  const textBlock = { type: 'text', text: '' }
  const blocks = [reasoning, textBlock]
  updateItem(session, item, { blocks })
  const markdownChunks = DEMO_REPLY_MARKDOWN.split('\n')
  while (markdownChunks.length > 0) {
    if (context.cancelled) {
      updateItem(session, item, { status: 'cancelled' })
      return
    }
    const chunk = markdownChunks.shift()
    textBlock.text += `${chunk}\n`
    updateItem(session, item, { blocks })
    if (!(await sleep(session, context, 110))) return
  }

  // 4. 文本部分收尾
  updateItem(session, item, {
    status: 'complete',
    meta: { model: 'deepseek-v4.1-flash', durationMs: 7600, tokensIn: 2864, tokensOut: 731 },
  })

  // 5. 工具调用：按真实网关的方式拆成连续的「只含思考/工具」的 assistant 消息，
  //    手机端会把它们聚合成一行（展开才显示单张工具卡）。
  /** @type {Array<{ name: string, title: string, summary: string, output: string }>} */
  const demoCommands = [
    {
      name: 'pwsh',
      title: '运行命令',
      summary: 'node tools/host-selftest.mjs',
      output: [
        'mock-gateway self-test',
        '  GET  /api/v1/health         ok',
        '  GET  /api/v1/sessions       ok (10 sessions)',
        '  GET  /api/v1/models         ok',
        '  SSE  /api/v1/events         ok',
      ].join('\n'),
    },
    { name: 'read', title: '读取文件', summary: 'docs/VERIFICATION.md', output: '(已读取 60 行，省略)' },
    {
      name: 'glob',
      title: '搜索文件',
      summary: 'plugin/mobile/**/*.js',
      output: 'plugin/mobile/app.js\nplugin/mobile/js/views.js\nplugin/mobile/js/bridge.js',
    },
  ]
  for (const [index, command] of demoCommands.entries()) {
    /** @type {Record<string, any>} */
    const tool = {
      type: 'tool',
      callId: `call_demo_${index + 1}`,
      name: command.name,
      title: command.title,
      status: 'running',
      summary: command.summary,
      input: JSON.stringify({ [command.name === 'read' ? 'path' : 'command']: command.summary, cwd: session.cwd }, null, 2),
      output: '',
      truncated: false,
      startedAt: Date.now(),
      endedAt: undefined,
    }
    const toolItem = appendItem(session, 'assistant', [
      { type: 'reasoning', text: index === 0 ? '先跑一遍网关自检，确认接口都通。' : `继续检查：${command.title}。`, durationMs: 0 },
      tool,
    ], { status: 'streaming' })
    if (!(await sleep(session, context, 650))) return
    tool.status = 'ok'
    tool.output = command.output
    tool.endedAt = Date.now()
    updateItem(session, toolItem, { status: 'complete', blocks: toolItem.blocks })
  }

  // 6. 图片 + 文件 + notice 作为独立的 assistant 消息
  const finalItem = appendItem(session, 'assistant', [
    { type: 'image', attachment: DEMO_IMAGE_2 },
    {
      type: 'file',
      attachment: {
        id: 'att_demo_report',
        kind: 'file',
        name: '验收记录.md',
        mime: 'text/markdown; charset=utf-8',
        size: Buffer.byteLength(ACCEPTANCE_MD),
        url: `/api/v1/files?sessionId=${session.id}&path=${encodeURIComponent('docs\\VERIFICATION.md')}&token=${encodeURIComponent(TOKEN)}`,
      },
    },
    { type: 'notice', level: 'info', text: '演示回合结束，审批与问答都走 SSE 事件。' },
  ], { status: 'streaming' })
  if (!(await sleep(session, context, 260))) return
  updateItem(session, finalItem, { status: 'complete' })

  // 7. 回合结束；如果有排队消息则继续。
  endTurn(session, 'complete')
  const next = session.queue.shift()
  if (next !== undefined) {
    session.revision += 1
    startDemoTurn(session)
  }
}

/**
 * 处理一条新消息：入队 / 打断 / 直接启动演示回合。
 * @param {Session} session 会话
 * @param {string} text 文本
 * @param {string[]} attachmentIds 附件
 * @param {'queue' | 'interrupt'} mode 模式
 * @returns {Record<string, any>} 追加的用户消息
 */
function handleIncomingMessage(session, text, attachmentIds, mode) {
  /** @type {Array<Record<string, any>>} */
  const blocks = []
  if (text !== '') blocks.push({ type: 'text', text })
  for (const id of attachmentIds) {
    const attachment = attachments.get(id)
    if (attachment === undefined) continue
    blocks.push({ type: attachment.kind === 'image' ? 'image' : 'file', attachment: attachmentRef(attachment) })
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
  const item = appendItem(session, 'user', blocks)
  session.updatedAt = Date.now()
  session.lastPreview = previewOf(text !== '' ? text : '[附件]')
  session.lastRole = 'user'
  session.revision += 1
  scheduleSessionsBroadcast()

  if (session.status !== 'idle') {
    if (mode === 'interrupt') {
      cancelSession(session)
      session.queue = []
      startDemoTurn(session)
    } else {
      session.queue.push({ id: `q_${++sessionSeq}`, text: text !== '' ? text : '[附件]' })
      session.revision += 1
      pushSession(session)
    }
  } else {
    startDemoTurn(session)
  }
  return item
}

// ---------------------------------------------------------------------------
// 模型目录
// ---------------------------------------------------------------------------

const MODEL_CATALOG = {
  providers: [
    {
      id: 'opencode-go',
      name: 'opencode-go',
      models: [
        {
          id: 'deepseek-v4.1-flash',
          name: 'DeepSeek V4.1 Flash',
          contextWindow: 1000000,
          maxTokens: 384000,
          input: ['text', 'image'],
          reasoningEfforts: [
            { id: 'off', name: 'off' },
            { id: 'high', name: 'high' },
            { id: 'max', name: 'max' },
          ],
        },
        {
          id: 'deepseek-v4.1-pro',
          name: 'DeepSeek V4.1 Pro',
          contextWindow: 1000000,
          maxTokens: 384000,
          input: ['text', 'image'],
          reasoningEfforts: [
            { id: 'off', name: 'off' },
            { id: 'max', name: 'max' },
          ],
        },
      ],
    },
    {
      id: 'anthropic',
      name: 'anthropic',
      models: [
        {
          id: 'claude-sonnet-4.5',
          name: 'Claude Sonnet 4.5',
          contextWindow: 200000,
          maxTokens: 64000,
          input: ['text', 'image'],
          reasoningEfforts: [
            { id: 'off', name: 'off' },
            { id: 'high', name: 'high' },
          ],
        },
      ],
    },
  ],
  default: { provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' },
}

/**
 * DSH 0.3 风格的 groups 目录（模型带 reasoning:{efforts,defaultEffort}，没有 providers 字段）。
 * 手机端应能兼容渲染/当前标记/思考等级/模型名映射。
 */
const MODEL_CATALOG_GROUPS = {
  groups: MODEL_CATALOG.providers.map((provider) => ({
    id: provider.id,
    name: provider.name,
    models: provider.models.map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: {
        efforts: model.reasoningEfforts,
        defaultEffort: model.id === 'claude-sonnet-4.5' ? 'high' : 'max',
      },
    })),
  })),
  default: MODEL_CATALOG.default,
}

// ---------------------------------------------------------------------------
// 指令 / 技能目录（PROTOCOL §2.10）
// ---------------------------------------------------------------------------

const COMPOSER_CATALOG = {
  commands: [
    { name: 'compact', title: '压缩上下文', description: '压缩较早的对话，释放上下文空间', hint: null, needsInput: false, attachments: false, group: 'command', plugin: null },
    { name: 'goal', title: '目标', description: '设置或查看长期任务的目标', hint: '<目标描述>', needsInput: true, attachments: false, group: 'command', plugin: null },
    { name: 'deploy', title: 'deploy', description: 'Run deployment', hint: '<env>', needsInput: true, attachments: false, group: 'plugin', plugin: '部署插件' },
    { name: 'release', title: 'release', description: '打包并发布新版本', hint: '<版本号>', needsInput: true, attachments: false, group: 'plugin', plugin: '发布插件' },
  ],
  skills: [
    { name: 'office-xlsx', title: 'office-xlsx', description: '创建/读取 Excel 表格', modelInvocable: true },
    { name: 'office-docx', title: 'office-docx', description: '创建/编辑 Word 文档', modelInvocable: true },
  ],
}

let commandSeq = 0

/**
 * 模拟上下文用量变化（compact 后回落）。
 * @param {Session} session 会话
 * @param {(current: Record<string, any>) => Record<string, any>} updater 更新函数
 * @returns {void}
 */
function updateSessionContext(session, updater) {
  const current = session.context
  if (current === null || typeof current !== 'object') return
  const next = { ...current, ...updater(current) }
  const windowSize = Number(next.contextWindow)
  const used = Number(next.projectedTokens ?? next.pressureTokens ?? next.usedTokens)
  if (Number.isFinite(windowSize) && windowSize > 0 && Number.isFinite(used)) {
    next.percent = Math.max(0, Math.min(100, Math.round((used / windowSize) * 100)))
  }
  const breakdown = next.breakdown !== null && typeof next.breakdown === 'object' ? next.breakdown : null
  const systemTokens = Number(breakdown?.systemTokens) || 0
  const toolsTokens = Number(breakdown?.toolsTokens) || 0
  if (breakdown !== null && Number.isFinite(used)) {
    next.breakdown = {
      systemTokens,
      toolsTokens,
      messageTokens: Math.max(0, Math.round(used) - systemTokens - toolsTokens),
    }
  }
  session.context = next
}

/**
 * 执行一条 mock 斜杠指令：先落一条系统 notice，再异步更新结果。
 * @param {Session} session 会话
 * @param {Record<string, any>} command 指令定义
 * @returns {void}
 */
function runMockCommand(session, command) {
  const commandId = `cmd_${session.id}_${++commandSeq}`
  const item = appendItem(session, 'system', [{ type: 'notice', level: 'info', text: `/${command.name} 执行中…` }], { id: commandId })
  const finish = () => {
    if (command.name === 'compact') {
      const historyCount = session.items.filter((entry) => entry.role === 'user').length
      const compacted = Math.max(1, historyCount - 2)
      updateSessionContext(session, (current) => {
        const currentUsed = Number(current.projectedTokens ?? current.pressureTokens ?? current.usedTokens) || 0
        const nextUsed = Math.max(6000, Math.round(currentUsed * 0.45))
        return { usedTokens: nextUsed, projectedTokens: nextUsed, pressureTokens: nextUsed }
      })
      pushSession(session)
      updateItem(session, item, {
        blocks: [{ type: 'notice', level: 'info', text: `/compact 已完成：Compacted ${compacted} history items…` }],
      })
    } else {
      updateItem(session, item, { blocks: [{ type: 'notice', level: 'info', text: `/${command.name} 已完成` }] })
    }
  }
  const timer = setTimeout(finish, 900)
  timer.unref?.()
}

// ---------------------------------------------------------------------------
// API 路由
// ---------------------------------------------------------------------------

/**
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {URL} url URL
 * @returns {string | undefined} 令牌
 */
function presentedToken(req, url) {
  const header = req.headers.authorization
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim()
  const query = url.searchParams.get('token')
  if (typeof query === 'string' && query !== '') return query
  return readCookie(req, TOKEN_COOKIE)
}

/**
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {URL} url URL
 * @returns {boolean} 是否放行
 */
function authorized(req, url) {
  if (!STRICT) return true
  return presentedToken(req, url) === TOKEN
}

/**
 * @param {string} route 去掉前缀的路由
 * @returns {Record<string, any> | undefined} 会话
 */
function sessionById(route) {
  return sessions.get(route)
}

/**
 * 处理一个 API 请求。
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @param {URL} url URL
 * @returns {Promise<void>}
 */
async function handleApi(req, res, url) {
  const route = url.pathname.slice('/api/v1'.length)

  if (route === '/health' && req.method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      name: 'dsh-remote',
      version: PLUGIN_VERSION,
      protocol: PROTOCOL_VERSION,
      requiresToken: STRICT,
      hostName: HOST_NAME,
      startedAt: STARTED_AT,
      mock: true,
    })
    return
  }
  if (!authorized(req, url)) {
    sendError(res, 401, 'unauthorized', 'invalid or missing pairing token')
    return
  }

  if (route === '/mock/stream' && req.method === 'POST') {
    const body = await readJson(req, 8 * 1024)
    const session = sessionById(typeof body.sessionId === 'string' ? body.sessionId : 's_1')
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    if (session.readOnly === true) {
      sendError(res, 409, 'subagent_read_only', 'subagent session is read-only')
      return
    }
    startStreamingTurn(session)
    sendJson(res, 202, { ok: true, accepted: true })
    return
  }

  if (route === '/mock/state' && req.method === 'GET') {
    sendJson(res, 200, {
      ok: true,
      sse: {
        active: [...sseClients].filter((client) => !client.closed).length,
        total: sseConnectionTotal,
        watched: [...sseClients].filter((client) => !client.closed).map((client) => ({ id: client.id, watched: [...client.watched] })),
        heartbeatEnabled,
        pingIntervalMs,
      },
      watchRequests,
      sessionsRequests,
      messagePageRequests,
      sessionDetailRequests,
    })
    return
  }

  if (route === '/mock/sse-kill' && req.method === 'POST') {
    // 测试断线重连：粗暴掐断当前所有 SSE 连接（客户端应 onerror → 离线 → 退避重连）。
    const clients = [...sseClients]
    for (const client of clients) {
      client.closed = true
      sseClients.delete(client)
      try {
        client.res.destroy()
      } catch {
        // 已经断开。
      }
    }
    sendJson(res, 200, { ok: true, killed: clients.length })
    return
  }

  if (route === '/mock/sse-heartbeat' && req.method === 'POST') {
    // 测试看门狗半开：停发 ping；也可调小 ping 间隔 / 立即补发一次 ping。
    const body = await readJson(req, 8 * 1024)
    if (typeof body.enabled === 'boolean') heartbeatEnabled = body.enabled
    if (Number.isFinite(Number(body.intervalMs)) && Number(body.intervalMs) >= 50 && Number(body.intervalMs) <= 60000) {
      pingIntervalMs = Math.round(Number(body.intervalMs))
    }
    restartPingTimer()
    if (heartbeatEnabled) broadcast('ping', { at: Date.now() })
    sendJson(res, 200, {
      ok: true,
      heartbeatEnabled,
      pingIntervalMs,
      active: [...sseClients].filter((client) => !client.closed).length,
    })
    return
  }

  if (route === '/mock/features' && req.method === 'POST') {
    const body = await readJson(req, 8 * 1024)
    if (typeof body.context === 'boolean') MOCK_FEATURES.context = body.context
    if (typeof body.composer === 'boolean') MOCK_FEATURES.composer = body.composer
    sendJson(res, 200, { ok: true, features: { ...MOCK_FEATURES } })
    return
  }

  if (route === '/mock/models-mode' && req.method === 'POST') {
    const body = await readJson(req, 8 * 1024)
    modelCatalogMode = body.mode === 'groups' ? 'groups' : 'providers'
    sendJson(res, 200, { ok: true, mode: modelCatalogMode })
    return
  }

  if (route === '/server' && req.method === 'GET') {
    sendJson(res, 200, {
      name: 'DSH 远程',
      version: PLUGIN_VERSION,
      protocol: PROTOCOL_VERSION,
      hostName: HOST_NAME,
      platform: process.platform,
      startedAt: STARTED_AT,
      mock: true,
      features: {
        approvals: true,
        questions: true,
        uploads: true,
        downloads: true,
        deliverables: true,
        modelSwitch: true,
        createSession: true,
        search: false,
        context: MOCK_FEATURES.context,
        composer: MOCK_FEATURES.composer,
      },
      limits: { maxUploadBytes: MAX_UPLOAD_BYTES, maxMessageChars: MAX_MESSAGE_CHARS },
      defaults: { ...MODEL_CATALOG.default },
      approvalMode: APPROVAL_MODE,
      mock: true,
    })
    return
  }

  if (route === '/sessions' && req.method === 'GET') {
    sessionsRequests += 1
    const includeArchived = url.searchParams.get('archived') === '1' || url.searchParams.get('archived') === 'true'
    sendJson(res, 200, sessionsSnapshot(includeArchived))
    return
  }
  if (route === '/sessions' && req.method === 'POST') {
    const body = await readJson(req, 64 * 1024)
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : workspaces[0].id
    const workspace = workspaces.find((entry) => entry.id === workspaceId)
    if (workspace === undefined) {
      sendError(res, 400, 'invalid_request', `unknown workspace: ${workspaceId}`)
      return
    }
    const id = `s_${++sessionSeq}_${Date.now().toString(36)}`
    const session = createSession({
      id,
      title: typeof body.title === 'string' && body.title !== '' ? body.title : null,
      workspaceId,
      cwd: workspace.path,
      status: 'idle',
      updatedAt: Date.now(),
      model: {
        provider: typeof body.provider === 'string' ? body.provider : MODEL_CATALOG.default.provider,
        model: typeof body.model === 'string' ? body.model : MODEL_CATALOG.default.model,
        reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : MODEL_CATALOG.default.reasoningEffort,
      },
    })
    session.createdAt = Date.now()
    sendJson(res, 200, { session: sessionSummary(session) })
    scheduleSessionsBroadcast()
    return
  }

  if (route === '/models' && req.method === 'GET') {
    sendJson(res, 200, modelCatalogMode === 'groups' ? MODEL_CATALOG_GROUPS : MODEL_CATALOG)
    return
  }

  const sessionContextMatch = route.match(/^\/sessions\/([^/]+)\/context$/)
  if (sessionContextMatch !== null && req.method === 'GET') {
    const session = sessionById(sessionContextMatch[1])
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    sendJson(res, 200, { context: session.context ?? null })
    return
  }

  const sessionComposerMatch = route.match(/^\/sessions\/([^/]+)\/composer$/)
  if (sessionComposerMatch !== null && req.method === 'GET') {
    const session = sessionById(sessionComposerMatch[1])
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    // s_6 模拟 Host 指令服务不可用：客户端应静默隐藏入口。
    if (session.id === 's_6') {
      sendError(res, 500, 'internal_error', 'composer catalog unavailable')
      return
    }
    sendJson(res, 200, { sessionId: session.id, ...COMPOSER_CATALOG })
    return
  }

  const sessionCommandsMatch = route.match(/^\/sessions\/([^/]+)\/commands$/)
  if (sessionCommandsMatch !== null && req.method === 'POST') {
    const session = sessionById(sessionCommandsMatch[1])
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    if (session.readOnly === true) {
      sendError(res, 409, 'subagent_read_only', 'subagent session is read-only')
      return
    }
    const body = await readJson(req, 8 * 1024)
    const line = typeof body.line === 'string' ? body.line.trim() : ''
    const name = line.startsWith('/') ? line.slice(1).trim().split(/\s+/)[0] : ''
    const command = name === '' ? undefined : COMPOSER_CATALOG.commands.find((entry) => entry.name === name)
    if (line.startsWith('/') === false || command === undefined) {
      sendJson(res, 200, { ok: false, code: 'unknown_command' })
      return
    }
    runMockCommand(session, command)
    sendJson(res, 202, { ok: true, accepted: true })
    return
  }

  const sessionMessageMatch = route.match(/^\/sessions\/([^/]+)\/messages$/)
  if (sessionMessageMatch !== null && req.method === 'POST') {
    const session = sessionById(sessionMessageMatch[1])
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    let body
    try {
      body = await readJson(req, 4 * 1024 * 1024)
    } catch (error) {
      sendError(res, 400, 'invalid_request', error instanceof Error ? error.message : 'invalid body')
      return
    }
    const text = typeof body.text === 'string' ? body.text : ''
    const attachmentIds = Array.isArray(body.attachmentIds) ? body.attachmentIds.filter((id) => typeof id === 'string') : []
    if (text.trim() === '' && attachmentIds.length === 0) {
      sendError(res, 400, 'invalid_request', 'text is required')
      return
    }
    if (text.length > MAX_MESSAGE_CHARS) {
      sendError(res, 400, 'invalid_request', 'message too long')
      return
    }
    const mode = body.mode === 'interrupt' ? 'interrupt' : 'queue'
    const item = handleIncomingMessage(session, text, attachmentIds, mode)
    sendJson(res, 202, { ok: true, messageId: item.id, mode })
    return
  }

  const sessionCancelMatch = route.match(/^\/sessions\/([^/]+)\/cancel$/)
  if (sessionCancelMatch !== null && req.method === 'POST') {
    const session = sessionById(sessionCancelMatch[1])
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    cancelSession(session)
    sendJson(res, 200, { ok: true })
    return
  }

  const sessionFieldMatch = route.match(/^\/sessions\/([^/]+)\/(title|pinned|archived|model)$/)
  if (sessionFieldMatch !== null && req.method === 'POST') {
    const session = sessionById(sessionFieldMatch[1])
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    const field = sessionFieldMatch[2]
    const body = await readJson(req, 64 * 1024)
    if (field === 'title') {
      if (typeof body.title !== 'string' || body.title.trim() === '') {
        sendError(res, 400, 'invalid_request', 'title is required')
        return
      }
      session.title = body.title.trim().slice(0, 200)
      pushSession(session)
      sendJson(res, 200, { ok: true, title: session.title })
      return
    }
    if (field === 'pinned') {
      session.pinned = body.pinned === true
      pushSession(session)
      sendJson(res, 200, { ok: true })
      return
    }
    if (field === 'archived') {
      session.archived = body.archived === true
      pushSession(session)
      sendJson(res, 200, { ok: true })
      return
    }
    if (field === 'model') {
      session.model = {
        provider: typeof body.provider === 'string' ? body.provider : session.model.provider,
        model: typeof body.model === 'string' ? body.model : session.model.model,
        reasoningEffort: typeof body.reasoningEffort === 'string' ? body.reasoningEffort : session.model.reasoningEffort,
      }
      pushSession(session)
      sendJson(res, 200, { ok: true })
      return
    }
  }

  const sessionDetailMatch = route.match(/^\/sessions\/([^/]+)$/)
  if (sessionDetailMatch !== null && req.method === 'GET') {
    sessionDetailRequests += 1
    const session = sessionById(sessionDetailMatch[1])
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    sendJson(res, 200, { session: sessionDetail(session) })
    return
  }

  const sessionMessagesMatch = route.match(/^\/sessions\/([^/]+)\/messages$/)
  if (sessionMessagesMatch !== null && req.method === 'GET') {
    messagePageRequests += 1
    const session = sessionById(sessionMessagesMatch[1])
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 30) || 30, 1), 100)
    const beforeRaw = url.searchParams.get('before')
    const before = beforeRaw === null ? undefined : Number(beforeRaw)
    let candidates = session.items
    if (before !== undefined && Number.isFinite(before)) candidates = candidates.filter((item) => item.seq < before)
    const slice = candidates.slice(Math.max(0, candidates.length - limit))
    sendJson(res, 200, {
      sessionId: session.id,
      items: slice,
      hasMore: candidates.length > slice.length,
      oldestSeq: slice.length > 0 ? slice[0].seq : null,
      revision: session.revision,
    })
    return
  }

  if (route === '/watch' && req.method === 'POST') {
    watchRequests += 1
    const body = await readJson(req, 64 * 1024)
    const requested = Array.isArray(body.sessionIds) ? body.sessionIds.filter((id) => typeof id === 'string') : []
    const watching = requested.filter((id) => sessions.has(id))
    // 真实协议里 watch 属于发起它的那条 SSE 连接；HTTP POST 本身不带连接标识，
    // 这里按 X-Dsh-Device-Id / 来源 IP 找最近的连接，找不到再用全局最近一条。
    const address = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    const deviceId = typeof req.headers['x-dsh-device-id'] === 'string' ? req.headers['x-dsh-device-id'] : undefined
    const candidates = [...sseClients].filter((entry) => !entry.closed)
    const target = (deviceId === undefined ? undefined : candidates.filter((entry) => entry.deviceId === deviceId).at(-1))
      ?? candidates.filter((entry) => entry.address === address).at(-1)
      ?? candidates.at(-1)
    if (target !== undefined) {
      target.watched = new Set(watching)
      for (const id of watching) {
        const session = sessions.get(id)
        if (session === undefined) continue
        sendEvent(target, 'session', { rev: session.revision, session: sessionDetail(session) })
        sendEvent(target, 'transcript', {
          sessionId: session.id,
          items: session.items.slice(-50),
          revision: session.revision,
          hasMore: session.items.length > 50,
          oldestSeq: session.items.length > 0 ? session.items[Math.max(0, session.items.length - 50)].seq : null,
        })
      }
    }
    sendJson(res, 200, { ok: true, watching })
    return
  }

  if (route === '/devices' && req.method === 'POST') {
    await readJson(req, 16 * 1024).catch(() => ({}))
    sendJson(res, 200, { ok: true })
    return
  }

  if (route === '/pairing' && req.method === 'GET') {
    sendJson(res, 200, panelSnapshot())
    return
  }

  const approvalMatch = route.match(/^\/approvals\/([^/]+)$/)
  if (approvalMatch !== null && req.method === 'POST') {
    const body = await readJson(req, 16 * 1024)
    const decision = typeof body.decision === 'string' ? body.decision : ''
    for (const session of sessions.values()) {
      if (resolveApproval(session, approvalMatch[1], decision)) {
        sendJson(res, 200, { ok: true })
        return
      }
    }
    sendError(res, 409, 'conflict', 'approval is already resolved or expired')
    return
  }

  const questionMatch = route.match(/^\/questions\/([^/]+)$/)
  if (questionMatch !== null && req.method === 'POST') {
    await readJson(req, 64 * 1024).catch(() => ({}))
    for (const session of sessions.values()) {
      if (resolveQuestion(session, questionMatch[1], false)) {
        sendJson(res, 200, { ok: true })
        return
      }
    }
    sendError(res, 409, 'conflict', 'question is already resolved or expired')
    return
  }

  if (route === '/uploads' && req.method === 'POST') {
    const name = url.searchParams.get('name') ?? 'upload.bin'
    const kind = url.searchParams.get('kind') === 'image' ? 'image' : 'file'
    const mediaType = url.searchParams.get('mediaType') ?? undefined
    let bytes
    try {
      bytes = await readBody(req, MAX_UPLOAD_BYTES + 1)
    } catch {
      sendError(res, 413, 'invalid_request', 'upload too large')
      return
    }
    if (bytes.length > MAX_UPLOAD_BYTES) {
      sendError(res, 413, 'invalid_request', 'upload too large')
      return
    }
    if (bytes.length === 0) {
      sendError(res, 400, 'invalid_request', 'empty upload')
      return
    }
    const reference = addAttachment({ kind, name, mime: mediaType, bytes })
    log(`upload ${kind} ${name} (${bytes.length} bytes) -> ${reference.id}`)
    sendJson(res, 200, { attachment: reference })
    return
  }

  const attachmentMatch = route.match(/^\/attachments\/([^/]+)$/)
  if (attachmentMatch !== null && req.method === 'GET') {
    const attachment = attachments.get(attachmentMatch[1])
    if (attachment === undefined) {
      sendError(res, 404, 'not_found', 'attachment not found')
      return
    }
    res.writeHead(200, {
      'content-type': attachment.mime,
      'content-length': attachment.bytes.length,
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
      'cache-control': 'private, max-age=3600',
    })
    res.end(attachment.bytes)
    return
  }

  if (route === '/files' && req.method === 'POST') {
    // 兼容两种写法：/files/resolve 与 POST /files。
    sendError(res, 404, 'not_found', 'use POST /api/v1/files/resolve')
    return
  }

  const filesResolveRoute = route === '/files/resolve'
  if (filesResolveRoute && req.method === 'POST') {
    const body = await readJson(req, 64 * 1024)
    const session = sessionById(String(body.sessionId ?? ''))
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    const requested = String(body.path ?? '')
    const file = filesOf(session.id).find((entry) => entry.path === requested || entry.path.replace(/\\/g, '/') === requested.replace(/\\/g, '/'))
    if (file === undefined) {
      sendError(res, 404, 'not_found', 'file not found')
      return
    }
    sendJson(res, 200, {
      file: {
        name: file.name,
        path: file.path,
        size: file.size,
        mime: file.mime,
        downloadUrl: fileDownloadUrl(session.id, file.path),
      },
    })
    return
  }

  if (route === '/files' && req.method === 'GET') {
    const session = sessionById(url.searchParams.get('sessionId') ?? '')
    if (session === undefined) {
      sendError(res, 404, 'not_found', 'session not found')
      return
    }
    const requested = url.searchParams.get('path')
    if (requested === null) {
      sendJson(res, 200, {
        files: filesOf(session.id).map((file) => ({
          name: file.name,
          path: file.path,
          size: file.size,
          mime: file.mime,
          downloadUrl: fileDownloadUrl(session.id, file.path),
        })),
      })
      return
    }
    const file = filesOf(session.id).find((entry) => entry.path === requested || entry.path.replace(/\\/g, '/') === requested.replace(/\\/g, '/'))
    if (file === undefined) {
      sendError(res, 404, 'not_found', 'file not found')
      return
    }
    res.writeHead(200, {
      'content-type': file.mime,
      'content-length': file.bytes.length,
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      'cache-control': 'no-store',
    })
    res.end(file.bytes)
    return
  }

  sendError(res, 404, 'not_found', `unknown endpoint: ${req.method} ${url.pathname}`)
}

// ---------------------------------------------------------------------------
// 桌面面板同源接口
// ---------------------------------------------------------------------------

/** @returns {string[]} 局域网地址 */
function lanUrls() {
  /** @type {string[]} */
  const urls = [`http://127.0.0.1:${PORT}`]
  const interfaces = os.networkInterfaces()
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaces[name] ?? []) {
      if (info.family === 'IPv4' && !info.internal) urls.push(`http://${info.address}:${PORT}`)
    }
  }
  return urls
}

/** @returns {Record<string, any>} 面板快照 */
function panelSnapshot() {
  const urls = lanUrls()
  const payload = `dshremote://pair?v=1&u=${encodeURIComponent(urls[1] ?? urls[0])}&t=${encodeURIComponent(TOKEN)}&n=${encodeURIComponent(HOST_NAME)}`
  return {
    enabled: true,
    port: PORT,
    bind: HOST,
    urls,
    preferredUrl: urls[1] ?? urls[0],
    token: TOKEN,
    qrPayload: payload,
    devices: [{ id: 'dev_mock_1', name: 'Pixel 9（mock）', platform: 'android', lastSeenAt: Date.now() - 2 * MINUTE, address: '192.168.1.8' }],
    activeConnections: sseClients.size,
    version: PLUGIN_VERSION,
    protocol: PROTOCOL_VERSION,
    hostName: HOST_NAME,
    startedAt: STARTED_AT,
    mock: true,
  }
}

/**
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @returns {Promise<void>}
 */
async function handlePanel(req, res) {
  const address = req.socket.remoteAddress ?? ''
  const loopback = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
  if (!loopback) {
    sendError(res, 403, 'unauthorized', 'panel is loopback only')
    return
  }
  if (req.method === 'GET') {
    sendJson(res, 200, panelSnapshot())
    return
  }
  const body = await readJson(req, 64 * 1024).catch(() => ({}))
  if (body.action === 'regenerateToken') {
    sendJson(res, 200, { ok: true, token: TOKEN, qrPayload: panelSnapshot().qrPayload, mock: true })
    return
  }
  if (body.action === 'setEnabled') {
    sendJson(res, 200, { ok: true, restartRequired: false, mock: true })
    return
  }
  if (body.action === 'removeDevice') {
    sendJson(res, 200, { ok: true, mock: true })
    return
  }
  sendError(res, 400, 'invalid_request', `unknown action: ${String(body.action)}`)
}

// ---------------------------------------------------------------------------
// 主路由
// ---------------------------------------------------------------------------

/**
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @returns {Promise<void>}
 */
async function handleRequest(req, res) {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  const pathname = url.pathname
  if (VERBOSE) log(`${req.method} ${url.pathname}`)

  if (pathname === '/') {
    res.writeHead(302, { location: '/m/' })
    res.end()
    return
  }
  if (pathname === '/m' || pathname === '/m/') {
    const queryToken = url.searchParams.get('token')
    if (typeof queryToken === 'string' && queryToken !== '') {
      res.writeHead(302, {
        'set-cookie': `${TOKEN_COOKIE}=${encodeURIComponent(queryToken)}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly`,
        location: '/m/',
        'cache-control': 'no-store',
      })
      res.end()
      return
    }
    if (!authorized(req, url)) {
      serveUnauthorized(res)
      return
    }
    if (serveStatic(req, res, path.join(MOBILE_ROOT, 'index.html'))) return
    sendJson(res, 500, { error: { code: 'internal', message: 'plugin/mobile/index.html is missing', details: null } })
    return
  }
  if (pathname.startsWith('/m/')) {
    if (!authorized(req, url)) {
      serveUnauthorized(res)
      return
    }
    const filePath = resolveMobileFile(pathname)
    if (filePath !== undefined && serveStatic(req, res, filePath)) return
    // SPA 兜底：未知路径返回 index.html（hash 路由下一般用不到）。
    if (serveStatic(req, res, path.join(MOBILE_ROOT, 'index.html'))) return
    sendError(res, 404, 'not_found', 'asset not found')
    return
  }
  if (pathname === '/pair' || pathname === '/pair/') {
    const urls = lanUrls()
    const html = [
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
      '<title>DSH 远程 · 配对</title>',
      '<style>body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:28px 20px;background:#0f1115;color:#e7e9ee;line-height:1.65}',
      'h1{font-size:20px;margin:0 0 16px}p{margin:10px 0}code{background:#1b1f27;padding:3px 7px;border-radius:6px;word-break:break-all;font-size:13px}',
      'a{color:#4c8df6}.hint{color:#9aa0ab;font-size:13px}</style>',
      '<h1>DSH 远程（mock 网关）</h1>',
      '<p>手机与电脑连同一个 Wi-Fi 后，打开下面的地址：</p>',
      `<p>${urls.map((entry) => `<code>${escapeHtml(entry)}/m/?token=${escapeHtml(TOKEN)}</code>`).join('<br>')}</p>`,
      '<p class="hint">Android App 扫码内容：<code>' + escapeHtml(panelSnapshot().qrPayload) + '</code></p>',
      '<p class="hint">这是 tools/mock-gateway.mjs 提供的开发服务器，不是真实 DSH 网关。</p>',
    ].join('\n')
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(html)
    return
  }
  if (pathname === '/dsh-remote' || pathname.startsWith('/dsh-remote/')) {
    await handlePanel(req, res)
    return
  }
  if (!pathname.startsWith('/api/v1/')) {
    sendError(res, 404, 'not_found', 'no such route')
    return
  }
  if (pathname === '/api/v1/events' && req.method === 'GET') {
    if (!authorized(req, url)) {
      sendError(res, 401, 'unauthorized', 'invalid or missing pairing token')
      return
    }
    attachSse(req, res)
    return
  }
  await handleApi(req, res, url)
}

/**
 * 建立一条 SSE 连接。
 * @param {import('node:http').IncomingMessage} req 请求
 * @param {import('node:http').ServerResponse} res 响应
 * @returns {void}
 */
function attachSse(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  /** @type {SseClient} */
  const client = {
    res,
    id: ++eventSeq,
    watched: new Set(),
    closed: false,
    deviceId: typeof req.headers['x-dsh-device-id'] === 'string' ? req.headers['x-dsh-device-id'] : undefined,
    address: (req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''),
  }
  sseClients.add(client)
  sseConnectionTotal += 1
  log(`SSE connected (${sseClients.size} active)`)
  req.on('close', () => {
    client.closed = true
    sseClients.delete(client)
    log(`SSE disconnected (${sseClients.size} active)`)
  })
  sendEvent(client, 'hello', {
    protocol: PROTOCOL_VERSION,
    server: { name: 'DSH 远程（mock）', hostName: HOST_NAME, version: PLUGIN_VERSION },
    rev,
    startedAt: STARTED_AT,
  })
  sendEvent(client, 'sessions', sessionsSnapshot())
}

/** @param {import('node:http').ServerResponse} res 响应 @returns {void} */
function serveUnauthorized(res) {
  const html = [
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>DSH 远程 · 需要配对</title>',
    '<style>body{font-family:system-ui,sans-serif;margin:0;padding:32px;background:#0f1115;color:#e7e9ee;line-height:1.7}',
    'code{background:#1b1f27;padding:3px 7px;border-radius:6px;word-break:break-all}a{color:#4c8df6}</style>',
    '<h2>需要配对</h2>',
    '<p>请在电脑 DSH 的「手机访问」面板扫码，或用配对链接打开本页。</p>',
    `<p>mock 环境下直接打开：<code>/m/?token=${escapeHtml(TOKEN)}</code></p>`,
  ].join('\n')
  res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(html)
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

/**
 * 端口是否可用。分别检查 127.0.0.1 与 0.0.0.0：Windows 上已有服务只绑
 * 127.0.0.1 时，0.0.0.0 仍能绑定成功，但 localhost 请求会被那个服务抢走。
 * @param {number} port 端口
 * @param {string} host 地址
 * @returns {Promise<boolean>} 是否可用
 */
function isPortFree(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    try {
      probe.listen({ port, host, exclusive: true })
    } catch {
      resolve(false)
    }
  })
}

/**
 * 选择实际监听端口；被占用时自动向后找。
 * @param {number} start 起始端口
 * @returns {Promise<number>} 可用端口
 */
async function choosePort(start) {
  for (let offset = 0; offset < 10; offset += 1) {
    const candidate = start + offset
    const localhostFree = await isPortFree(candidate, '127.0.0.1')
    const anyFree = await isPortFree(candidate, '0.0.0.0')
    if (localhostFree && anyFree) {
      if (offset > 0) log(`端口 ${start} 在本机已被占用（127.0.0.1），自动改用 ${candidate}；要固定端口请加 --port=${candidate}`)
      return candidate
    }
  }
  log(`端口 ${start} 起的连续 10 个端口都不可用，仍尝试 ${start}`)
  return start
}

PORT = await choosePort(PORT)

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    console.error('[mock-gateway] request failed:', error)
    if (!res.headersSent) sendError(res, 500, 'internal', 'mock gateway internal error')
    else res.destroy()
  })
})
server.on('clientError', (_error, socket) => {
  try {
    socket.destroy()
  } catch {
    // 已经断开。
  }
})

let heartbeatEnabled = true
let pingIntervalMs = 15000
let pingTimer = null

/** 重新调度心跳定时器（测试可改间隔/停发）。 @returns {void} */
function restartPingTimer() {
  if (pingTimer !== null) clearInterval(pingTimer)
  pingTimer = setInterval(() => {
    if (heartbeatEnabled) broadcast('ping', { at: Date.now() })
  }, pingIntervalMs)
  pingTimer.unref?.()
}

restartPingTimer()

server.listen(PORT, HOST, () => {
  const urls = lanUrls()
  log(`listening on ${HOST}:${PORT} (${STRICT ? 'strict token' : 'lenient token'}${FAST ? ', fast demo' : ''})`)
  log(`mobile UI:  http://127.0.0.1:${PORT}/m/?token=${encodeURIComponent(TOKEN)}`)
  for (const url of urls.slice(1)) log(`LAN:        ${url}/m/?token=${encodeURIComponent(TOKEN)}`)
  log(`health:     http://127.0.0.1:${PORT}/api/v1/health`)
  log('press Ctrl+C to stop')
})

/** @param {string} signal 信号 @returns {void} */
function shutdown(signal) {
  log(`${signal}: shutting down`)
  clearInterval(pingTimer)
  if (sessionsBroadcastTimer !== undefined) clearTimeout(sessionsBroadcastTimer)
  for (const session of sessions.values()) stopDemo(session)
  for (const client of sseClients) {
    try {
      client.res.end()
    } catch {
      // 忽略。
    }
  }
  sseClients.clear()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
