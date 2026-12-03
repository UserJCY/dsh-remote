/**
 * IndexedDB 缓存：会话列表快照、服务器信息、每个会话最近 50 条消息。
 * 启动时先渲染缓存，再静默刷新（PROTOCOL §7.6）。
 * @module dsh-remote-mobile/cache
 */

const DB_NAME = 'dsh-remote'
const DB_VERSION = 1
const STORE_KV = 'kv'
const STORE_MESSAGES = 'messages'
const MAX_CACHED_ITEMS = 50

/** @type {Promise<IDBDatabase | null> | undefined} */
let dbPromise

/** @type {Map<string, unknown>} */
const memoryKv = new Map()
/** @type {Map<string, unknown>} */
const memoryMessages = new Map()

/**
 * 打开数据库（失败时降级到内存缓存）。
 * @returns {Promise<IDBDatabase | null>} 数据库
 */
function openDb() {
  if (dbPromise !== undefined) return dbPromise
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null)
        return
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const database = request.result
        if (!database.objectStoreNames.contains(STORE_KV)) database.createObjectStore(STORE_KV)
        if (!database.objectStoreNames.contains(STORE_MESSAGES)) database.createObjectStore(STORE_MESSAGES)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

/**
 * 读取一个键。
 * @param {string} store 仓库
 * @param {string} key 键
 * @param {Map<string, unknown>} fallback 内存降级
 * @returns {Promise<unknown>} 值
 */
function readFrom(store, key, fallback) {
  return new Promise((resolve) => {
    openDb().then((database) => {
      if (database === null) {
        resolve(fallback.get(key) ?? null)
        return
      }
      try {
        const transaction = database.transaction(store, 'readonly')
        const request = transaction.objectStore(store).get(key)
        request.onsuccess = () => resolve(request.result ?? null)
        request.onerror = () => resolve(fallback.get(key) ?? null)
      } catch {
        resolve(fallback.get(key) ?? null)
      }
    })
  })
}

/**
 * 写入一个键。
 * @param {string} store 仓库
 * @param {string} key 键
 * @param {unknown} value 值
 * @param {Map<string, unknown>} fallback 内存降级
 * @returns {Promise<void>} 完成
 */
function writeTo(store, key, value, fallback) {
  fallback.set(key, value)
  return new Promise((resolve) => {
    openDb().then((database) => {
      if (database === null) {
        resolve()
        return
      }
      try {
        const transaction = database.transaction(store, 'readwrite')
        transaction.objectStore(store).put(value, key)
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => resolve()
        transaction.onabort = () => resolve()
      } catch {
        resolve()
      }
    })
  })
}

/** @param {string} store 仓库 @param {string} key 键 @param {Map<string, unknown>} fallback 内存降级 @returns {Promise<void>} 完成 */
function removeKey(store, key, fallback) {
  fallback.delete(key)
  return new Promise((resolve) => {
    openDb().then((database) => {
      if (database === null) {
        resolve()
        return
      }
      try {
        const transaction = database.transaction(store, 'readwrite')
        transaction.objectStore(store).delete(key)
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  })
}

/**
 * 缓存服务器信息。
 * @param {Record<string, any>} server /server 响应
 * @returns {Promise<void>} 完成
 */
export function cacheServer(server) {
  return writeTo(STORE_KV, 'server', { server, savedAt: Date.now() }, memoryKv)
}

/** @returns {Promise<Record<string, any> | null>} 缓存的服务器信息 */
export async function readCachedServer() {
  return /** @type {Record<string, any> | null} */ (await readFrom(STORE_KV, 'server', memoryKv))
}

/**
 * 缓存会话列表。
 * @param {Record<string, any>} snapshot /sessions 响应
 * @returns {Promise<void>} 完成
 */
export function cacheSessions(snapshot) {
  return writeTo(STORE_KV, 'sessions', { snapshot, savedAt: Date.now() }, memoryKv)
}

/** @returns {Promise<{ snapshot?: Record<string, any>, savedAt?: number } | null>} 缓存的会话列表 */
export async function readCachedSessions() {
  return /** @type {any} */ (await readFrom(STORE_KV, 'sessions', memoryKv))
}

/**
 * 缓存一个会话最近的消息（最多 50 条）。
 * @param {string} sessionId 会话 id
 * @param {{ items: any[], revision: number, hasMore: boolean, oldestSeq: number | null }} page 消息页
 * @returns {Promise<void>} 完成
 */
export function cacheMessages(sessionId, page) {
  const items = Array.isArray(page.items) ? page.items.slice(-MAX_CACHED_ITEMS) : []
  return writeTo(STORE_MESSAGES, sessionId, {
    items,
    revision: page.revision,
    hasMore: page.hasMore,
    oldestSeq: page.oldestSeq,
    savedAt: Date.now(),
  }, memoryMessages)
}

/**
 * 读取一个会话的缓存消息。
 * @param {string} sessionId 会话 id
 * @returns {Promise<Record<string, any> | null>} 缓存
 */
export async function readCachedMessages(sessionId) {
  return /** @type {any} */ (await readFrom(STORE_MESSAGES, sessionId, memoryMessages))
}

/** @returns {Promise<{ server: boolean, sessions: boolean, messages: number }>} 缓存统计 */
export async function cacheStats() {
  const server = await readFrom(STORE_KV, 'server', memoryKv)
  const sessions = await readFrom(STORE_KV, 'sessions', memoryKv)
  let messages = 0
  const database = await openDb()
  if (database !== null) {
    messages = await new Promise((resolve) => {
      try {
        const request = database.transaction(STORE_MESSAGES, 'readonly').objectStore(STORE_MESSAGES).count()
        request.onsuccess = () => resolve(request.result ?? 0)
        request.onerror = () => resolve(0)
      } catch {
        resolve(0)
      }
    })
  }
  return { server: server !== null, sessions: sessions !== null, messages }
}

/** @returns {Promise<void>} 清空缓存 */
export async function clearCache() {
  memoryKv.clear()
  memoryMessages.clear()
  const database = await openDb()
  if (database === null) return
  for (const store of [STORE_KV, STORE_MESSAGES]) {
    await new Promise((resolve) => {
      try {
        const transaction = database.transaction(store, 'readwrite')
        transaction.objectStore(store).clear()
        transaction.oncomplete = () => resolve(undefined)
        transaction.onerror = () => resolve(undefined)
      } catch {
        resolve(undefined)
      }
    })
  }
}

/**
 * 离线/已展示记录（未读点）。
 * @returns {Record<string, { at: number, preview: string }>} 已读表
 */
export function readSeenMap() {
  try {
    const raw = localStorage.getItem('dsh.seen')
    const parsed = raw === null ? null : JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/** @param {Record<string, { at: number, preview: string }>} map 已读表 @returns {void} */
export function storeSeenMap(map) {
  try {
    localStorage.setItem('dsh.seen', JSON.stringify(map))
  } catch {
    // 忽略。
  }
}

/**
 * 保存草稿。
 * @param {string} sessionId 会话
 * @param {string} text 草稿
 * @returns {void}
 */
export function storeDraft(sessionId, text) {
  try {
    if (text === '') localStorage.removeItem(`dsh.draft.${sessionId}`)
    else localStorage.setItem(`dsh.draft.${sessionId}`, text)
  } catch {
    // 忽略。
  }
}

/**
 * 读取草稿。
 * @param {string} sessionId 会话
 * @returns {string} 草稿
 */
export function readDraft(sessionId) {
  try {
    return localStorage.getItem(`dsh.draft.${sessionId}`) ?? ''
  } catch {
    return ''
  }
}
