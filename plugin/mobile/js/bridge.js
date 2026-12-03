/**
 * Android 原生桥抽象层（契约见 docs/ANDROID-BRIDGE.md）。
 *
 * - window.DshRemote 存在时调用原生方法；
 * - 不存在时按降级表处理：扫码 → 手动配对；上传 → input[type=file] + fetch；
 *   下载 → <a download>；通知监听 → 不提供。
 * - 原生 → JS 事件统一走 window.DshRemoteNative.emit(type, payloadJson)，再转成
 *   window 上的 `dsh-native` CustomEvent，供 app 层消费。
 * @module dsh-remote-mobile/bridge
 */
import { uuid, absoluteUrl } from './util.js'
import { getDeviceId, readToken } from './api.js'

/** @typedef {{ onPhase?: (payload: Record<string, any>) => void }} CallOptions */

/** @returns {Record<string, any> | null} 原生对象 */
function nativeObject() {
  try {
    const candidate = window.DshRemote
    return candidate !== null && typeof candidate === 'object' ? candidate : null
  } catch {
    return null
  }
}

/** @returns {boolean} 是否存在原生桥 */
export function hasNative() {
  return nativeObject() !== null
}

/** @param {string} method 方法名 @returns {boolean} 原生是否实现了该方法 */
export function hasMethod(method) {
  const native = nativeObject()
  return native !== null && typeof native[method] === 'function'
}

/** @type {Map<string, { onPhase?: (payload: Record<string, any>) => void, resolve: (payload: any) => void, reject: (error: any) => void, timer: ReturnType<typeof setTimeout> }>} */
const pendingCalls = new Map()
let requestSeq = 0

/** @typedef {{ onOpenSession?: (payload: Record<string, any>) => void, onNotice?: (payload: Record<string, any>) => void }} NativeHandlers */
/** @type {NativeHandlers} */
const handlers = {}

/**
 * 把原生 payload 里的错误转成 Error。
 * @param {Record<string, any>} payload 负载
 * @returns {Error & { code?: string, payload?: Record<string, any> }} 错误
 */
function payloadError(payload) {
  const error = new Error(payload.message ?? payload.error ?? '原生操作失败')
  error.code = payload.error ?? 'native_error'
  error.payload = payload
  return error
}

/**
 * 处理原生事件。
 * @param {string} type 事件类型（与异步方法同名，或 openSession / notice）
 * @param {Record<string, any>} payload JSON 负载
 * @returns {void}
 */
function handleNativeEvent(type, payload) {
  if (type === 'openSession') {
    handlers.onOpenSession?.(payload)
    return
  }
  if (type === 'notice') {
    handlers.onNotice?.(payload)
    return
  }
  const requestId = payload.requestId
  if (typeof requestId !== 'string') return
  const call = pendingCalls.get(requestId)
  if (call === undefined) return
  const phase = payload.phase
  // pickAndUpload / download / renderPdf 有中间进度事件，结束时才结算。
  const isProgressEvent = type === 'pickAndUpload' || type === 'download' || type === 'renderPdf'
  if (isProgressEvent && payload.ok !== false && phase !== undefined && phase !== 'done' && phase !== 'error') {
    call.onPhase?.(payload)
    return
  }
  pendingCalls.delete(requestId)
  clearTimeout(call.timer)
  if (payload.ok === false) {
    call.reject(payloadError(payload))
    return
  }
  call.resolve(payload)
}

/**
 * 初始化原生事件入口。页面只调一次。
 * @param {NativeHandlers} [nativeHandlers] 深链/通知回调
 * @returns {void}
 */
export function initNativeEvents(nativeHandlers = {}) {
  Object.assign(handlers, nativeHandlers)
  window.addEventListener('dsh-native', (event) => {
    const detail = event.detail
    if (detail === null || typeof detail !== 'object') return
    handleNativeEvent(String(detail.type ?? ''), detail.payload !== null && typeof detail.payload === 'object' ? detail.payload : {})
  })
  try {
    if (window.DshRemoteNative === undefined || window.DshRemoteNative === null) {
      window.DshRemoteNative = {
        /**
         * @param {string} type 事件类型
         * @param {string} payloadJson JSON 负载
         * @returns {void}
         */
        emit(type, payloadJson) {
          let payload = {}
          try {
            payload = JSON.parse(payloadJson || '{}')
          } catch {
            payload = {}
          }
          window.dispatchEvent(new CustomEvent('dsh-native', { detail: { type, payload } }))
        },
      }
    }
  } catch {
    // 某些 WebView 环境可能阻止挂载，忽略即可。
  }
}

/**
 * 调一个带 requestId 的异步原生方法，等待同名事件结算。
 * @param {string} method 方法名
 * @param {CallOptions & { args?: unknown[], timeoutMs?: number }} options 选项
 * @returns {Promise<Record<string, any>>} 完成负载
 */
function asyncCall(method, options = {}) {
  const native = nativeObject()
  if (native === null || typeof native[method] !== 'function') {
    return Promise.reject(Object.assign(new Error(`原生桥不支持 ${method}`), { code: 'unsupported' }))
  }
  const requestId = `r_${Date.now().toString(36)}_${(++requestSeq).toString(36)}_${uuid().slice(0, 4)}`
  return new Promise((resolve, reject) => {
    const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000
    const timer = setTimeout(() => {
      pendingCalls.delete(requestId)
      reject(Object.assign(new Error('原生操作超时'), { code: 'timeout' }))
    }, timeoutMs)
    pendingCalls.set(requestId, { onPhase: options.onPhase, resolve, reject, timer })
    try {
      if (options.args === undefined || options.args.length === 0) native[method](requestId)
      else native[method](requestId, JSON.stringify(options.args[0]))
    } catch (error) {
      pendingCalls.delete(requestId)
      clearTimeout(timer)
      reject(error)
    }
  })
}

/** @returns {Record<string, any>} 浏览器环境的默认环境信息 */
function webEnvironment() {
  /** @type {Record<string, any>} */
  const environment = {
    app: 'web',
    platform: 'web',
    appVersion: 'web',
    sdkInt: 0,
    deviceName: '浏览器',
    deviceId: getDeviceId(),
    baseUrl: location.origin,
    paired: true,
    dark: window.matchMedia?.('(prefers-color-scheme: dark)').matches === true,
    notifications: false,
  }
  return environment
}

/** @returns {Record<string, any>} 环境信息 */
export function getEnvironment() {
  const native = nativeObject()
  if (native !== null && typeof native.getEnvironment === 'function') {
    try {
      const raw = native.getEnvironment()
      if (typeof raw === 'string' && raw !== '') {
        const parsed = JSON.parse(raw)
        if (parsed !== null && typeof parsed === 'object') {
          return { ...webEnvironment(), ...parsed }
        }
      }
    } catch {
      // 原生实现异常时降级。
    }
  }
  return webEnvironment()
}

/**
 * 已保存的配对信息。
 * @returns {{ baseUrl: string, token: string, deviceId: string, deviceName: string } | null} 配对信息
 */
export function getPairing() {
  const native = nativeObject()
  if (native !== null && typeof native.getPairing === 'function') {
    try {
      const raw = native.getPairing()
      if (typeof raw === 'string' && raw !== '') {
        const parsed = JSON.parse(raw)
        if (parsed !== null && typeof parsed === 'object') {
          return {
            baseUrl: String(parsed.baseUrl ?? ''),
            token: String(parsed.token ?? ''),
            deviceId: String(parsed.deviceId ?? getDeviceId()),
            deviceName: String(parsed.deviceName ?? ''),
          }
        }
      }
    } catch {
      // 降级读取浏览器存储。
    }
  }
  const token = readToken()
  return token === '' ? null : { baseUrl: location.origin, token, deviceId: getDeviceId(), deviceName: getEnvironment().deviceName ?? '' }
}

/** @returns {boolean} 通知监听是否在跑 */
export function isNotificationWatchRunning() {
  const native = nativeObject()
  if (native !== null && typeof native.isNotificationWatchRunning === 'function') {
    try {
      return String(native.isNotificationWatchRunning()) === 'true'
    } catch {
      return false
    }
  }
  return false
}

/**
 * 解析配对码文本。
 * @param {string} text 扫码/粘贴得到的文本
 * @returns {{ baseUrl: string, token: string, hostName: string } | null} 配对信息
 */
export function parsePairingUrl(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return null
  // 完整配对链接：dshremote://pair?v=1&u=...&t=...&n=...
  try {
    const match = raw.match(/^dshremote:\/\/pair\?/i)
    if (match !== null) {
      const url = new URL(raw)
      const baseUrl = url.searchParams.get('u') ?? ''
      const token = url.searchParams.get('t') ?? ''
      if (baseUrl === '' || token === '') return null
      return { baseUrl, token, hostName: url.searchParams.get('n') ?? '' }
    }
  } catch {
    return null
  }
  // 直接粘贴 http 地址 + 令牌两行也行。
  const lines = raw.split(/\s+/).filter(Boolean)
  if (lines.length >= 2 && /^https?:\/\//i.test(lines[0])) {
    return { baseUrl: lines[0].replace(/\/+$/, ''), token: lines[1], hostName: '' }
  }
  return null
}

/**
 * 扫码配对（原生）；无桥时抛 unsupported 由调用方转手动配对页。
 * @param {CallOptions} [options] 选项
 * @returns {Promise<Record<string, any>>} 配对结果
 */
export function scanPairing(options = {}) {
  return asyncCall('scanPairing', options)
}

/**
 * 选文件并上传。
 * @param {{ kind?: 'image' | 'file' | 'auto', source?: 'camera' | 'gallery' | 'any', multiple?: boolean, maxCount?: number, accept?: string[], maxBytes?: number }} options 选项
 * @param {CallOptions & { baseUrl?: string, token?: string, upload?: (file: File, kind: 'image' | 'file', onProgress: (percent: number) => void) => Promise<Record<string, any>> }} [callOptions] 选项
 * @returns {Promise<Record<string, any>[]>} 附件数组
 */
export async function pickAndUpload(options = {}, callOptions = {}) {
  const native = nativeObject()
  if (native !== null && typeof native.pickAndUpload === 'function') {
    const payload = await asyncCall('pickAndUpload', {
      onPhase: callOptions.onPhase,
      args: [{
        baseUrl: callOptions.baseUrl ?? location.origin,
        token: callOptions.token ?? readToken(),
        kind: options.kind ?? 'auto',
        source: options.source ?? 'any',
        multiple: options.multiple !== false,
        maxCount: options.maxCount ?? 9,
        accept: options.accept ?? [],
        maxBytes: options.maxBytes ?? 20 * 1024 * 1024,
      }],
    })
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : []
    if (attachments.length === 0) throw Object.assign(new Error('未选择文件'), { code: 'cancelled' })
    return attachments
  }
  // 浏览器降级：input[type=file] 选择后逐个上传。
  if (typeof callOptions.upload !== 'function') {
    throw Object.assign(new Error('当前环境无法上传'), { code: 'unsupported' })
  }
  const files = await pickFilesBrowser(options)
  if (files.length === 0) throw Object.assign(new Error('未选择文件'), { code: 'cancelled' })
  /** @type {Record<string, any>[]} */
  const attachments = []
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    const kind = options.kind === 'file' ? 'file' : (file.type.startsWith('image/') ? 'image' : 'file')
    callOptions.onPhase?.({ phase: 'upload', index, total: files.length, percent: 0 })
    const attachment = await callOptions.upload(file, kind, (percent) => {
      callOptions.onPhase?.({ phase: 'upload', index, total: files.length, percent })
    })
    attachments.push(attachment)
  }
  return attachments
}

/**
 * 浏览器文件选择。
 * @param {{ kind?: string, multiple?: boolean, accept?: string[], source?: string }} options 选项
 * @returns {Promise<File[]>} 文件
 */
function pickFilesBrowser(options) {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = options.multiple !== false
    if (Array.isArray(options.accept) && options.accept.length > 0) {
      input.accept = options.kind === 'image' ? 'image/*' : options.accept.join(',')
    } else if (options.kind === 'image') {
      input.accept = 'image/*'
    }
    if (options.source === 'camera') input.capture = 'environment'
    input.style.position = 'fixed'
    input.style.left = '-9999px'
    input.style.top = '0'
    input.style.opacity = '0'
    document.body.appendChild(input)
    const finish = (/** @type {File[]} */ files) => {
      input.remove()
      resolve(files)
    }
    input.addEventListener('change', () => finish(input.files === null ? [] : [...input.files]), { once: true })
    input.addEventListener('cancel', () => finish([]), { once: true })
    input.click()
  })
}

/**
 * 下载文件到系统下载目录（原生）或浏览器下载。
 * @param {{ url: string, filename?: string, mime?: string }} options 下载选项
 * @param {CallOptions} [callOptions] 选项
 * @returns {Promise<Record<string, any> | null>} 结果（浏览器降级为 null）
 */
export async function download(options, callOptions = {}) {
  const url = absoluteUrl(options.url, readToken())
  const native = nativeObject()
  if (native !== null && typeof native.download === 'function') {
    return asyncCall('download', {
      onPhase: callOptions.onPhase,
      args: [{ url, filename: options.filename ?? '', mime: options.mime ?? '' }],
    })
  }
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = options.filename ?? ''
  anchor.rel = 'noopener noreferrer'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  return null
}

/**
 * 原生是否支持 PDF 页渲染。
 * @returns {boolean} 是否支持
 */
export function hasPdfRenderer() {
  return hasMethod('renderPdf')
}

/**
 * 让原生外壳把 PDF 前 N 页渲染成图片。
 * 返回负载兼容 `{ pages: string[] }`、`{ images: string[] }` 或直接字符串数组。
 * @param {{ url: string, name?: string }} options PDF 选项
 * @param {CallOptions} [callOptions] 选项
 * @returns {Promise<Record<string, any> | string[]>} 原生结果
 */
export function renderPdf(options, callOptions = {}) {
  return asyncCall('renderPdf', {
    args: [{ url: absoluteUrl(options.url, readToken()), name: options.name ?? '' }],
    timeoutMs: 120000,
    onPhase: callOptions.onPhase,
  })
}

/**
 * 原生是否支持调用系统应用打开文件。
 * @returns {boolean} 是否支持
 */
export function hasOpenFile() {
  return hasMethod('openFile')
}

/**
 * 用系统应用打开（预览）一个文件。
 * @param {{ url: string, name?: string, mime?: string }} options 文件选项
 * @returns {Promise<Record<string, any>>} 原生结果
 */
export function openFile(options) {
  return asyncCall('openFile', {
    args: [{
      url: absoluteUrl(options.url, readToken()),
      name: options.name ?? '',
      mime: options.mime ?? '',
    }],
    timeoutMs: 60000,
  })
}

/**
 * 启动原生通知监听。
 * @returns {Promise<Record<string, any>>} 结果
 */
export function startNotificationWatch() {
  return asyncCall('startNotificationWatch', {})
}

/**
 * 停止原生通知监听。
 * @returns {Promise<Record<string, any>>} 结果
 */
export function stopNotificationWatch() {
  return asyncCall('stopNotificationWatch', {})
}

/**
 * 用系统浏览器打开外链。
 * @param {string} url 地址
 * @returns {Promise<void>} 完成
 */
export async function openUrl(url) {  const native = nativeObject()
  if (native !== null && typeof native.openUrl === 'function') {
    try {
      await asyncCall('openUrl', { args: [{ url }], timeoutMs: 30000 })
      return
    } catch {
      // 继续用 window.open 兜底。
    }
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

/**
 * 轻提示（原生 toast 优先）。
 * @param {string} text 文案
 * @param {(text: string) => void} [fallback] 浏览器降级
 * @returns {void}
 */
export function toast(text, fallback) {
  const native = nativeObject()
  if (native !== null && typeof native.toast === 'function') {
    try {
      native.toast(`t_${Date.now()}`, JSON.stringify({ text }))
      return
    } catch {
      // 降级。
    }
  }
  fallback?.(text)
}

/**
 * 回到原生配对页。
 * @returns {Promise<void>} 完成
 */
export async function openPairing() {
  return asyncCall('openPairing', { timeoutMs: 30000 })
}
