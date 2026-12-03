/**
 * 网关 REST 客户端。所有请求同源，令牌来自 localStorage 或配对流程。
 * @module dsh-remote-mobile/api
 */
import { uuid, absoluteUrl } from './util.js'

const TOKEN_KEY = 'dsh.token'
const DEVICE_ID_KEY = 'dsh.deviceId'
const TOKEN_COOKIE = 'dsh_remote_token'

/** 网关返回的错误。 */
export class ApiError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string} code 稳定错误码
   * @param {string} message 错误消息
   * @param {unknown} [details] 细节
   */
  constructor(status, code, message, details) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/**
 * 从 URL 查询参数里取出配对令牌并保存。
 * @param {string} rawUrl 当前地址
 * @returns {string} 令牌（可能为空）
 */
export function captureTokenFromUrl(rawUrl) {
  try {
    const url = new URL(rawUrl)
    const token = url.searchParams.get('token')
    if (typeof token !== 'string' || token === '') return readToken()
    localStorage.setItem(TOKEN_KEY, token)
    // 令牌不留在地址栏/历史里。
    url.searchParams.delete('token')
    const clean = `${url.pathname}${url.search}${url.hash}`
    history.replaceState(history.state, '', clean === '' ? '/' : clean)
    return token
  } catch {
    return readToken()
  }
}

/** @returns {string} 已保存的令牌 */
export function readToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? ''
  } catch {
    return ''
  }
}

/** @param {string} token 令牌 @returns {void} */
export function storeToken(token) {
  try {
    localStorage.setItem(TOKEN_KEY, token)
  } catch {
    // 隐私模式无法持久化，只影响下次启动。
  }
}

/** @returns {string} 设备 id */
export function getDeviceId() {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY)
    if (typeof existing === 'string' && existing.length >= 8) return existing
    const created = uuid()
    localStorage.setItem(DEVICE_ID_KEY, created)
    return created
  } catch {
    return uuid()
  }
}

/** @param {string} name 设备名 @returns {void} */
export function storeDeviceName(name) {
  try {
    localStorage.setItem('dsh.deviceName', name)
  } catch {
    // 忽略。
  }
}

/** @returns {string} 设备名 */
export function getDeviceName() {
  try {
    return localStorage.getItem('dsh.deviceName') ?? ''
  } catch {
    return ''
  }
}

/** @returns {boolean} 是否最近一次 /m/ 加载带过令牌（用于识别 cookie 流程） */
export function hadTokenInUrl() {
  try {
    return sessionStorage.getItem('dsh.sawToken') === '1'
  } catch {
    return false
  }
}

/** 网关 API 客户端。 */
export class Api {
  constructor() {
    this.token = readToken()
    this.deviceId = getDeviceId()
    this.deviceName = getDeviceName()
    // 浏览器/无头预览不是配对设备：只有真 App（window.DshRemote）才带设备头、才登记。
    this.nativeDevice = false
  }

  /**
   * 是否为原生 App 环境。
   * @param {boolean} enabled 是否原生
   * @returns {void}
   */
  setNativeDevice(enabled) {
    this.nativeDevice = enabled === true
  }

  /**
   * 使用原生配对流程里的设备 id（避免桌面面板出现两条同名设备）。
   * @param {string} id 设备 id
   * @returns {void}
   */
  setDeviceId(id) {
    if (typeof id === 'string' && id !== '') this.deviceId = id
  }

  /** @param {string} name 名称 @returns {void} */
  setDeviceName(name) {
    if (typeof name !== 'string' || name === '') return
    this.deviceName = name
    storeDeviceName(name)
  }

  /** @returns {Record<string, string>} 设备请求头 */
  deviceHeaders() {
    if (this.nativeDevice !== true) return {}
    /** @type {Record<string, string>} */
    const headers = { 'X-Dsh-Device-Id': this.deviceId }
    if (this.deviceName !== '') headers['X-Dsh-Device-Name'] = encodeURIComponent(this.deviceName)
    return headers
  }

  /**
   * 统一请求。
   * @param {string} path 路径（以 / 开头）
   * @param {{ method?: string, body?: unknown, signal?: AbortSignal, accept?: string }} [options] 选项
   * @returns {Promise<any>} JSON
   */
  async request(path, options = {}) {
    const method = options.method ?? 'GET'
    /** @type {Record<string, string>} */
    const headers = { accept: options.accept ?? 'application/json', ...this.deviceHeaders() }
    if (this.token !== '') headers.authorization = `Bearer ${this.token}`
    /** @type {RequestInit} */
    const init = { method, headers, signal: options.signal, credentials: 'same-origin' }
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(options.body)
    }
    let response
    try {
      response = await fetch(path, init)
    } catch (error) {
      if (error?.name === 'AbortError') throw error
      throw new ApiError(0, 'network', '无法连接电脑网关')
    }
    if (response.status === 204) return null
    const text = await response.text()
    let data = null
    if (text !== '') {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }
    if (!response.ok) {
      const envelope = data?.error ?? {}
      throw new ApiError(response.status, envelope.code ?? `http_${response.status}`, envelope.message ?? `请求失败（${response.status}）`, envelope.details)
    }
    return data
  }

  /** @returns {string} SSE 地址（EventSource 无法加请求头，令牌走查询参数） */
  eventsUrl() {
    const params = new URLSearchParams({ archived: '0' })
    if (this.token !== '') params.set('token', this.token)
    return `/api/v1/events?${params.toString()}`
  }

  /**
   * 给图片/下载 URL 补令牌。
   * @param {string} url 服务端 URL
   * @returns {string} 绝对 URL
   */
  fileUrl(url) {
    return absoluteUrl(url, this.token)
  }

  /** @returns {Promise<any>} 服务器信息 */
  server() {
    return this.request('/api/v1/server')
  }

  /** @param {boolean} [includeArchived] 是否包含归档 @returns {Promise<any>} 会话快照 */
  sessions(includeArchived = false) {
    return this.request(`/api/v1/sessions?archived=${includeArchived ? '1' : '0'}`)
  }

  /** @param {string} id 会话 id @returns {Promise<any>} 会话详情 */
  session(id) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}`)
  }

  /**
   * 历史消息。
   * @param {string} id 会话 id
   * @param {{ before?: number | null, limit?: number }} [options] 分页
   * @returns {Promise<any>} 消息页
   */
  messages(id, options = {}) {
    const params = new URLSearchParams({ limit: String(options.limit ?? 30) })
    if (Number.isFinite(options.before)) params.set('before', String(options.before))
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/messages?${params.toString()}`)
  }

  /**
   * 发送消息。
   * @param {string} id 会话 id
   * @param {{ text: string, attachmentIds?: string[], mode?: 'queue' | 'interrupt' }} body 消息
   * @returns {Promise<any>} 结果
   */
  sendMessage(id, body) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/messages`, { method: 'POST', body })
  }

  /** @param {string} id 会话 id @returns {Promise<any>} 结果 */
  cancel(id) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} })
  }

  /** @param {string} id 会话 @param {string} title 标题 @returns {Promise<any>} 结果 */
  rename(id, title) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/title`, { method: 'POST', body: { title } })
  }

  /** @param {string} id 会话 @param {boolean} pinned 置顶 @returns {Promise<any>} 结果 */
  setPinned(id, pinned) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/pinned`, { method: 'POST', body: { pinned } })
  }

  /** @param {string} id 会话 @param {boolean} archived 归档 @returns {Promise<any>} 结果 */
  setArchived(id, archived) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/archived`, { method: 'POST', body: { archived } })
  }

  /**
   * 切换模型。
   * @param {string} id 会话
   * @param {{ provider: string, model: string, reasoningEffort?: string }} model 模型
   * @returns {Promise<any>} 结果
   */
  setModel(id, model) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/model`, { method: 'POST', body: model })
  }

  /**
   * 新建会话。
   * @param {{ workspaceId: string, title?: string | null, provider?: string, model?: string, reasoningEffort?: string }} body 参数
   * @returns {Promise<any>} 新会话
   */
  createSession(body) {
    return this.request('/api/v1/sessions', { method: 'POST', body })
  }

  /** @returns {Promise<any>} 模型目录 */
  models() {
    return this.request('/api/v1/models')
  }

  /** @param {string} id 会话 id @returns {Promise<any>} 上下文用量 */
  context(id) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/context`)
  }

  /** @param {string} id 会话 id @returns {Promise<any>} 指令与技能目录 */
  composerCatalog(id) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/composer`)
  }

  /**
   * 执行一条斜杠指令（PROTOCOL §2.11）。
   * @param {string} id 会话 id
   * @param {string} line 完整命令行（含 /）
   * @returns {Promise<any>} 结果
   */
  runCommand(id, line) {
    return this.request(`/api/v1/sessions/${encodeURIComponent(id)}/commands`, { method: 'POST', body: { line } })
  }

  /** @param {string[]} sessionIds 订阅的会话 @returns {Promise<any>} 结果 */
  watch(sessionIds) {
    return this.request('/api/v1/watch', { method: 'POST', body: { sessionIds } })
  }

  /** @param {string} id 审批 id @param {string} decision 决定 @returns {Promise<any>} 结果 */
  answerApproval(id, decision) {
    return this.request(`/api/v1/approvals/${encodeURIComponent(id)}`, { method: 'POST', body: { decision } })
  }

  /** @param {string} id 问答 id @param {Array<{questionId: string, selected: string[], custom: string}>} answers 回答 @returns {Promise<any>} 结果 */
  answerQuestion(id, answers) {
    return this.request(`/api/v1/questions/${encodeURIComponent(id)}`, { method: 'POST', body: { answers } })
  }

  /** @returns {Promise<any>} 结果 */
  registerDevice() {
    return this.request('/api/v1/devices', {
      method: 'POST',
      body: { name: this.deviceName || navigator.platform || 'web', platform: 'android' },
    })
  }

  /**
   * 上传原始字节（浏览器降级用 XHR 拿进度）。
   * @param {File | Blob} file 文件
   * @param {'image' | 'file'} kind 类型
   * @param {(percent: number) => void} [onProgress] 进度
   * @returns {Promise<any>} AttachmentRef
   */
  uploadFile(file, kind, onProgress) {
    const name = typeof file.name === 'string' && file.name !== ''
      ? file.name
      : `上传_${Date.now()}.${(file.type.split('/')[1] ?? 'bin').replace('jpeg', 'jpg')}`
    const mediaType = file.type || 'application/octet-stream'
    const params = new URLSearchParams({ name, kind, mediaType })
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `/api/v1/uploads?${params.toString()}`)
      xhr.setRequestHeader('content-type', 'application/octet-stream')
      for (const [header, value] of Object.entries(this.deviceHeaders())) xhr.setRequestHeader(header, value)
      if (this.token !== '') xhr.setRequestHeader('authorization', `Bearer ${this.token}`)
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && onProgress) onProgress(Math.round((event.loaded / event.total) * 100))
      }
      xhr.onload = () => {
        let data = null
        try {
          data = JSON.parse(xhr.responseText)
        } catch {
          data = null
        }
        if (xhr.status >= 200 && xhr.status < 300 && data?.attachment) {
          onProgress?.(100)
          resolve(data.attachment)
          return
        }
        const envelope = data?.error ?? {}
        reject(new ApiError(xhr.status, envelope.code ?? 'upload_failed', envelope.message ?? '上传失败'))
      }
      xhr.onerror = () => reject(new ApiError(0, 'network', '上传失败，无法连接电脑'))
      xhr.onabort = () => reject(new ApiError(0, 'aborted', '已取消上传'))
      xhr.send(file)
    })
  }

  /**
   * 上传后把附件登记到本地展示用结构。
   * @param {File} file 文件
   * @param {'image' | 'file'} kind 类型
   * @param {(percent: number) => void} onProgress 进度
   * @returns {Promise<Record<string, any>>} 附件信息
   */
  async upload(file, kind, onProgress) {
    const attachment = await this.uploadFile(file, kind, onProgress)
    return {
      ...attachment,
      localName: file.name,
      previewUrl: kind === 'image' ? URL.createObjectURL(file) : '',
    }
  }
}

/**
 * 常见的图片 mime 判断。
 * @param {string} mime mime
 * @returns {boolean} 是否图片
 */
export function isImageMime(mime) {
  return typeof mime === 'string' && mime.startsWith('image/')
}

/**
 * 直接从浏览器 cookie 流程里是否已有令牌（真实网关 /m/?token= 会种 cookie）。
 * @returns {string} cookie 值（可能为空）
 */
export function readTokenCookie() {
  try {
    for (const part of document.cookie.split(';')) {
      const index = part.indexOf('=')
      if (index < 0) continue
      if (part.slice(0, index).trim() !== TOKEN_COOKIE) continue
      return decodeURIComponent(part.slice(index + 1).trim())
    }
  } catch {
    // 忽略。
  }
  return ''
}
