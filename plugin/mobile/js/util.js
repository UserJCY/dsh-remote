/**
 * 通用工具函数。
 * @module dsh-remote-mobile/util
 */

/**
 * HTML 转义。
 * @param {unknown} value 任意值
 * @returns {string} 转义后的字符串
 */
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
  ))
}

/** @param {number} value 数值 @param {number} [length] 位数 @returns {string} 补零 */
export function pad(value, length = 2) {
  return String(value).padStart(length, '0')
}

/** @param {number} time 时间戳 @returns {string} HH:MM */
export function fmtTime(time) {
  const date = new Date(Number(time) || 0)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** @param {number} time 时间戳 @returns {string} 列表用相对时间 */
export function fmtListTime(time) {
  const timestamp = Number(time)
  if (!timestamp) return ''
  const date = new Date(timestamp)
  const now = new Date()
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  if (sameDay) return fmtTime(timestamp)
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (date.getFullYear() === yesterday.getFullYear()
    && date.getMonth() === yesterday.getMonth()
    && date.getDate() === yesterday.getDate()) return '昨天'
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`
}

/** @param {number} time 时间戳 @returns {string} 完整日期时间 */
export function fmtDateTime(time) {
  const date = new Date(Number(time) || 0)
  return `${date.getMonth() + 1}月${date.getDate()}日 ${fmtTime(time)}`
}

/** @param {number} bytes 字节数 @returns {string} 可读大小 */
export function fmtBytes(bytes) {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`
  if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(value < 10 * 1024 * 1024 ? 1 : 0)} MB`
  return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/**
 * 紧凑 token 数（上下文面板用）：1.2k / 12k / 1.1M。
 * @param {number} value token 数
 * @returns {string} 文案
 */
export function fmtTokens(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return '—'
  if (number < 1000) return String(Math.round(number))
  const scaled = (divisor, unit) => {
    const amount = number / divisor
    const text = amount >= 100 ? String(Math.round(amount)) : amount.toFixed(1).replace(/\.0$/, '')
    return `${text}${unit}`
  }
  if (number < 1000 * 1000) return scaled(1000, 'k')
  return scaled(1000 * 1000, 'M')
}

/** @param {number} ms 毫秒 @returns {string} 时长文案 */
export function fmtDuration(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value) || value <= 0) return ''
  if (value < 1000) return `${Math.round(value)} ms`
  if (value < 60 * 1000) return `${(value / 1000).toFixed(value < 10 * 1000 ? 1 : 0)} 秒`
  const minutes = Math.floor(value / 60000)
  const seconds = Math.round((value % 60000) / 1000)
  return `${minutes} 分 ${seconds} 秒`
}

/**
 * 去掉 Markdown 标记的纯文本摘要。
 * @param {string} text 原文
 * @param {number} [max] 最大长度
 * @returns {string} 摘要
 */
export function plainPreview(text, max = 140) {
  const plain = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max)}…` : plain
}

/**
 * 防抖。
 * @param {(...args: any[]) => void} fn 函数
 * @param {number} delay 延迟毫秒
 * @returns {(...args: any[]) => void} 包装后的函数
 */
export function debounce(fn, delay) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer
  return (...args) => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      fn(...args)
    }, delay)
  }
}

/**
 * 生成 UUID（不可用时退化为随机串）。
 * @returns {string} uuid
 */
export function uuid() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {
    // 继续走降级。
  }
  return `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/** @param {number} ms 毫秒 @returns {Promise<void>} 等待 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 把服务端相对 URL 变成绝对 URL（同源）。
 * @param {string} url 相对或绝对 URL
 * @param {string} [token] 令牌
 * @returns {string} 绝对 URL
 */
export function absoluteUrl(url, token) {
  if (typeof url !== 'string' || url === '') return ''
  let absolute = url
  if (!/^https?:\/\//i.test(url)) {
    absolute = url.startsWith('/') ? `${location.origin}${url}` : new URL(url, `${location.origin}${location.pathname}`).href
  }
  if (token && token !== '' && !/[?&]token=/.test(absolute)) {
    absolute += `${absolute.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`
  }
  return absolute
}

/** @param {unknown} value 值 @returns {boolean} 是否对象 */
export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 会话状态展示信息。
 * @param {string} status 协议状态
 * @returns {{ label: string, tone: string }} 展示信息
 */
export function statusInfo(status) {
  switch (status) {
    case 'running': return { label: '运行中', tone: 'running' }
    case 'waiting_approval': return { label: '等待审批', tone: 'waiting' }
    case 'waiting_question': return { label: '等待回答', tone: 'waiting' }
    case 'error': return { label: '出错', tone: 'error' }
    default: return { label: '空闲', tone: 'idle' }
  }
}

/**
 * 工具调用状态的符号与色调。
 * @param {string} status 工具状态
 * @returns {{ mark: string, tone: string }} 展示信息
 */
export function toolStatusInfo(status) {
  switch (status) {
    case 'running': return { mark: '…', tone: 'running' }
    case 'ok': return { mark: '✓', tone: 'ok' }
    case 'error': return { mark: '✕', tone: 'error' }
    case 'denied': return { mark: '⊘', tone: 'error' }
    case 'cancelled': return { mark: '—', tone: 'muted' }
    default: return { mark: '·', tone: 'muted' }
  }
}

// ---------------------------------------------------------------------------
// 下载提示浮标（原生下载与浏览器降级共用，覆盖在预览/弹层之上）
// ---------------------------------------------------------------------------

/** @type {{ root: HTMLElement | null, seq: number, pills: Map<number, Record<string, any>> }} */
const downloadPills = { root: null, seq: 0, pills: new Map() }

/** @returns {HTMLElement} 浮标容器 */
function downloadPillRoot() {
  if (downloadPills.root !== null && downloadPills.root.isConnected) return downloadPills.root
  const root = document.createElement('div')
  root.id = 'download-pill-root'
  root.hidden = true
  document.body.appendChild(root)
  downloadPills.root = root
  return root
}

/** @returns {void} 重绘下载浮标（并发时展示最新一条 + 数量） */
function renderDownloadPill() {
  const root = downloadPillRoot()
  const entries = [...downloadPills.pills.values()]
  if (entries.length === 0) {
    root.hidden = true
    root.replaceChildren()
    return
  }
  const entry = entries[entries.length - 1]
  const count = entries.length > 1 ? `<span class="download-pill-count">· ${entries.length} 个下载</span>` : ''
  let icon = '<span class="download-pill-spinner" aria-hidden="true"></span>'
  let text = `开始下载：${entry.name}`
  let note = ''
  let bar = ''
  if (entry.status === 'progress') {
    const percent = Math.max(0, Math.min(100, Math.round(Number(entry.percent) || 0)))
    text = `下载中：${entry.name}`
    note = `<span class="download-pill-percent">${percent}%</span>`
    bar = `<span class="download-pill-bar"><i style="width:${percent}%"></i></span>`
  } else if (entry.status === 'done') {
    icon = '<span class="download-pill-check" aria-hidden="true">✓</span>'
    text = `已下载：${entry.name}`
    note = '<span class="download-pill-note">已保存到手机「下载」目录</span>'
  } else if (entry.status === 'error') {
    icon = '<span class="download-pill-error" aria-hidden="true">!</span>'
    text = `下载失败：${entry.name}`
  } else if (entry.status === 'browser') {
    icon = '<span class="download-pill-check" aria-hidden="true">✓</span>'
    text = `浏览器已开始下载：${entry.name}`
    note = '<span class="download-pill-note">可在下载列表查看</span>'
  }
  root.innerHTML = [
    `<div class="download-pill is-${entry.status}">`,
    `<span class="download-pill-icon">${icon}</span>`,
    '<span class="download-pill-body">',
    `<span class="download-pill-line"><span class="download-pill-text">${esc(text)}</span>${note}${count}</span>`,
    bar,
    '</span>',
    '</div>',
  ].join('')
  root.hidden = false
}

/**
 * 开始一次下载提示。
 * @param {string} name 文件名
 * @returns {number} 提示 id
 */
export function startDownloadPill(name) {
  const id = ++downloadPills.seq
  downloadPills.pills.set(id, {
    id,
    name: typeof name === 'string' && name.trim() !== '' ? name.trim() : '文件',
    status: 'start',
    percent: 0,
    timer: null,
  })
  renderDownloadPill()
  return id
}

/**
 * 更新下载进度/文件名。
 * @param {number} id 提示 id
 * @param {Record<string, any>} patch 更新内容
 * @returns {void}
 */
export function updateDownloadPill(id, patch = {}) {
  const entry = downloadPills.pills.get(id)
  if (entry === undefined) return
  if (typeof patch.name === 'string' && patch.name.trim() !== '') entry.name = patch.name.trim()
  if (patch.percent !== undefined && Number.isFinite(Number(patch.percent))) {
    entry.percent = Math.max(0, Math.min(100, Number(patch.percent)))
    if (entry.status !== 'done' && entry.status !== 'error') entry.status = 'progress'
  }
  if (patch.status === 'progress') entry.status = 'progress'
  renderDownloadPill()
}

/**
 * 结束一次下载提示（done/error/browser），自动消失。
 * @param {number} id 提示 id
 * @param {'done' | 'error' | 'browser'} [outcome] 结果
 * @returns {void}
 */
export function finishDownloadPill(id, outcome = 'done') {
  const entry = downloadPills.pills.get(id)
  if (entry === undefined) return
  entry.status = outcome === 'error' ? 'error' : outcome === 'browser' ? 'browser' : 'done'
  renderDownloadPill()
  entry.timer = setTimeout(() => {
    downloadPills.pills.delete(id)
    renderDownloadPill()
  }, entry.status === 'error' ? 6000 : 5000)
}

/** @returns {void} 清空全部下载提示（路由切换时调用） */
export function clearDownloadPills() {
  for (const entry of downloadPills.pills.values()) {
    if (entry.timer !== null) clearTimeout(entry.timer)
  }
  downloadPills.pills.clear()
  renderDownloadPill()
}
