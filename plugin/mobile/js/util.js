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
