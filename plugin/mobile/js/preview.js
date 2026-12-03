/**
 * 应用内文件预览页（全屏覆盖层，不动会话路由与滚动位置）。
 *
 * - Markdown：复用现有 markdown 渲染器；
 * - 文本/代码：等宽代码块 + highlight.js 高亮，超大文件截断；
 * - 图片：直接展示；
 * - PDF：原生桥 renderPdf 渲染前 N 页，浏览器降级为信息卡 + 下载；
 * - Office/二进制：信息卡 + 下载 / 用其他应用打开。
 *
 * 打开预览时**不下载**，只有点顶栏下载图标（或信息卡里的下载按钮）才走 bridge.download。
 * @module dsh-remote-mobile/preview
 */
import * as bridge from './bridge.js'
import { renderMarkdown } from './markdown.js'
import { esc, fmtBytes, startDownloadPill, updateDownloadPill, finishDownloadPill } from './util.js'

/** 文本预览最多读取的字符数（约 512KB）。 */
const TEXT_MAX_CHARS = 512 * 1024
/** 文本预览最多展示的行数。 */
const TEXT_MAX_LINES = 5000
/** 超过这个大小直接给信息卡 + 下载（不整块拉取）。 */
const TEXT_SIZE_LIMIT = 2 * 1024 * 1024
/** 超过这个长度不再做语法高亮（避免卡顿）。 */
const HIGHLIGHT_SIZE_LIMIT = 200 * 1024

const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path d="M12 3v12m0 0l-4-4m4 4l4-4M5 21h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'

/** 需要按文本预览的扩展名。 */
const TEXT_EXTENSIONS = new Set([
  'txt', 'text', 'log', 'csv', 'tsv', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h',
  'cc', 'cpp', 'hpp', 'cs', 'php', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'css', 'scss', 'less',
  'html', 'htm', 'xml', 'vue', 'svelte', 'gradle', 'properties', 'dockerfile', 'makefile', 'gitignore',
])

/** 需要按 Markdown 预览的扩展名。 */
const MARKDOWN_EXTENSIONS = new Set(['md', 'markdown', 'mdown', 'mkd'])

/** 需要按图片预览的扩展名。 */
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico'])

/** 无扩展名也当文本处理的名字。 */
const TEXT_BASENAMES = new Set(['dockerfile', 'makefile', 'license', 'readme', 'procfile', 'notice', 'copying'])

/** 扩展名 → highlight.js 语言名。 */
const LANGUAGE_BY_EXTENSION = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  json: 'json', jsonc: 'json',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
  java: 'java', kt: 'kotlin', kts: 'kotlin', swift: 'swift',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp',
  php: 'php', sh: 'bash', bash: 'bash', zsh: 'bash',
  ps1: 'powershell', bat: 'dos', cmd: 'dos',
  sql: 'sql', css: 'css', scss: 'scss', less: 'less',
  html: 'xml', htm: 'xml', xml: 'xml', vue: 'xml', svelte: 'xml',
  yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini', properties: 'properties',
  md: 'markdown', markdown: 'markdown',
  dockerfile: 'dockerfile', makefile: 'makefile', gradle: 'groovy',
}

/** @type {{ api: any, showToast: (text: string) => void }} */
let config = { api: null, showToast: () => {} }

/** @type {HTMLElement | null} */
let previewEl = null
/** @type {HTMLElement | null} */
let bodyEl = null
/** @type {HTMLElement | null} */
let titleEl = null
/** @type {HTMLButtonElement | null} */
let downloadBtn = null
/** @type {Record<string, any> | null} */
let currentSource = null
let requestSeq = 0
let downloading = false
let escapeBound = false

/**
 * 初始化预览模块（页面启动时调一次）。
 * @param {{ api: any, showToast: (text: string) => void }} nextConfig 依赖
 * @returns {void}
 */
export function initPreview(nextConfig) {
  config = { ...config, ...nextConfig }
  if (escapeBound === false) {
    escapeBound = true
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && previewEl !== null) {
        event.preventDefault()
        closeFilePreview()
      }
    })
  }
}

/** @returns {boolean} 预览页是否打开 */
export function isFilePreviewOpen() {
  return previewEl !== null
}

/** @returns {void} 关闭预览页（保留会话路由与滚动位置） */
export function closeFilePreview() {
  requestSeq += 1
  downloading = false
  if (previewEl !== null) {
    previewEl.remove()
    previewEl = null
  }
  bodyEl = null
  titleEl = null
  downloadBtn = null
  currentSource = null
}

/**
 * 打开文件预览。
 * @param {{ sessionId?: string, path?: string, url?: string, name?: string, mime?: string, size?: number }} source 文件来源
 * @returns {void}
 */
export function openFilePreview(source) {
  const initial = source !== null && typeof source === 'object' ? source : {}
  closeFilePreview()
  requestSeq += 1
  const seq = requestSeq
  currentSource = { ...initial, name: String(initial.name ?? '文件') }
  mountPreview(currentSource.name)
  void loadPreview(seq)
}

/**
 * 挂载预览页骨架。
 * @param {string} name 文件名
 * @returns {void}
 */
function mountPreview(name) {
  const element = document.createElement('div')
  element.className = 'preview'
  element.setAttribute('data-preview', '1')
  element.setAttribute('role', 'dialog')
  element.setAttribute('aria-label', '文件预览')
  element.innerHTML = [
    '<header class="preview-bar">',
    '<button type="button" class="icon-btn back-btn" data-preview-action="close" aria-label="返回">←</button>',
    '<div class="preview-title" data-preview-title></div>',
    `<button type="button" class="icon-btn preview-download" data-preview-action="download" aria-label="下载">${DOWNLOAD_ICON}</button>`,
    '</header>',
    '<div class="preview-body" data-preview-body></div>',
  ].join('')
  element.addEventListener('click', onPreviewClick)
  element.addEventListener('error', onPreviewError, true)
  document.body.appendChild(element)
  previewEl = element
  bodyEl = /** @type {HTMLElement | null} */ (element.querySelector('[data-preview-body]'))
  titleEl = /** @type {HTMLElement | null} */ (element.querySelector('[data-preview-title]'))
  downloadBtn = /** @type {HTMLButtonElement | null} */ (element.querySelector('[data-preview-action="download"]'))
  setPreviewTitle(name)
  if (bodyEl !== null) bodyEl.innerHTML = loadingHtml('正在加载…')
}

/**
 * 设置预览标题。
 * @param {string} name 文件名
 * @returns {void}
 */
function setPreviewTitle(name) {
  if (titleEl === null) return
  titleEl.textContent = name
  titleEl.title = name
}

/**
 * 解析工作区文件并展示预览。
 * @param {number} [seq] 请求序号
 * @returns {Promise<void>} 完成
 */
async function loadPreview(seq = requestSeq) {
  const source = currentSource
  if (source === null) return
  try {
    let file = source
    const needsResolve = (typeof source.url !== 'string' || source.url === '') && typeof source.sessionId === 'string' && source.sessionId !== '' && typeof source.path === 'string' && source.path !== ''
    if (needsResolve) {
      const result = await config.api.request('/api/v1/files/resolve', {
        method: 'POST',
        body: { sessionId: source.sessionId, path: source.path },
      })
      const resolved = result?.file
      if (resolved === null || typeof resolved !== 'object' || typeof resolved.downloadUrl !== 'string' || resolved.downloadUrl === '') {
        throw new Error('无法打开该文件')
      }
      file = {
        ...source,
        url: config.api.fileUrl(resolved.downloadUrl),
        name: String(resolved.name ?? source.name ?? '文件'),
        mime: String(resolved.mime ?? ''),
        size: typeof resolved.size === 'number' ? resolved.size : undefined,
        path: typeof resolved.path === 'string' ? resolved.path : source.path,
      }
    } else if (typeof file.url === 'string' && file.url !== '') {
      file = { ...file, url: config.api !== null ? config.api.fileUrl(file.url) : file.url }
    } else {
      throw new Error('无法打开该文件')
    }
    if (seq !== requestSeq) return
    currentSource = { ...source, ...file }
    setPreviewTitle(String(currentSource.name ?? '文件'))
    await renderPreview(seq)
  } catch (error) {
    if (seq !== requestSeq) return
    renderPreviewError(error)
  }
}

/**
 * 按文件类型渲染预览内容。
 * @param {number} seq 请求序号
 * @returns {Promise<void>} 完成
 */
async function renderPreview(seq) {
  const item = currentSource
  if (item === null || bodyEl === null) return
  const kind = classifyPreview(item.name, item.mime)
  if (kind === 'image') {
    bodyEl.innerHTML = `<img class="preview-image" src="${esc(item.url)}" alt="${esc(item.name)}">`
    return
  }
  if (kind === 'pdf') {
    await renderPdfPreview(seq, item)
    return
  }
  if (kind === 'markdown' || kind === 'text') {
    if (typeof item.size === 'number' && item.size > TEXT_SIZE_LIMIT) {
      bodyEl.innerHTML = infoCardHtml(item, '文件较大，暂不在应用内预览，可下载查看。')
      return
    }
    bodyEl.innerHTML = loadingHtml('正在读取…')
    const text = await fetchText(item.url)
    if (seq !== requestSeq) return
    const truncated = truncateText(text)
    const notice = truncated.truncated
      ? '<div class="preview-truncated">内容过长，已截断，可下载查看。</div>'
      : ''
    if (kind === 'markdown') {
      bodyEl.innerHTML = `${notice}<div class="md preview-md">${renderMarkdown(truncated.text)}</div>`
    } else {
      bodyEl.innerHTML = `${notice}${codeHtml(truncated.text, item.name)}`
    }
    return
  }
  bodyEl.innerHTML = infoCardHtml(item, '')
}

/**
 * PDF 预览：原生桥渲染前 N 页；无桥/失败时降级信息卡。
 * @param {number} seq 请求序号
 * @param {Record<string, any>} item 当前文件
 * @returns {Promise<void>} 完成
 */
async function renderPdfPreview(seq, item) {
  if (bodyEl === null) return
  if (bridge.hasPdfRenderer() === false) {
    bodyEl.innerHTML = infoCardHtml(item, '当前环境不支持 PDF 预览，可下载查看。')
    return
  }
  bodyEl.innerHTML = loadingHtml('正在渲染 PDF…')
  try {
    const result = await bridge.renderPdf({ url: item.url, name: item.name })
    if (seq !== requestSeq) return
    const pages = pdfPages(result)
    if (pages.length === 0) throw new Error('没有可显示的页面')
    bodyEl.innerHTML = `<div class="preview-pdf">${pages.map((page, index) => `<img class="preview-pdf-page" src="${esc(page)}" alt="第 ${index + 1} 页" loading="lazy">`).join('')}</div>`
  } catch {
    if (seq !== requestSeq) return
    bodyEl.innerHTML = infoCardHtml(item, 'PDF 预览失败，可下载查看。', true)
  }
}

/**
 * 从原生返回负载里取 PDF 页面图片列表。
 * @param {any} result 原生结果
 * @returns {string[]} 页面图片 URL/dataURL
 */
function pdfPages(result) {
  if (Array.isArray(result)) return result.map(pageUrlOf).filter((page) => page !== '')
  const candidate = result?.pages ?? result?.images ?? result?.urls ?? result?.dataUrls
  return Array.isArray(candidate) ? candidate.map(pageUrlOf).filter((page) => page !== '') : []
}

/**
 * @param {any} item 页面项
 * @returns {string} 页面图片地址
 */
function pageUrlOf(item) {
  if (typeof item === 'string') return item
  if (item !== null && typeof item === 'object') {
    if (typeof item.url === 'string') return item.url
    if (typeof item.dataUrl === 'string') return item.dataUrl
    if (typeof item.src === 'string') return item.src
  }
  return ''
}

/**
 * 读取文本内容（同源 fetch，downloadUrl 已带 token）。
 * @param {string} url 地址
 * @returns {Promise<string>} 文本
 */
async function fetchText(url) {
  if (typeof url !== 'string' || url === '') throw new Error('无法打开该文件')
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`文件读取失败（${response.status}）`)
  return response.text()
}

/**
 * 截断过长文本。
 * @param {string} value 原文
 * @returns {{ text: string, truncated: boolean }} 结果
 */
function truncateText(value) {
  let text = typeof value === 'string' ? value : ''
  let truncated = false
  if (text.length > TEXT_MAX_CHARS) {
    text = text.slice(0, TEXT_MAX_CHARS)
    truncated = true
  }
  const lines = text.split('\n')
  if (lines.length > TEXT_MAX_LINES) {
    text = lines.slice(0, TEXT_MAX_LINES).join('\n')
    truncated = true
  }
  return { text, truncated }
}

/**
 * 是否是文本类文件。
 * @param {string} name 文件名
 * @param {string} mime mime
 * @returns {boolean} 结果
 */
function isTextLike(name, mime) {
  const type = String(mime ?? '').toLowerCase()
  if (type.startsWith('text/') || type === 'application/json' || type === 'application/xml' || type === 'application/x-yaml') return true
  if (TEXT_BASENAMES.has(String(name ?? '').toLowerCase())) return true
  return TEXT_EXTENSIONS.has(extensionOf(name))
}

/**
 * 判断预览类型。
 * @param {string} name 文件名
 * @param {string} mime mime
 * @returns {'markdown' | 'text' | 'image' | 'pdf' | 'binary'} 类型
 */
function classifyPreview(name, mime) {
  const type = String(mime ?? '').toLowerCase()
  const ext = extensionOf(name)
  if (type === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (type.startsWith('image/') || IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (MARKDOWN_EXTENSIONS.has(ext) || type === 'text/markdown') return 'markdown'
  if (isTextLike(name, mime)) return 'text'
  return 'binary'
}

/**
 * @param {string} name 文件名
 * @returns {string} 小写扩展名
 */
function extensionOf(name) {
  const value = String(name ?? '').toLowerCase()
  const index = value.lastIndexOf('.')
  return index >= 0 ? value.slice(index + 1) : ''
}

/**
 * 文本预览 HTML（代码块 + 高亮）。
 * @param {string} text 文本
 * @param {string} name 文件名
 * @returns {string} HTML
 */
function codeHtml(text, name) {
  const ext = extensionOf(name)
  const language = LANGUAGE_BY_EXTENSION[ext] ?? ''
  let highlighted = esc(text)
  if (typeof window.hljs !== 'undefined' && text.length <= HIGHLIGHT_SIZE_LIMIT) {
    try {
      if (language !== '' && typeof window.hljs.getLanguage === 'function' && window.hljs.getLanguage(language)) {
        highlighted = window.hljs.highlight(text, { language, ignoreIllegals: true }).value
      } else {
        highlighted = window.hljs.highlightAuto(text).value
      }
    } catch {
      highlighted = esc(text)
    }
  }
  return [
    '<div class="code-block preview-code-block">',
    `<div class="code-head"><span class="code-lang">${esc(language === '' ? 'text' : language)}</span>`,
    '<button class="code-copy" type="button" data-action="copy-code">复制</button></div>',
    `<pre class="code-pre"><code class="hljs">${highlighted}</code></pre>`,
    '</div>',
  ].join('')
}

/**
 * 加载中占位。
 * @param {string} text 文案
 * @returns {string} HTML
 */
function loadingHtml(text) {
  return `<div class="preview-loading"><span class="spinner" aria-hidden="true"></span><span>${esc(text)}</span></div>`
}

/**
 * 信息卡（Office/二进制/大文件/降级场景）。
 * @param {Record<string, any>} item 文件
 * @param {string} note 说明
 * @param {boolean} [retryable] 是否可重试
 * @returns {string} HTML
 */
function infoCardHtml(item, note, retryable = false) {
  /** @type {Array<[string, string]>} */
  const rows = []
  if (typeof item.mime === 'string' && item.mime !== '') rows.push(['类型', item.mime])
  if (Number.isFinite(Number(item.size)) && Number(item.size) > 0) rows.push(['大小', fmtBytes(Number(item.size))])
  if (typeof item.path === 'string' && item.path !== '') rows.push(['位置', item.path])
  const rowHtml = rows.map(([label, value]) => `<div class="preview-info-row"><span class="preview-info-label">${esc(label)}</span><span class="preview-info-value">${esc(value)}</span></div>`).join('')
  const openApp = bridge.hasOpenFile() ? '<button type="button" class="btn btn-secondary" data-preview-action="open-app">用其他应用打开</button>' : ''
  const retry = retryable ? '<button type="button" class="btn btn-secondary" data-preview-action="retry">重试</button>' : ''
  return [
    '<div class="preview-info">',
    '<div class="preview-info-icon" aria-hidden="true">件</div>',
    `<div class="preview-info-name">${esc(item.name ?? '文件')}</div>`,
    rowHtml === '' ? '' : `<div class="preview-info-rows">${rowHtml}</div>`,
    note === '' ? '' : `<div class="preview-info-note">${esc(note)}</div>`,
    `<div class="preview-actions">${openApp}${retry}<button type="button" class="btn btn-primary" data-preview-action="download">下载</button></div>`,
    '</div>',
  ].join('')
}

/**
 * 预览加载失败。
 * @param {unknown} error 错误
 * @returns {void}
 */
function renderPreviewError(error) {
  if (bodyEl === null) return
  const message = error instanceof Error && error.message !== '' ? error.message : '文件加载失败'
  bodyEl.innerHTML = [
    '<div class="preview-error">',
    '<div class="preview-error-title">文件加载失败</div>',
    `<div class="preview-error-detail">${esc(message)}</div>`,
    '<div class="preview-actions">',
    '<button type="button" class="btn btn-secondary" data-preview-action="retry">重试</button>',
    '<button type="button" class="btn btn-primary" data-preview-action="download">下载</button>',
    '</div>',
    '</div>',
  ].join('')
}

/**
 * 预览页点击委托。
 * @param {MouseEvent} event 事件
 * @returns {void}
 */
function onPreviewClick(event) {
  const target = /** @type {HTMLElement} */ (event.target)
  const button = target.closest('[data-preview-action]')
  if (!(button instanceof HTMLElement)) return
  const action = button.getAttribute('data-preview-action') ?? ''
  if (action === 'close') {
    event.preventDefault()
    closeFilePreview()
    return
  }
  if (action === 'download') {
    event.preventDefault()
    void downloadCurrentFile()
    return
  }
  if (action === 'retry') {
    event.preventDefault()
    const source = currentSource
    if (source !== null) openFilePreview(source)
    return
  }
  if (action === 'open-app') {
    event.preventDefault()
    void openCurrentWithOtherApp()
    return
  }
}

/**
 * 图片加载失败时降级成信息卡。
 * @param {Event} event 错误事件
 * @returns {void}
 */
function onPreviewError(event) {
  const target = event.target
  if (!(target instanceof HTMLImageElement) || bodyEl === null) return
  const item = currentSource
  if (item === null) return
  const kind = classifyPreview(item.name, item.mime)
  if (kind !== 'image' && kind !== 'pdf') return
  bodyEl.innerHTML = infoCardHtml(item, '预览加载失败，可下载查看。')
}

/**
 * 点顶栏/信息卡下载按钮才真正下载。
 * @returns {Promise<void>} 完成
 */
async function downloadCurrentFile() {
  const item = currentSource
  if (item === null || typeof item.url !== 'string' || item.url === '' || downloading) return
  downloading = true
  if (downloadBtn !== null) downloadBtn.disabled = true
  const label = item.name !== undefined && item.name !== '' ? item.name : '文件'
  const nativeDownload = bridge.hasMethod('download')
  const pillId = startDownloadPill(label)
  try {
    const url = config.api !== null ? config.api.fileUrl(item.url) : item.url
    const result = await bridge.download({ url, filename: item.name ?? '', mime: item.mime ?? '' }, {
      onPhase: (payload) => {
        if (payload.phase === 'start') updateDownloadPill(pillId, { name: payload.filename || label })
        else if (payload.phase === 'progress') updateDownloadPill(pillId, { percent: payload.percent })
      },
    })
    finishDownloadPill(pillId, !nativeDownload || result === null ? 'browser' : 'done')
  } catch {
    finishDownloadPill(pillId, 'error')
  } finally {
    downloading = false
    if (downloadBtn !== null) downloadBtn.disabled = false
  }
}

/**
 * 用其他应用打开当前文件（仅原生桥）。
 * @returns {Promise<void>} 完成
 */
async function openCurrentWithOtherApp() {
  const item = currentSource
  if (item === null || typeof item.url !== 'string' || item.url === '') return
  const url = config.api !== null ? config.api.fileUrl(item.url) : item.url
  try {
    await bridge.openFile({ url, name: item.name ?? '', mime: item.mime ?? '' })
    config.showToast('已交给系统应用打开')
  } catch (error) {
    config.showToast(error instanceof Error && error.message !== '' ? error.message : '无法用其他应用打开')
  }
}
