/**
 * DSH 远程 · 移动端单页应用入口。
 *
 * 原生 JS、无构建步骤。负责：路由、REST 数据、SSE 实时流（指数退避重连 + resync）、
 * IndexedDB 缓存、乐观发送、审批/问答卡、附件上传下载、原生桥降级、滚动吸底、深浅色。
 * @module dsh-remote-mobile/app
 */
import {
  Api,
  ApiError,
  captureTokenFromUrl,
  readToken,
  storeToken,
} from './js/api.js'
import * as bridge from './js/bridge.js'
import * as cache from './js/cache.js'
import * as views from './js/views.js'
import { initPreview, openFilePreview, closeFilePreview } from './js/preview.js'
import { esc, debounce, fmtTime, startDownloadPill, updateDownloadPill, finishDownloadPill, clearDownloadPills } from './js/util.js'

const appEl = /** @type {HTMLElement} */ (document.getElementById('app'))
const overlayRoot = /** @type {HTMLElement} */ (document.getElementById('overlay-root'))
const toastRoot = /** @type {HTMLElement} */ (document.getElementById('toast-root'))

const api = new Api()

/** 列表里「子代理」折叠组的展开状态存储键。 */
const SUBAGENT_OPEN_KEY = 'dsh.subagentOpen'

/** @returns {Set<string>} 已展开的子代理分组（工作区 id） */
function readSubagentOpen() {
  try {
    const raw = localStorage.getItem(SUBAGENT_OPEN_KEY)
    const parsed = raw === null ? [] : JSON.parse(raw)
    return new Set(Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string') : [])
  } catch {
    return new Set()
  }
}

/** @returns {void} 持久化子代理折叠组状态 */
function saveSubagentOpen() {
  try {
    localStorage.setItem(SUBAGENT_OPEN_KEY, JSON.stringify([...state.subagentOpen]))
  } catch {
    // 忽略。
  }
}

/** @type {Record<string, any>} */
const state = {
  route: { name: 'list' },
  server: null,
  features: {},
  limits: {},
  defaults: null,
  workspaces: [],
  sessions: [],
  sessionsRev: 0,
  sessionsLoading: true,
  listError: '',
  showArchived: false,
  showBlank: false,
  approvalMode: 'auto',
  unread: new Set(),
  seen: cache.readSeenMap(),
  session: null,
  sessionSummary: null,
  sessionLoading: false,
  items: [],
  itemsRevision: 0,
  itemsHasMore: false,
  itemsOldestSeq: null,
  itemsLoading: false,
  loadingEarlier: false,
  messagesError: '',
  pendingApprovals: [],
  pendingQuestions: [],
  questionSelections: {},
  questionCustoms: {},
  connection: 'connecting',
  restOk: false,
  native: bridge.hasNative(),
  env: null,
  notificationWatchRunning: false,
  models: null,
  modelNames: {},
  toolGroupOpen: new Map(),
  subagentOpen: readSubagentOpen(),
  composerCatalog: new Map(),
  composerCatalogLoading: new Set(),
  composerUnavailable: new Set(),
  composerSheetSessionId: '',
  contextSheetOpen: false,
  attachments: [],
  uploading: [],
  connectError: '',
  pairingAddress: '',
  api,
}

// ---------------------------------------------------------------------------
// 连接状态 / SSE
// ---------------------------------------------------------------------------

/** @type {EventSource | null} */
let stream = null
/** @type {ReturnType<typeof setTimeout> | null} */
let streamRetryTimer = null
/** @type {ReturnType<typeof setTimeout> | null} */
let watchdogTimer = null
const SSE_BACKOFF_INITIAL_MS = 500
const SSE_BACKOFF_MAX_MS = 8000
/**
 * SSE 看门狗：超过该时间没有收到任何事件（含 ping）就主动断开并按退避重连。
 * 真机切网/后台恢复时连接可能是半开的；EventSource 自身没有读超时。
 * 仅测试通过预注入全局 __DSH_TEST_WATCHDOG_MS__ 缩短；生产固定 45s。
 */
const SSE_WATCHDOG_MS = (() => {
  const override = Number(globalThis.__DSH_TEST_WATCHDOG_MS__)
  return Number.isFinite(override) && override >= 200 && override <= 120000 ? Math.round(override) : 45000
})()
let streamBackoff = SSE_BACKOFF_INITIAL_MS
let authExpired = false
let resyncPromise = null
let resyncQueued = false
let pollTimer = null
/** 最近一次收到 SSE 事件（含 hello/sessions/ping…）的时间。 */
let lastEventAt = 0
let streamConnectCount = 0
let streamHelloCount = 0
/** 最近一次重连的触发原因：manual / online / visible / offline / error / watchdog。 */
let lastReconnectReason = ''
/** @type {Map<string, { at: number }>} */
const seenMemory = new Map()

const EVENT_TYPES = [
  'hello', 'sessions', 'session', 'transcript', 'item', 'turn',
  'approval', 'approval.resolved', 'question', 'question.resolved',
  'notice', 'resync', 'ping',
]

/**
 * 建立 SSE 连接。
 * @returns {void}
 */
function connectStream() {
  closeStream()
  if (authExpired === true) return
  setConnection('connecting')
  let source
  try {
    source = new EventSource(api.eventsUrl())
  } catch {
    lastReconnectReason = 'error'
    setConnection('offline')
    scheduleStreamReconnect()
    return
  }
  stream = source
  streamConnectCount += 1
  for (const type of EVENT_TYPES) {
    source.addEventListener(type, (event) => {
      // 旧 EventSource 的迟到事件不能污染新连接的状态/看门狗。
      if (stream !== source) return
      lastEventAt = Date.now()
      resetWatchdog()
      if (type === 'ping') return
      let data = null
      try {
        data = JSON.parse(/** @type {MessageEvent} */ (event).data)
      } catch {
        return
      }
      if (data !== null && typeof data === 'object') handleStreamEvent(type, data)
    })
  }
  source.onerror = () => {
    if (stream !== source) return
    // 只有真正收到 hello（业务事件）才重置退避；仅 TCP onopen 不算成功，避免闪断时高频重连。
    lastReconnectReason = 'error'
    setConnection('offline')
    closeStream()
    scheduleStreamReconnect()
  }
  resetWatchdog()
}

/** @returns {void} */
function closeStream() {
  if (stream !== null) {
    try {
      stream.close()
    } catch {
      // 忽略。
    }
    stream = null
  }
  if (watchdogTimer !== null) {
    clearTimeout(watchdogTimer)
    watchdogTimer = null
  }
}

/** @returns {void} */
function scheduleStreamReconnect() {
  if (authExpired === true || streamRetryTimer !== null) return
  const delay = streamBackoff
  streamBackoff = Math.min(streamBackoff * 2, SSE_BACKOFF_MAX_MS)
  streamRetryTimer = setTimeout(() => {
    streamRetryTimer = null
    connectStream()
  }, delay)
}

/** @returns {void} */
function resetWatchdog() {
  if (watchdogTimer !== null) clearTimeout(watchdogTimer)
  watchdogTimer = setTimeout(() => {
    watchdogTimer = null
    if (authExpired === true || stream === null) return
    // 半开连接（无 ping/事件）或连上后迟迟没有 hello：都主动断开并按退避重连。
    // 不用判断 state.connection === 'connected'，否则 connecting 卡死时永远不会自愈。
    lastReconnectReason = 'watchdog'
    setConnection('offline')
    closeStream()
    scheduleStreamReconnect()
  }, SSE_WATCHDOG_MS)
}

/**
 * 调试/回归：SSE 重连链路状态快照（不包含令牌等敏感信息）。
 * @returns {Record<string, any>} 状态
 */
function reconnectDebugState() {
  return {
    connection: state.connection,
    lastEventAt,
    watchdogMs: SSE_WATCHDOG_MS,
    streamConnects: streamConnectCount,
    hellos: streamHelloCount,
    backoff: streamBackoff,
    retryPending: streamRetryTimer !== null,
    lastReason: lastReconnectReason,
    restOk: state.restOk,
  }
}

/**
 * 设置连接状态并刷新 UI。
 * @param {'connecting' | 'connected' | 'offline'} next 状态
 * @returns {void}
 */
function setConnection(next) {
  if (state.connection === next) return
  state.connection = next
  updateConnectionUI()
  updateComposer()
}

/**
 * 处理一条 SSE 事件。
 * @param {string} type 事件名
 * @param {Record<string, any>} data 负载
 * @returns {void}
 */
function handleStreamEvent(type, data) {
  switch (type) {
    case 'hello': {
      if (typeof data.protocol === 'number' && data.protocol !== 1) {
        showToast('电脑端协议版本不兼容')
      }
      // 服务端可能重启过，版本号从头算，重新接受所有快照。
      state.sessionsRev = 0
      streamHelloCount += 1
      setConnection('connected')
      streamBackoff = SSE_BACKOFF_INITIAL_MS
      if (state.server === null) {
        state.server = {
          name: data.server?.name ?? 'DSH 远程',
          hostName: data.server?.hostName ?? '',
          version: data.server?.version ?? '',
        }
      }
      resync({ reason: 'hello' }).catch(() => {})
      return
    }
    case 'sessions': applySessionsSnapshot(data, { source: 'stream' }); return
    case 'session': {
      const session = data.session
      if (session !== null && typeof session === 'object') {
        updateSessionSummary(session)
        if (isCurrentSession(session.id)) applySessionDetail(session)
        if (state.route.name === 'list') renderListBody()
      }
      return
    }
    case 'transcript': {
      if (!isCurrentSession(data.sessionId)) return
      applyTranscript(data, { scroll: true })
      return
    }
    case 'item': {
      if (!isCurrentSession(data.sessionId)) return
      applyItemEvent(data)
      return
    }
    case 'turn': {
      if (!isCurrentSession(data.sessionId)) return
      if (data.state === 'started') {
        if (state.session !== null) state.session.status = 'running'
        updateSessionHeader()
        updateComposer()
      } else if (data.state === 'ended') {
        if (state.session !== null) state.session.status = 'idle'
        else if (state.sessionSummary !== null) state.sessionSummary.status = 'idle'
        updateSessionHeader()
        updateComposer()
      }
      return
    }
    case 'approval': {
      const approval = data.approval
      if (approval !== null && typeof approval === 'object' && isCurrentSession(approval.sessionId)) {
        state.pendingApprovals = [...state.pendingApprovals.filter((entry) => entry.id !== approval.id), approval]
        renderPending(true)
      }
      return
    }
    case 'approval.resolved': {
      const before = state.pendingApprovals.length
      state.pendingApprovals = state.pendingApprovals.filter((entry) => entry.id !== data.id)
      if (state.pendingApprovals.length !== before) renderPending(false)
      return
    }
    case 'question': {
      const question = data.question
      if (question !== null && typeof question === 'object' && isCurrentSession(question.sessionId)) {
        state.pendingQuestions = [...state.pendingQuestions.filter((entry) => entry.id !== question.id), question]
        renderPending(true)
      }
      return
    }
    case 'question.resolved': {
      const before = state.pendingQuestions.length
      state.pendingQuestions = state.pendingQuestions.filter((entry) => entry.id !== data.id)
      if (state.pendingQuestions.length !== before) {
        cleanupQuestionState(data.id)
        renderPending(false)
      }
      return
    }
    case 'notice': {
      if (typeof data.text === 'string' && data.text !== '') showToast(data.text)
      return
    }
    case 'resync': {
      resync({ reason: data.reason ?? 'server' }).catch(() => {})
      return
    }
    default:
  }
}

/**
 * 重新对账：服务器信息 + 列表 + 当前会话 + watch（PROTOCOL §3.1）。
 * @param {{ reason?: string }} [options] 选项
 * @returns {Promise<void>} 完成
 */
function resync(options = {}) {
  if (resyncPromise !== null) {
    resyncQueued = true
    return resyncPromise
  }
  resyncPromise = (async () => {
    try {
      await refreshServer()
      await Promise.all([refreshSessions({ silent: true }), refreshModels()])
      if (state.route.name === 'session') {
        const id = state.route.id
        await refreshSessionDetail(id)
        await refreshMessages(id, { silent: true })
        await watchCurrent()
      } else {
        await api.watch([]).catch(() => {})
      }
      setConnection('connected')
      resyncQueued = false
    } catch (error) {
      handleApiError(error, { silent: true })
      throw error
    } finally {
      resyncPromise = null
      if (resyncQueued) {
        resyncQueued = false
        resync({ reason: 'queued' }).catch(() => {})
      }
    }
  })()
  void options
  return resyncPromise
}

// ---------------------------------------------------------------------------
// 数据获取
// ---------------------------------------------------------------------------

/** @returns {Promise<void>} 完成 */
async function refreshServer() {
  const server = await api.server()
  state.server = { ...server, baseUrl: location.origin }
  state.features = server.features ?? {}
  state.limits = server.limits ?? {}
  state.defaults = server.defaults ?? null
  state.approvalMode = typeof server.approvalMode === 'string' ? server.approvalMode : 'auto'
  cache.cacheServer(state.server).catch(() => {})
  if (state.route.name === 'session') {
    renderContextMeter()
    updateComposerToolsButton()
    updateContextSheetIfOpen()
  }
  if (state.route.name === 'connect') renderConnectError()
}

/**
 * 拉一次模型目录（用于展示模型名、切换模型）。
 * @returns {Promise<void>} 完成
 */
async function refreshModels() {
  if (state.models !== null) return
  try {
    const catalog = await api.models()
    state.models = catalog
    buildModelNames(catalog)
    updateSessionHeader()
    renderListBodyIfNeeded()
  } catch {
    // 模型目录不可用时用模型 id 兜底展示。
  }
}

/**
 * 拉会话列表。
 * @param {{ silent?: boolean }} [options] 选项
 * @returns {Promise<void>} 完成
 */
async function refreshSessions(options = {}) {
  try {
    const snapshot = await api.sessions(state.showArchived)
    state.restOk = true
    applySessionsSnapshot(snapshot, { source: 'rest' })
    state.sessionsLoading = false
    state.listError = ''
    if (state.route.name === 'list') renderListBody()
    updateConnectionUI()
    cache.cacheSessions(snapshot).catch(() => {})
  } catch (error) {
    state.sessionsLoading = false
    if (error instanceof ApiError && error.status === 401) {
      handleApiError(error)
      return
    }
    if (error instanceof ApiError && error.status === 0) state.restOk = false
    if (options.silent !== true) {
      state.listError = error instanceof Error ? error.message : '加载失败'
      if (state.route.name === 'list') renderListBody()
    }
    if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) setConnection('offline')
  }
}

/**
 * 拉当前会话详情。
 * @param {string} id 会话 id
 * @returns {Promise<void>} 完成
 */
async function refreshSessionDetail(id) {
  const detail = await api.session(id)
  const session = detail?.session
  if (session !== null && typeof session === 'object') {
    updateSessionSummary(session)
    if (isCurrentSession(session.id)) applySessionDetail(session)
  }
}

/**
 * 拉最新一页消息。
 * @param {string} id 会话 id
 * @param {{ silent?: boolean }} [options] 选项
 * @returns {Promise<void>} 完成
 */
async function refreshMessages(id, options = {}) {
  if (!isCurrentSession(id)) return
  try {
    const page = await api.messages(id, { limit: 30 })
    if (!isCurrentSession(id)) return
    applyTranscript({ sessionId: id, ...page }, { scroll: true })
    cache.cacheMessages(id, page).catch(() => {})
  } catch (error) {
    if (id !== state.route.id) return
    state.itemsLoading = false
    if (options.silent !== true) {
      state.messagesError = error instanceof Error ? error.message : '消息加载失败'
      renderMessages()
    }
    handleApiError(error, { silent: true })
  }
}

/** @returns {Promise<void>} 完成 */
async function watchCurrent() {
  if (state.route.name !== 'session') {
    await api.watch([]).catch(() => {})
    return
  }
  await api.watch([state.route.id]).catch(() => {})
}

// ---------------------------------------------------------------------------
// 状态应用
// ---------------------------------------------------------------------------

/**
 * 应用会话列表快照。
 * @param {Record<string, any>} snapshot /sessions 响应
 * @param {{ source?: string }} [options] 选项
 * @returns {void}
 */
function applySessionsSnapshot(snapshot, options = {}) {
  if (!snapshot || !Array.isArray(snapshot.workspaces) || !Array.isArray(snapshot.sessions)) return
  // 只有 SSE 增量快照需要做版本丢弃；重连/重启后服务端 rev 会重新计数，REST 结果一律接受。
  if (options.source === 'stream' && typeof snapshot.rev === 'number' && snapshot.rev < state.sessionsRev) return
  state.sessionsRev = typeof snapshot.rev === 'number' ? snapshot.rev : state.sessionsRev
  state.workspaces = snapshot.workspaces
  state.sessions = snapshot.sessions
  state.sessionsLoading = false
  if (options.source === 'rest') state.listError = ''
  state.sessionSummary = state.sessions.find((session) => session.id === state.route.id) ?? state.sessionSummary
  initSeenIfNeeded()
  refreshUnread()
  if (state.route.name === 'list') renderListBody()
}

/**
 * 更新列表里的一个会话摘要。
 * @param {Record<string, any>} session 会话详情/摘要
 * @returns {void}
 */
function updateSessionSummary(session) {
  if (!session || typeof session.id !== 'string') return
  const index = state.sessions.findIndex((entry) => entry.id === session.id)
  if (index < 0) return
  /** @type {Record<string, any>} */
  const summary = {
    id: session.id,
    title: session.title,
    workspaceId: session.workspaceId,
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    pinned: session.pinned,
    archived: session.archived,
    model: session.model,
    lastPreview: session.lastPreview,
    lastRole: session.lastRole,
    isSubagent: session.isSubagent,
    subagent: session.subagent,
    parentSessionId: session.parentSessionId,
    origin: session.origin,
    readOnly: session.readOnly,
  }
  state.sessions[index] = { ...state.sessions[index], ...summary }
  if (state.route.id === session.id) state.sessionSummary = state.sessions[index]
  refreshUnread()
}

/**
 * 应用会话详情（session 事件 / GET 详情）。
 * @param {Record<string, any>} session 会话
 * @returns {void}
 */
function applySessionDetail(session) {
  const previous = state.session
  state.session = session
  state.sessionSummary = state.sessionSummary ?? session
  const approvals = Array.isArray(session.pending?.approvals) ? session.pending.approvals : []
  const questions = Array.isArray(session.pending?.questions) ? session.pending.questions : []
  const approvalsChanged = !sameIds(state.pendingApprovals, approvals)
  const questionsChanged = !sameIds(state.pendingQuestions, questions)
  if (approvalsChanged) state.pendingApprovals = approvals
  if (questionsChanged) state.pendingQuestions = questions
  state.sessionLoading = false
  updateSessionHeader()
  updateContextSheetIfOpen()
  if (approvalsChanged || questionsChanged) renderPending(false)
  updateComposer()
  // 列表摘要可能还没带 readOnly/subagent（旧网关或深链直接进会话），详情到达后切换只读布局。
  if (views.isReadOnlySession(previous) !== views.isReadOnlySession(session) && state.route.name === 'session') render()
  if (previous === null || previous.title !== session.title) {
    document.title = session.title ? `${session.title} · DSH 远程` : 'DSH 远程'
  }
}

/**
 * 应用历史消息页或 transcript 事件。
 * @param {Record<string, any>} page 消息页
 * @param {{ scroll?: boolean, silent?: boolean }} [options] 选项
 * @returns {void}
 */
function applyTranscript(page, options = {}) {
  const items = Array.isArray(page.items) ? page.items : []
  state.items = items.slice().sort((left, right) => (Number(left.seq) || 0) - (Number(right.seq) || 0))
  state.itemsRevision = typeof page.revision === 'number' ? page.revision : state.itemsRevision
  state.itemsHasMore = page.hasMore === true
  state.itemsOldestSeq = typeof page.oldestSeq === 'number' ? page.oldestSeq : (state.items[0]?.seq ?? null)
  state.itemsLoading = false
  state.messagesError = ''
  const follow = stickToBottom && !userScrolling && options.scroll !== false
  renderMessages()
  if (follow) {
    scrollToBottom()
    settleScrollBottom()
  } else {
    showJumpButton()
  }
}

/**
 * 应用一条消息增量。
 * @param {Record<string, any>} event item 事件
 * @returns {void}
 */
function applyItemEvent(event) {
  const op = event.op
  const revision = typeof event.revision === 'number' ? event.revision : 0
  if (revision > 0 && revision <= state.itemsRevision) return
  if (revision > 0) state.itemsRevision = revision
  // 用户手指在拖动时绝不自动贴底；只有原本就在吸底才跟随新内容。
  const stick = stickToBottom && !userScrolling

  if (op === 'append') {
    const item = event.item
    if (item === null || typeof item !== 'object') return
    // 用服务端消息替换本地乐观消息。
    const locals = state.items.filter((entry) => entry.local === true && localMatchesServer(entry, item))
    for (const local of locals) {
      removeMessageDom(local.id)
      state.items = state.items.filter((entry) => entry.id !== local.id)
    }
    if (state.items.some((entry) => entry.id === item.id)) {
      updateItemInPlace(item)
    } else {
      const last = state.items[state.items.length - 1]
      const sorted = state.items.length > 0 && (Number(last?.seq) || 0) > (Number(item.seq) || 0)
      state.items.push(item)
      if (sorted) {
        state.items.sort((left, right) => (Number(left.seq) || 0) - (Number(right.seq) || 0))
        renderMessages()
        if (stick) {
          scrollToBottom()
          settleScrollBottom()
        }
      } else {
        appendMessageDom(item, last)
        if (stick) {
          scrollToBottom()
          settleScrollBottom()
        } else {
          showJumpButton()
        }
      }
    }
    scheduleCacheSave()
    updateComposer()
    return
  }
  if (op === 'update') {
    const index = state.items.findIndex((entry) => entry.id === event.id)
    if (index < 0) {
      // 丢了 append，整页重拉一次。
      if (state.route.name === 'session') refreshMessages(state.route.id, { silent: true }).catch(() => {})
      return
    }
    /** @type {Record<string, any>} */
    const item = { ...state.items[index] }
    if (event.patch !== null && typeof event.patch === 'object') Object.assign(item, event.patch)
    if (Array.isArray(event.patch?.blocks)) item.blocks = event.patch.blocks
    state.items[index] = item
    updateItemInPlace(item)
    if (stick) {
      scrollToBottom()
      settleScrollBottom()
    } else if (item.status === 'streaming') {
      showJumpButton()
    }
    scheduleCacheSave()
    if (item.status !== undefined) {
      if (state.session !== null && item.status === 'complete') {
        state.session.status = 'running'
      }
      updateComposer()
    }
    return
  }
  if (op === 'remove') {
    state.items = state.items.filter((entry) => entry.id !== event.id)
    removeMessageDom(event.id)
    scheduleCacheSave()
  }
}

/**
 * 更新会话里的某个消息（替换 DOM 内容）。
 * @param {Record<string, any>} item 消息
 * @returns {void}
 */
function updateItemInPlace(item) {
  const index = state.items.findIndex((entry) => entry.id === item.id)
  if (index >= 0) state.items[index] = item
  updateMessageDom(item)
}

/** 判断本地乐观消息是否对应服务端消息。@param {Record<string, any>} local 本地 @param {Record<string, any>} server 服务端 @returns {boolean} 是否对应 */
function localMatchesServer(local, server) {
  if (local.role !== server.role) return false
  if (typeof local._text === 'string' && local._text !== '') {
    return server.blocks?.some((block) => block.type === 'text' && typeof block.text === 'string' && block.text.trim() === local._text.trim()) === true
  }
  return server.status !== 'streaming'
}

/** @param {Array<{ id: string }>} left 列表 @param {Array<{ id: string }>} right 列表 @returns {boolean} id 集合是否相同 */
function sameIds(left, right) {
  if (left.length !== right.length) return false
  const ids = new Set(left.map((entry) => entry.id))
  return right.every((entry) => ids.has(entry.id))
}

// ---------------------------------------------------------------------------
// 未读
// ---------------------------------------------------------------------------

/** @param {string} sessionId 会话 id @returns {void} */
function markSeen(sessionId) {
  if (sessionId === '') return
  const session = state.sessions.find((entry) => entry.id === sessionId)
  if (session === undefined) return
  state.seen[sessionId] = { at: session.updatedAt ?? Date.now(), preview: session.lastPreview ?? '' }
  cache.storeSeenMap(state.seen)
  state.unread.delete(sessionId)
}

/** @returns {void} 重算未读点 */
function refreshUnread() {
  const unread = new Set()
  for (const session of state.sessions) {
    if (session.id === state.route.id) continue
    if (session.archived === true) continue
    const seen = state.seen[session.id]
    if (seen === undefined) {
      unread.add(session.id)
      continue
    }
    const previewChanged = (seen.preview ?? '') !== (session.lastPreview ?? '')
    const newer = (session.updatedAt ?? 0) > (seen.at ?? 0) + 1000
    if ((newer || previewChanged) && session.lastRole === 'assistant') unread.add(session.id)
  }
  state.unread = unread
}

/** @returns {void} 初次启动时把已有会话标成已读，避免满屏未读点 */
function initSeenIfNeeded() {
  try {
    if (localStorage.getItem('dsh.seen.initialized') === '1') return
    if (state.sessions.length === 0) return
    for (const session of state.sessions) {
      state.seen[session.id] = { at: session.updatedAt ?? Date.now(), preview: session.lastPreview ?? '' }
    }
    cache.storeSeenMap(state.seen)
    localStorage.setItem('dsh.seen.initialized', '1')
  } catch {
    // 忽略。
  }
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

/** @returns {HTMLElement | null} 文档滚动容器 */
function documentScroll() {
  return document.getElementById('doc-scroll')
}

/** 用户当前是否跟随底部（默认吸底，上翻后不再强制）。 */
let stickToBottom = true
/** 手指正在拖动文档区时，暂停一切自动吸底（否则流式输出期间会把用户拽回底部）。 */
let userScrolling = false
/** 程序性滚动保护窗口结束时间（performance.now），避免自动贴底触发的 scroll 事件被误判。 */
let programmaticScrollUntil = 0
/** 吸底判定阈值：离底部超过这个距离就认为用户主动上翻，停止强制吸底。 */
const STICK_THRESHOLD = 48
/** @type {ResizeObserver | null} */
let docResizeObserver = null

/** @returns {number} 当前离底部还有多少像素 */
function documentScrollDistance() {
  const scroll = documentScroll()
  if (scroll === null) return 0
  return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight
}

/** @returns {boolean} 是否接近底部 */
function isNearBottom() {
  return documentScrollDistance() <= STICK_THRESHOLD
}

/**
 * 滚到底部并保持吸底。
 * @param {string} [behavior] 滚动行为
 * @param {boolean} [force] 用户主动点「回到底部」时强制（触摸中也要生效）
 * @returns {void}
 */
function scrollToBottom(behavior = 'auto', force = false) {
  if (userScrolling && force !== true) return
  stickToBottom = true
  programmaticScrollUntil = performance.now() + 160
  const scroll = documentScroll()
  if (scroll === null) return
  if (behavior === 'smooth') scroll.scrollTo({ top: scroll.scrollHeight, behavior: 'smooth' })
  else scroll.scrollTop = scroll.scrollHeight
  hideJumpButton()
}

/**
 * 布局变化后（图片加载、字体、公式渲染、工具卡聚合）再贴一次底，避免停在半路。
 * @returns {void}
 */
function settleScrollBottom() {
  if (!stickToBottom || userScrolling) return
  const scroll = documentScroll()
  if (scroll === null) return
  programmaticScrollUntil = performance.now() + 160
  scroll.scrollTop = scroll.scrollHeight
  requestAnimationFrame(() => {
    if (!stickToBottom || userScrolling) return
    const next = documentScroll()
    if (next !== null) {
      programmaticScrollUntil = performance.now() + 160
      next.scrollTop = next.scrollHeight
    }
  })
  setTimeout(() => {
    if (!stickToBottom || userScrolling) return
    const next = documentScroll()
    if (next !== null) {
      programmaticScrollUntil = performance.now() + 160
      next.scrollTop = next.scrollHeight
    }
  }, 180)
}

/** @returns {void} 显示回到底部按钮 */
function showJumpButton() {
  const button = document.getElementById('jump-bottom')
  if (button !== null) button.hidden = false
}

/** @returns {void} 隐藏回到底部按钮 */
function hideJumpButton() {
  const button = document.getElementById('jump-bottom')
  if (button !== null) button.hidden = true
}

/** @returns {void} 全量渲染当前路由 */
function render() {
  if (state.route.name === 'session') renderSessionPage()
  else if (state.route.name === 'connect') renderConnectPage()
  else renderListPage()
}

/** @returns {void} 渲染列表整页 */
function renderListPage() {
  const scrollTop = document.getElementById('list-scroll')?.scrollTop ?? 0
  appEl.innerHTML = views.listPage(state)
  const scroll = document.getElementById('list-scroll')
  if (scroll !== null) scroll.scrollTop = scrollTop
  bindListScroll()
}

/** @returns {void} 只更新列表主体 */
function renderListBody() {
  const scroll = document.getElementById('list-scroll')
  const top = scroll?.scrollTop ?? 0
  const body = document.getElementById('list-inner')
  if (body === null) {
    renderListPage()
    return
  }
  body.outerHTML = views.listBodyHtml(state)
  if (scroll !== null) scroll.scrollTop = top
}

/** @returns {void} 渲染会话整页 */
function renderSessionPage() {
  appEl.innerHTML = views.sessionPage(state)
  bindComposer()
  bindDocScroll()
  renderLoadEarlier()
  observeDocResize()
  renderContextMeter()
  updateComposerToolsButton()
  if (state.items.length > 0) {
    stickToBottom = true
    scrollToBottom()
    settleScrollBottom()
  }
}

/** @returns {void} 监听文档高度变化，吸底时自动贴底 */
function observeDocResize() {
  if (docResizeObserver !== null) {
    docResizeObserver.disconnect()
    docResizeObserver = null
  }
  const inner = document.getElementById('doc-inner')
  if (inner === null || typeof ResizeObserver !== 'function') return
  docResizeObserver = new ResizeObserver(() => {
    if (stickToBottom && !userScrolling) scrollToBottom()
  })
  docResizeObserver.observe(inner)
}

/** @returns {void} 渲染连接页 */
function renderConnectPage() {
  appEl.innerHTML = views.connectPage(state)
  renderConnectError()
  const link = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('pairing-link'))
  if (link !== null) link.placeholder = '粘贴 dshremote://pair?... 配对链接'
}

/** @returns {void} 渲染消息容器 */
function renderMessages() {
  const container = document.getElementById('messages')
  if (container === null) return
  container.innerHTML = views.messagesHtml(state)
  renderLoadEarlier()
}

/**
 * 追加一条消息到 DOM（工具活动消息会并入当前的工具活动组）。
 * @param {Record<string, any>} item 消息
 * @param {Record<string, any> | undefined} previous 前一条消息
 * @returns {void}
 */
function appendMessageDom(item, previous) {
  const container = document.getElementById('messages')
  if (container === null) return
  if (container.querySelector('.doc-loading, .doc-empty, .doc-error') !== null) container.innerHTML = ''
  const activity = views.isToolActivityItem(item)
  if (activity) {
    const lastRun = container.lastElementChild !== null && container.lastElementChild.classList.contains('tool-run')
      ? container.lastElementChild
      : null
    if (lastRun !== null && lastRun.getAttribute('data-run-last') === String(previous?.id ?? '')) {
      // 同一条工具活动组继续追加一段（相邻 assistant 活动消息合并成一行）。
      const body = lastRun.querySelector('[data-run-body]')
      if (body !== null) body.insertAdjacentHTML('beforeend', views.toolRunSegmentHtml(item, state))
      updateToolRunHeader(lastRun)
      return
    }
    if (previous === undefined || Number(item.at) - Number(previous.at) > 10 * 60 * 1000) {
      container.insertAdjacentHTML('beforeend', `<div class="time-sep"><span>${esc(fmtTime(item.at))}</span></div>`)
    }
    container.insertAdjacentHTML('beforeend', views.toolRunArticleHtml([item], state))
    return
  }
  if (previous === undefined || Number(item.at) - Number(previous.at) > 10 * 60 * 1000) {
    container.insertAdjacentHTML('beforeend', `<div class="time-sep"><span>${esc(fmtTime(item.at))}</span></div>`)
  }
  container.insertAdjacentHTML('beforeend', views.messageHtml(item, state))
}

/**
 * 在消息列表里找到某个活动消息的片段元素。
 * @param {string} id 消息 id
 * @returns {HTMLElement | null} 片段元素
 */
function findRunSegment(id) {
  const container = document.getElementById('messages')
  if (container === null) return null
  for (const node of container.querySelectorAll('[data-run-item]')) {
    if (node instanceof HTMLElement && node.getAttribute('data-run-item') === id) return node
  }
  return null
}

/**
 * 重算工具活动组的标题（工具数量 / 中文摘要 / 是否进行中）。
 * @param {Element} runEl 活动组文章节点
 * @returns {void}
 */
function updateToolRunHeader(runEl) {
  if (!(runEl instanceof HTMLElement)) return
  const title = runEl.querySelector('[data-run-title]')
  if (title === null) return
  /** @type {string[]} */
  const ids = []
  for (const segment of runEl.querySelectorAll('[data-run-item]')) {
    const id = segment.getAttribute('data-run-item')
    if (id !== null && id !== '') ids.push(id)
  }
  const runItems = ids.map((id) => state.items.find((entry) => entry.id === id)).filter((entry) => entry !== undefined)
  const tools = views.collectTools(runItems)
  const streaming = runItems.some((entry) => entry.status === 'streaming')
  title.textContent = `${views.toolGroupTitleText(tools)}${streaming ? ' · 进行中' : ''}`
  if (runItems.length > 0) runEl.setAttribute('data-run-last', runItems[runItems.length - 1].id)
}

/** @param {string} id 消息 id @returns {void} 更新 DOM */
function updateMessageDom(item) {
  const segment = findRunSegment(item.id)
  const activity = views.isToolActivityItem(item)
  if (segment !== null) {
    const runEl = segment.closest('.tool-run')
    if (activity) {
      // 工具活动消息：只替换它自己那一段，组的展开状态与滚动位置都不动。
      segment.outerHTML = views.toolRunSegmentHtml(item, state)
      if (runEl !== null) updateToolRunHeader(runEl)
      return
    }
    // 活动消息长出正文（流式进入 text 阶段）：整段重渲染最稳（通常发生在列表末尾）。
    renderMessages()
    return
  }
  const element = document.getElementById(`msg-${item.id}`)
  if (element !== null) {
    if (activity) {
      renderMessages()
      return
    }
    element.className = views.messageClass(item)
    element.innerHTML = views.messageInnerHtml(item, state)
    return
  }
  renderMessages()
}

/** @param {string} id 消息 id @returns {void} 移除 DOM */
function removeMessageDom(id) {
  const segment = findRunSegment(id)
  if (segment !== null) {
    const runEl = segment.closest('.tool-run')
    segment.remove()
    if (runEl !== null) {
      if (runEl.querySelectorAll('[data-run-item]').length === 0) runEl.remove()
      else updateToolRunHeader(runEl)
    }
    return
  }
  const element = document.getElementById(`msg-${id}`)
  if (element === null) return
  const previous = element.previousElementSibling
  element.remove()
  if (previous !== null && previous.classList.contains('time-sep')) {
    // 删除消息后把多余的时间分隔一起收掉（只在没有相邻消息时）。
    const next = previous.nextElementSibling
    if (next === null || next.classList.contains('time-sep') || next.classList.contains('doc-end')) previous.remove()
  }
}

/** @returns {void} 渲染待处理卡片 */
function renderPending(autoScroll = false) {
  const slot = document.getElementById('pending-slot')
  if (slot === null) return
  const stick = autoScroll && stickToBottom && !userScrolling
  slot.innerHTML = views.pendingHtml(state)
  if (stick) {
    scrollToBottom()
    settleScrollBottom()
  }
}

/** @returns {void} 渲染加载更早消息的按钮 */
function renderLoadEarlier() {
  const slot = document.getElementById('load-earlier-slot')
  if (slot === null) return
  slot.innerHTML = views.loadEarlierHtml(state)
}

/** @returns {void} 更新会话头部 */
function updateSessionHeader() {
  const titleEl = document.getElementById('session-title')
  if (titleEl === null) return
  const session = state.session
  const title = session?.title ?? state.sessionSummary?.title ?? '会话'
  titleEl.textContent = title
  const subEl = document.getElementById('session-sub')
  if (subEl !== null) {
    const status = session?.status ?? state.sessionSummary?.status ?? 'idle'
    const statusLabel = { running: '运行中', waiting_approval: '等待审批', waiting_question: '等待回答', error: '出错', idle: '空闲' }[status] ?? '空闲'
    const subagent = views.isSubagentSession(session ?? state.sessionSummary)
    subEl.textContent = [
      subagent ? '子代理' : '',
      views.workspaceTitle(state, session?.workspaceId ?? state.sessionSummary?.workspaceId ?? null),
      views.modelLabel(session?.model ?? state.sessionSummary?.model, state),
      statusLabel,
    ].filter((part) => typeof part === 'string' && part !== '').join(' · ')
  }
  document.title = session?.title ? `${session.title} · DSH 远程` : 'DSH 远程'
  renderContextMeter()
  updateComposerToolsButton()
  updateRunningIndicator()
}

/** @returns {void} 更新连接状态相关的 DOM */
function updateConnectionUI() {
  const offlineBar = document.getElementById('offline-bar')
  if (offlineBar !== null) {
    const replacement = document.createElement('div')
    replacement.innerHTML = views.offlineBarHtml(state)
    const next = replacement.firstElementChild
    if (next !== null) offlineBar.replaceWith(next)
  }
  const listSub = document.querySelector('.page-list .topbar-sub')
  if (listSub !== null) listSub.innerHTML = views.connectionIndicatorHtml(state)
}

/** @returns {void} 更新文档流末尾的运行状态指示 */
function updateRunningIndicator() {
  const slot = document.getElementById('running-indicator-slot')
  if (slot === null) return
  const html = views.runningIndicatorHtml(state)
  if (slot.innerHTML !== html) slot.innerHTML = html
}

/**
 * 更新顶栏上下文小圆环。
 * @returns {void}
 */
function renderContextMeter() {  const slot = document.getElementById('context-meter-slot')
  if (slot === null) return
  const html = views.contextMeterHtml(state)
  if (slot.innerHTML !== html) slot.innerHTML = html
}

/** @returns {void} 打开上下文用量弹层 */
function openContextSheet() {
  if (views.sessionContext(state) === null) return
  state.contextSheetOpen = true
  overlayRoot.innerHTML = [
    '<div class="sheet-backdrop" data-action="sheet-close"></div>',
    '<div class="sheet ctx-sheet" role="dialog" aria-label="上下文用量">',
    '<div class="sheet-handle"></div>',
    '<div class="sheet-title">上下文用量</div>',
    `<div class="sheet-body">${views.contextSheetHtml(state)}</div>`,
    '<button type="button" class="sheet-cancel" data-action="sheet-close">关闭</button>',
    '</div>',
  ].join('')
}

/** @returns {void} 会话帧到达时刷新已打开的上下文面板 */
function updateContextSheetIfOpen() {
  if (state.contextSheetOpen !== true) return
  const body = overlayRoot.querySelector('.ctx-sheet .sheet-body')
  if (body !== null) body.innerHTML = views.contextSheetHtml(state)
}

/** @returns {void} 按 features/只读/不可用状态显示或隐藏输入区入口 */
function updateComposerToolsButton() {
  const button = document.querySelector('.composer-tools-btn')
  if (!(button instanceof HTMLElement)) return
  const sessionId = state.route.name === 'session' ? state.route.id : ''
  const hidden = state.features?.composer === false
    || views.isReadOnlySession(state.session ?? state.sessionSummary)
    || (sessionId !== '' && state.composerUnavailable.has(sessionId))
  button.hidden = hidden
}

/**
 * 规范化指令/技能目录。
 * @param {any} payload GET /composer 响应
 * @returns {{ commands: Array<Record<string, any>>, skills: Array<Record<string, any>> }} 目录
 */
function normalizeComposerCatalog(payload) {
  /** @type {Array<Record<string, any>>} */
  const commands = []
  for (const entry of Array.isArray(payload?.commands) ? payload.commands : []) {
    if (entry === null || typeof entry !== 'object') continue
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (name === '') continue
    commands.push({
      name,
      title: typeof entry.title === 'string' && entry.title !== '' ? entry.title : name,
      description: typeof entry.description === 'string' ? entry.description : '',
      hint: typeof entry.hint === 'string' && entry.hint !== '' ? entry.hint : null,
      needsInput: entry.needsInput === true,
      group: entry.group === 'plugin' ? 'plugin' : 'command',
      plugin: typeof entry.plugin === 'string' && entry.plugin !== '' ? entry.plugin : null,
    })
  }
  /** @type {Array<Record<string, any>>} */
  const skills = []
  for (const entry of Array.isArray(payload?.skills) ? payload.skills : []) {
    if (entry === null || typeof entry !== 'object') continue
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (name === '') continue
    skills.push({
      name,
      title: typeof entry.title === 'string' && entry.title !== '' ? entry.title : name,
      description: typeof entry.description === 'string' ? entry.description : '',
    })
  }
  return { commands, skills }
}

/**
 * 指令/技能入口的弹层框架。
 * @returns {void}
 */
function renderComposerSheet() {
  const sessionId = state.composerSheetSessionId
  if (sessionId === '' || state.route.name !== 'session') return
  state.contextSheetOpen = false
  overlayRoot.innerHTML = [
    '<div class="sheet-backdrop" data-action="sheet-close"></div>',
    '<div class="sheet tools-sheet-panel" role="dialog" aria-label="指令与技能">',
    '<div class="sheet-handle"></div>',
    '<div class="sheet-title">指令与技能</div>',
    `<div class="sheet-body" id="composer-sheet-body">${composerSheetHtml(sessionId)}</div>`,
    '<button type="button" class="sheet-cancel" data-action="sheet-close">关闭</button>',
    '</div>',
  ].join('')
}

/** @returns {void} 只刷新弹层主体（列表加载完成时用） */
function updateComposerSheetBodyIfOpen() {
  const body = document.getElementById('composer-sheet-body')
  if (body === null || state.composerSheetSessionId === '') return
  body.innerHTML = composerSheetHtml(state.composerSheetSessionId)
}

/**
 * 弹层主体 HTML（列表 / 加载骨架）。
 * @param {string} sessionId 会话 id
 * @returns {string} HTML
 */
function composerSheetHtml(sessionId) {
  const catalog = state.composerCatalog.get(sessionId)
  if (catalog !== undefined) return composerCatalogHtml(catalog)
  return [
    '<div class="tools-skeleton">',
    '<div class="skeleton-row"><span class="skeleton-dot"></span><span class="skeleton-lines"><i></i><i></i></span></div>'.repeat(4),
    '</div>',
  ].join('')
}

/**
 * 指令/技能列表。
 * @param {{ commands: Array<Record<string, any>>, skills: Array<Record<string, any>> }} catalog 目录
 * @returns {string} HTML
 */
function composerCatalogHtml(catalog) {
  const commands = Array.isArray(catalog.commands) ? catalog.commands : []
  const skills = Array.isArray(catalog.skills) ? catalog.skills : []
  const builtin = commands.filter((command) => command.group !== 'plugin')
  const pluginCommands = commands.filter((command) => command.group === 'plugin')
  /** @type {Map<string, Array<Record<string, any>>>} */
  const pluginGroups = new Map()
  for (const command of pluginCommands) {
    const key = typeof command.plugin === 'string' && command.plugin !== '' ? command.plugin : '插件'
    const list = pluginGroups.get(key) ?? []
    list.push(command)
    pluginGroups.set(key, list)
  }
  /** @type {string[]} */
  const parts = []
  if (builtin.length > 0) parts.push(toolsSectionHtml('指令', builtin.map(composerCommandRowHtml).join('')))
  if (pluginGroups.size > 0) {
    const groups = [...pluginGroups.entries()]
      .map(([name, list]) => `<div class="tools-subtitle">${esc(name)}</div>${list.map(composerCommandRowHtml).join('')}`)
      .join('')
    parts.push(toolsSectionHtml('插件', groups))
  }
  if (skills.length > 0) parts.push(toolsSectionHtml('技能', skills.map(composerSkillRowHtml).join('')))
  if (parts.length === 0) return '<div class="tools-empty">暂无可用指令</div>'
  return `<div class="tools-sheet" data-composer-catalog="1">${parts.join('')}</div>`
}

/**
 * @param {string} title 分组标题
 * @param {string} inner 内容
 * @returns {string} HTML
 */
function toolsSectionHtml(title, inner) {
  return `<section class="tools-section"><div class="tools-section-title">${esc(title)}</div>${inner}</section>`
}

/**
 * @param {Record<string, any>} command 指令
 * @returns {string} HTML
 */
function composerCommandRowHtml(command) {
  const needsInput = command.needsInput === true || (typeof command.hint === 'string' && command.hint.trim() !== '')
  const hint = typeof command.hint === 'string' && command.hint !== '' ? `<span class="tool-row-hint">${esc(command.hint)}</span>` : ''
  const description = typeof command.description === 'string' && command.description !== '' ? `<span class="tool-row-desc">${esc(command.description)}</span>` : ''
  return [
    `<button type="button" class="tool-row" data-action="composer-command" data-name="${esc(command.name)}" data-title="${esc(command.title)}" data-needs-input="${needsInput ? '1' : '0'}">`,
    '<span class="tool-row-main">',
    `<span class="tool-row-title">${esc(command.title)}<span class="tool-row-name">/${esc(command.name)}</span></span>`,
    description,
    hint,
    '</span>',
    needsInput
      ? '<span class="tool-row-plus" aria-hidden="true">＋</span>'
      : '<span class="tool-row-plus is-run" aria-label="执行" title="执行">▶</span>',
    '</button>',
  ].join('')
}

/**
 * @param {Record<string, any>} skill 技能
 * @returns {string} HTML
 */
function composerSkillRowHtml(skill) {
  const description = typeof skill.description === 'string' && skill.description !== '' ? `<span class="tool-row-desc">${esc(skill.description)}</span>` : ''
  return [
    `<button type="button" class="tool-row" data-action="composer-skill" data-name="${esc(skill.name)}" data-title="${esc(skill.title)}">`,
    '<span class="tool-row-main">',
    `<span class="tool-row-title">${esc(skill.title)}<span class="tool-row-name">/${esc(skill.name)}</span></span>`,
    description,
    '</span>',
    '<span class="tool-row-plus" aria-hidden="true">＋</span>',
    '</button>',
  ].join('')
}

/**
 * 拉取指令/技能目录（每个会话缓存；失败时静默隐藏入口，不打扰用户）。
 * @param {string} sessionId 会话 id
 * @returns {Promise<void>} 完成
 */
async function loadComposerCatalog(sessionId) {
  if (state.composerCatalogLoading.has(sessionId)) return
  state.composerCatalogLoading.add(sessionId)
  try {
    const payload = await api.composerCatalog(sessionId)
    state.composerCatalog.set(sessionId, normalizeComposerCatalog(payload))
    updateComposerSheetBodyIfOpen()
  } catch {
    state.composerUnavailable.add(sessionId)
    updateComposerToolsButton()
    if (state.composerSheetSessionId === sessionId) closeSheet()
  } finally {
    state.composerCatalogLoading.delete(sessionId)
  }
}

/** @returns {void} 打开指令/技能弹层 */
function openComposerToolsSheet() {
  if (state.route.name !== 'session') return
  if (state.features?.composer === false) return
  if (views.isReadOnlySession(state.session ?? state.sessionSummary)) return
  const sessionId = state.route.id
  if (state.composerUnavailable.has(sessionId)) return
  state.composerSheetSessionId = sessionId
  renderComposerSheet()
  // 有缓存先展示、随后后台刷新；无缓存显示骨架并拉取（失败时弹层内可重试）。
  void loadComposerCatalog(sessionId)
}

/**
 * 点一条指令：需要参数则插入输入框；否则直接 POST /commands。
 * @param {HTMLElement} element 行
 * @returns {Promise<void>} 完成
 */
async function handleComposerCommand(element) {
  const name = element.getAttribute('data-name') ?? ''
  const title = element.getAttribute('data-title') ?? name
  const needsInput = element.getAttribute('data-needs-input') === '1'
  if (name === '' || state.route.name !== 'session') return
  closeSheet()
  if (needsInput) {
    insertComposerText(`/${name} `)
    return
  }
  const sessionId = state.route.id
  showToast(`正在${title}…`)
  try {
    const result = await api.runCommand(sessionId, `/${name}`)
    if (result?.accepted === true) showToast('已提交')
    else if (result?.code === 'unknown_command') showToast('没有这个指令')
    else showToast('指令未执行')
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) showToast('子代理会话只能查看')
    else if (error instanceof Error && error.message !== '') showToast(error.message)
    else showToast('指令执行失败')
  }
}

/**
 * 点一个技能：把 `/name ` 插入输入框。
 * @param {HTMLElement} element 行
 * @returns {void}
 */
function handleComposerSkill(element) {
  const name = element.getAttribute('data-name') ?? ''
  if (name === '') return
  closeSheet()
  insertComposerText(`/${name} `)
}

/**
 * 把文字追加到输入框末尾（保留现有草稿），光标置尾并聚焦。
 * @param {string} text 要插入的文字
 * @returns {void}
 */
function insertComposerText(text) {
  const input = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('composer-input'))
  if (input === null) return
  const draft = input.value
  const separator = draft !== '' && /\s$/.test(draft) === false ? ' ' : ''
  input.value = `${draft}${separator}${text}`
  input.focus()
  try {
    input.setSelectionRange(input.value.length, input.value.length)
  } catch {
    // 忽略。
  }
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

/** @returns {void} 更新输入区状态 */
function updateComposer() {
  // 只读会话没有 composer，直接跳过。
  if (views.isReadOnlySession(state.session ?? state.sessionSummary)) return
  const button = document.getElementById('send-btn')
  const stopButton = document.getElementById('stop-btn')
  const meta = document.getElementById('composer-meta')
  const session = state.session
  const running = session !== null && session !== undefined && session.status !== 'idle'
  if (stopButton !== null) stopButton.hidden = !running
  if (button !== null) {
    button.disabled = state.connection === 'offline' && state.restOk !== true
  }
  if (meta !== null) meta.textContent = views.composerMetaText(state)
  const input = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('composer-input'))
  if (input !== null) input.placeholder = running ? '发消息 · 可排队或打断' : '发消息'
  renderAttachments()
}

/**
 * 只读会话拦截写操作。
 * @returns {boolean} 是否允许写
 */
function ensureWritable() {
  if (views.isReadOnlySession(state.session ?? state.sessionSummary)) {
    showToast('子代理会话只能查看')
    return false
  }
  return true
}

/** @returns {void} 渲染附件条 */
function renderAttachments() {
  const strip = document.getElementById('attach-strip')
  if (strip === null) return
  const html = views.attachStripHtmlContent(state)
  if (html === strip.innerHTML) return
  strip.innerHTML = html
}

/** @returns {void} 绑定列表下拉刷新 */
function bindListScroll() {
  const scroll = document.getElementById('list-scroll')
  if (scroll === null) return
  const inner = () => document.getElementById('list-inner')
  const indicator = () => document.getElementById('pull-indicator')
  let startY = 0
  let pulling = false
  let distance = 0
  scroll.addEventListener('touchstart', (event) => {
    if (scroll.scrollTop > 0 || event.touches.length !== 1) return
    startY = event.touches[0].clientY
    pulling = true
    distance = 0
    const hint = indicator()
    if (hint !== null) {
      hint.style.opacity = '1'
      hint.style.transform = 'translateY(0)'
    }
  }, { passive: true })
  scroll.addEventListener('touchmove', (event) => {
    if (!pulling) return
    // 手势过程中列表已经被滚动（或用户改成向上滑）时，立刻放弃下拉刷新状态。
    if (scroll.scrollTop > 0) {
      pulling = false
      resetPull()
      return
    }
    const dy = event.touches[0].clientY - startY
    if (dy <= 0) {
      pulling = false
      resetPull()
      return
    }
    distance = Math.min(dy * 0.45, 72)
    const body = inner()
    if (body !== null) body.style.transform = `translateY(${distance}px)`
    const hint = indicator()
    const ready = distance > 46
    if (hint !== null) {
      hint.classList.toggle('is-ready', ready)
      hint.style.opacity = '1'
      hint.style.transform = `translateY(${Math.min(distance, 46)}px)`
      const span = hint.querySelector('span')
      if (span !== null) span.textContent = ready ? '松开刷新' : '下拉刷新'
    }
    if (dy > 8 && event.cancelable) event.preventDefault()
  }, { passive: false })
  scroll.addEventListener('touchend', () => {
    if (!pulling) return
    pulling = false
    const shouldRefresh = distance > 46
    resetPull()
    if (shouldRefresh) refreshAll()
  }, { passive: true })
  scroll.addEventListener('touchcancel', () => {
    pulling = false
    resetPull()
  }, { passive: true })
  /** @returns {void} */
  function resetPull() {
    const body = inner()
    if (body !== null) body.style.transform = ''
    const hint = indicator()
    if (hint !== null) {
      hint.classList.remove('is-ready')
      hint.style.opacity = ''
      hint.style.transform = ''
      const span = hint.querySelector('span')
      if (span !== null) span.textContent = '下拉刷新'
    }
  }
}

/** @returns {void} 绑定对话页滚动（吸底 / 用户手势 / 回到底部） */
function bindDocScroll() {
  const scroll = documentScroll()
  if (scroll === null) return
  // 用户手指拖动时立即关闭吸底：流式输出期间每次 delta 到达都不会再把页面拽回底部。
  scroll.addEventListener('touchstart', () => {
    userScrolling = true
  }, { passive: true })
  scroll.addEventListener('touchmove', () => {
    if (documentScrollDistance() > STICK_THRESHOLD) {
      stickToBottom = false
      showJumpButton()
    }
  }, { passive: true })
  const finishGesture = () => {
    userScrolling = false
    const near = isNearBottom()
    stickToBottom = near
    if (near) hideJumpButton()
    else showJumpButton()
  }
  scroll.addEventListener('touchend', finishGesture, { passive: true })
  scroll.addEventListener('touchcancel', finishGesture, { passive: true })
  // 滚轮向上：立刻取消吸底。
  scroll.addEventListener('wheel', (event) => {
    if (event.deltaY < 0) {
      stickToBottom = false
      showJumpButton()
    }
  }, { passive: true })
  scroll.addEventListener('scroll', () => {
    const distance = documentScrollDistance()
    if (distance > STICK_THRESHOLD) {
      // 我们自己的自动贴底 always 落在 0 附近；离开底部超过阈值只可能是用户在滚。
      stickToBottom = false
      showJumpButton()
      return
    }
    if (performance.now() < programmaticScrollUntil) return
    stickToBottom = true
    hideJumpButton()
  }, { passive: true })
  // 调试/回归用：CDP probe 可直接读这个状态断言吸底与手势。
  try {
    window.__dshUiState = () => {
      const node = documentScroll()
      return {
        route: state.route.name,
        stickToBottom,
        userScrolling,
        distance: documentScrollDistance(),
        scrollTop: node === null ? null : node.scrollTop,
        scrollHeight: node === null ? null : node.scrollHeight,
        clientHeight: node === null ? null : node.clientHeight,
      }
    }
  } catch {
    // 忽略。
  }
}

/** @returns {void} 绑定输入区 */
function bindComposer() {
  const input = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('composer-input'))
  if (input === null) return
  const sessionId = state.route.id
  input.value = cache.readDraft(sessionId)
  autoGrow(input)
  input.addEventListener('input', () => {
    autoGrow(input)
    saveDraftSoon(sessionId, input.value)
  })
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.shiftKey === false && event.isComposing !== true) {
      event.preventDefault()
      void onSend()
    }
  })
}

/**
 * textarea 自增高。
 * @param {HTMLTextAreaElement} input 输入框
 * @returns {void}
 */
function autoGrow(input) {
  input.style.height = 'auto'
  input.style.height = `${Math.min(input.scrollHeight, 132)}px`
}

const saveDraftSoon = debounce((sessionId, text) => {
  cache.storeDraft(sessionId, text)
}, 400)

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

/** @typedef {{ name: 'list' } | { name: 'session', id: string } | { name: 'connect' }} Route */

/** @returns {Route} 从 hash 解析路由 */
function parseHash() {
  const raw = location.hash.replace(/^#/, '')
  const sessionMatch = /^\/(?:session|s)\/([^/?#]+)/.exec(raw)
  if (sessionMatch !== null) return { name: 'session', id: decodeURIComponent(sessionMatch[1]) }
  if (raw === '/connect') return { name: 'connect' }
  return { name: 'list' }
}

/**
 * 跳转。
 * @param {string} path 路径，如 /session/s_1
 * @returns {void}
 */
function setRoute(path) {
  const target = `#${path}`
  if (location.hash === target) {
    enterRoute()
    return
  }
  location.hash = target
}

let routeEpoch = 0

/** @returns {void} 进入当前 hash 对应的路由 */
function enterRoute() {
  closeFilePreview()
  clearDownloadPills()
  routeEpoch += 1
  const epoch = routeEpoch
  const next = parseHash()
  const previous = state.route
  state.route = next
  if (previous.name === 'session' && (next.name !== 'session' || next.id !== previous.id)) {
    void api.watch([]).catch(() => {})
    if (previous.id !== undefined) markSeen(previous.id)
  }
  state.session = null
  state.sessionSummary = next.name === 'session' ? state.sessions.find((session) => session.id === next.id) ?? null : null
  state.items = []
  state.itemsRevision = 0
  state.itemsHasMore = false
  state.itemsOldestSeq = null
  state.itemsLoading = next.name === 'session'
  state.sessionLoading = next.name === 'session'
  state.loadingEarlier = false
  state.messagesError = ''
  state.pendingApprovals = []
  state.pendingQuestions = []
  state.questionSelections = {}
  state.questionCustoms = {}
  state.attachments = []
  state.uploading = []
  userScrolling = false
  stickToBottom = true
  closeSheet()
  render()

  if (next.name === 'session') {
    document.title = state.sessionSummary?.title ? `${state.sessionSummary.title} · DSH 远程` : 'DSH 远程'
    markSeen(next.id)
    cache.readCachedMessages(next.id).then((cached) => {
      if (epoch !== routeEpoch || state.route.name !== 'session') return
      if (cached !== null && state.items.length === 0) {
        applyTranscript({ sessionId: next.id, ...cached }, { silent: true, scroll: true })
      }
    }).catch(() => {})
    loadSessionNetwork(next.id, epoch)
  } else if (next.name === 'list') {
    document.title = 'DSH 远程'
    refreshSessions({ silent: true }).catch(() => {})
  } else {
    document.title = '连接电脑 · DSH 远程'
    refreshServer().catch(() => {})
  }
}

/**
 * 拉取会话详情与消息。
 * @param {string} id 会话 id
 * @param {number} epoch 路由版本
 * @returns {void}
 */
function loadSessionNetwork(id, epoch) {
  Promise.allSettled([
    api.session(id),
    api.messages(id, { limit: 30 }),
  ]).then((results) => {
    if (epoch !== routeEpoch || state.route.name !== 'session' || state.route.id !== id) return
    const [detailResult, messagesResult] = results
    if (detailResult.status === 'fulfilled') {
      const session = detailResult.value?.session
      if (session !== null && typeof session === 'object') {
        updateSessionSummary(session)
        applySessionDetail(session)
      }
    } else if (detailResult.reason instanceof ApiError && detailResult.reason.status === 401) {
      handleApiError(detailResult.reason)
    } else {
      state.messagesError = detailResult.reason instanceof Error ? detailResult.reason.message : '会话加载失败'
    }
    if (messagesResult.status === 'fulfilled') {
      const page = messagesResult.value
      applyTranscript({ sessionId: id, ...page }, { scroll: true })
      cache.cacheMessages(id, page).catch(() => {})
    } else if (messagesResult.reason instanceof ApiError && messagesResult.reason.status === 401) {
      handleApiError(messagesResult.reason)
    } else {
      state.messagesError = messagesResult.reason instanceof Error ? messagesResult.reason.message : '消息加载失败'
      state.itemsLoading = false
      renderMessages()
    }
    void watchCurrent()
  }).catch(() => {})
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

/** @returns {Promise<void>} 完成 */
async function boot() {
  // 原生外壳的页面看门狗与现场诊断会读这几个字段：启动阶段 + 是否已渲染。
  window.__dshRemoteReady = false
  window.__dshRemoteBoot = { startedAt: Date.now(), phase: 'starting' }
  const bootPhase = (phase) => {
    if (window.__dshRemoteBoot && typeof window.__dshRemoteBoot === 'object') {
      window.__dshRemoteBoot.phase = phase
    }
  }
  captureTokenFromUrl(location.href)
  api.token = readToken()
  initPreview({ api, showToast })
  try {
    // 调试/回归入口：cdp probe 可直接打开预览（不必构造真实文件链接）。
    window.__dshPreview = { open: openFilePreview, close: closeFilePreview }
  } catch {
    // 忽略。
  }
  bridge.initNativeEvents({
    /** @param {Record<string, any>} payload 负载 */
    onOpenSession(payload) {
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
      if (sessionId !== '') setRoute(`/session/${encodeURIComponent(sessionId)}`)
    },
    /** @param {Record<string, any>} payload 负载 */
    onNotice(payload) {
      const text = payload.message ?? payload.text
      if (typeof text === 'string' && text !== '') showToast(text)
    },
  })
  state.env = bridge.getEnvironment()
  state.native = bridge.hasNative()
  api.setNativeDevice(state.native)
  api.setDeviceName(state.env?.deviceName ?? '')
  if (state.native === true) {
    // 与原生配对流程共用 deviceId，桌面面板只出现一条设备记录。
    const pairing = bridge.getPairing()
    const nativeDeviceId = typeof pairing?.deviceId === 'string' && pairing.deviceId !== ''
      ? pairing.deviceId
      : (typeof state.env?.deviceId === 'string' ? state.env.deviceId : '')
    if (nativeDeviceId !== '') api.setDeviceId(nativeDeviceId)
  }
  state.notificationWatchRunning = bridge.isNotificationWatchRunning()

  try {
    bootPhase('cache')
    const [cachedServer, cachedSessions] = await Promise.all([
      cache.readCachedServer(),
      cache.readCachedSessions(),
    ])
    if (cachedServer?.server && typeof cachedServer.server === 'object') {
      state.server = cachedServer.server
      state.features = cachedServer.server.features ?? {}
      state.limits = cachedServer.server.limits ?? {}
      state.defaults = cachedServer.server.defaults ?? null
      state.approvalMode = typeof cachedServer.server.approvalMode === 'string' ? cachedServer.server.approvalMode : 'auto'
    }
    if (cachedSessions?.snapshot) applySessionsSnapshot(cachedSessions.snapshot, { source: 'cache' })
  } catch {
    // 缓存失败不阻塞启动。
  }

  state.route = parseHash()
  if (state.route.name === 'session') {
    state.sessionSummary = state.sessions.find((session) => session.id === state.route.id) ?? null
    state.sessionLoading = true
    state.itemsLoading = true
    try {
      const cached = await cache.readCachedMessages(state.route.id)
      if (cached !== null) applyTranscript({ sessionId: state.route.id, ...cached }, { silent: true })
    } catch {
      // 忽略。
    }
  } else if (state.route.name === 'connect') {
    state.pairingAddress = location.origin
  }

  applyAppHeight()
  bootPhase('render')
  render()
  bindGlobalEvents()
  startNetwork()
  // SSE 之外的兜底：即使实时流不可用，也先把列表和详情拉出来。
  refreshServer().catch(() => {})
  refreshModels().catch(() => {})
  refreshSessions({ silent: true }).catch(() => {})
  if (state.route.name === 'session') {
    routeEpoch += 1
    const epoch = routeEpoch
    markSeen(state.route.id)
    loadSessionNetwork(state.route.id, epoch)
  }
  startNotificationWatch()
  // 只有真 App（原生桥）才登记配对设备，浏览器预览不污染桌面面板设备列表。
  if (state.native === true) api.registerDevice().catch(() => {})
  // 首屏已经画出来：原生外壳的页面看门狗据此确认加载完成。
  try {
    window.__dshReconnectState = reconnectDebugState
  } catch {
    // 忽略。
  }
  window.__dshRemoteReady = true
  bootPhase('ready')
}

/** @returns {void} 启动网络（SSE + 兜底轮询） */
function startNetwork() {
  connectStream()
  if (pollTimer !== null) clearInterval(pollTimer)
  pollTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return
    if (authExpired === true) return
    // SSE 不可用时仍然尝试 HTTP，至少能把列表刷新出来。
    refreshSessions({ silent: true }).catch(() => {})
  }, 15000)
}

/** @returns {void} 尝试启动原生通知监听 */
function startNotificationWatch() {
  if (state.native !== true) return
  if (state.env?.notifications === false) return
  bridge.startNotificationWatch().then(() => {
    state.notificationWatchRunning = true
  }).catch(() => {
    state.notificationWatchRunning = false
  })
}

// ---------------------------------------------------------------------------
// 全局事件
// ---------------------------------------------------------------------------

/** @returns {void} 绑定全局事件与委托 */
function bindGlobalEvents() {
  window.addEventListener('hashchange', () => enterRoute())
  window.addEventListener('online', () => {
    // 配对失效（401）后不要因为网络恢复自动重连 SSE 反复撞 401；等待用户重新配对。
    if (authExpired !== true) manualReconnect('online')
  })
  window.addEventListener('offline', () => {
    if (authExpired === true) return
    // 明确断开：不保留半开连接，立刻显示已断开；稍后按退避重试，online 时立即重置重连。
    lastReconnectReason = 'offline'
    setConnection('offline')
    closeStream()
    if (streamRetryTimer !== null) {
      clearTimeout(streamRetryTimer)
      streamRetryTimer = null
    }
    streamBackoff = SSE_BACKOFF_INITIAL_MS
    scheduleStreamReconnect()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    if (authExpired === true) return
    // 后台期间可能被挂起/切网：回到前台时连接不是 connected，或已超过看门狗时间没收到
    // 任何事件（含 ping），都立即重建 SSE 并重新对账。
    const stale = lastEventAt === 0 || Date.now() - lastEventAt > SSE_WATCHDOG_MS
    if (state.connection !== 'connected' || stale) manualReconnect('visible')
    else refreshSessions({ silent: true }).catch(() => {})
  })
  document.addEventListener('click', onClick)
  document.addEventListener('input', onInput)
  // 记住工具折叠组的展开状态（流式重渲染时不被重置）。
  document.addEventListener('toggle', (event) => {
    const target = event.target
    if (!(target instanceof HTMLDetailsElement)) return
    // 列表重渲染会移除旧 details，其排队中的 toggle 事件不能反过来改新状态。
    if (target.isConnected === false) return
    if (target.classList.contains('sub-group')) {
      const workspaceId = target.getAttribute('data-sub-workspace') ?? ''
      if (workspaceId === '') return
      if (target.open) state.subagentOpen.add(workspaceId)
      else state.subagentOpen.delete(workspaceId)
      saveSubagentOpen()
      // 直接插入/移除子代理行，避免整页重绘导致 toggle 事件风暴与展开状态互相覆盖。
      const existing = target.querySelector('ul.session-list')
      if (target.open) {
        if (existing === null) {
          const list = document.createElement('ul')
          list.className = 'session-list'
          list.innerHTML = subagentSessionsFor(workspaceId).map((session) => views.sessionRowHtml(session, state)).join('')
          target.appendChild(list)
        }
      } else if (existing !== null) {
        existing.remove()
      }
      return
    }
    const key = target.getAttribute('data-group-key')
    if (key === null || key === '') return
    if (target.open) state.toolGroupOpen.set(key, true)
    else state.toolGroupOpen.delete(key)
  }, true)
  // 图片解码完成后高度会变，吸底时补一次贴底。
  document.addEventListener('load', (event) => {
    const target = event.target
    if (target instanceof HTMLImageElement && stickToBottom && !userScrolling && state.route.name === 'session') scrollToBottom()
  }, true)
  overlayRoot.addEventListener('click', onLightboxClick)
  window.addEventListener('resize', applyAppHeight)
  window.addEventListener('pageshow', applyAppHeight)
  window.addEventListener('orientationchange', applyAppHeight)
  window.visualViewport?.addEventListener('resize', () => {
    applyAppHeight()
    if (stickToBottom && !userScrolling) scrollToBottom()
  })
}

/** @returns {void} 修正移动端动态视口高度 */
function applyAppHeight() {
  // 注意：真机 WebView(Chrome 155) 的 100vh/100dvh/100% 都会解析成 0，但 innerHeight 正确，
  // 所以这里必须写 px，且 html/body 都显式写内联高度，避免百分比高度链塌掉。
  const raw = (window.visualViewport?.height) || window.innerHeight || document.documentElement.clientHeight || 0
  const height = Math.max(1, Math.round(raw))
  const px = `${height}px`
  document.documentElement.style.setProperty('--app-height', px)
  document.documentElement.style.height = px
  if (document.body !== null) document.body.style.height = px
}

/**
 * 手动/事件触发重连：清掉待执行的重试定时器，关闭旧连接，重建 SSE 并立即对账。
 * @param {string} [reason] 触发原因
 * @returns {void}
 */
function manualReconnect(reason = 'manual') {
  authExpired = false
  lastReconnectReason = reason
  streamBackoff = SSE_BACKOFF_INITIAL_MS
  closeStream()
  if (streamRetryTimer !== null) {
    clearTimeout(streamRetryTimer)
    streamRetryTimer = null
  }
  connectStream()
  refreshSessions({ silent: true }).catch(() => {})
  if (state.route.name === 'session') {
    refreshSessionDetail(state.route.id).catch(() => {})
    refreshMessages(state.route.id, { silent: true }).catch(() => {})
    void watchCurrent()
  }
}

/**
 * 处理 API 错误。
 * @param {unknown} error 错误
 * @param {{ silent?: boolean }} [options] 选项
 * @returns {void}
 */
function handleApiError(error, options = {}) {
  if (error instanceof ApiError && error.status === 401) {
    authExpired = true
    closeStream()
    if (streamRetryTimer !== null) {
      clearTimeout(streamRetryTimer)
      streamRetryTimer = null
    }
    state.connectError = '配对失效，请重新扫码或输入新的令牌。'
    setConnection('offline')
    setRoute('/connect')
    showToast('配对失效，请重新连接')
    return
  }
  if (error instanceof ApiError && (error.status === 0 || error.status >= 500)) setConnection('offline')
  if (options.silent !== true && error instanceof Error && error.message !== '') showToast(error.message)
}

/** 应用壳路径（这些路径允许默认 hash 导航）。 */
const APP_SHELL_PATHS = new Set(['/m', '/m/', '/m/index.html'])

/**
 * 取路径最后一段作为文件名。
 * @param {string} value 路径
 * @returns {string} 文件名
 */
function basenameOf(value) {
  const parts = String(value).split(/[\\/]/)
  return parts[parts.length - 1] || '文件'
}

/**
 * 把链接归一化成工作区相对路径或 Windows 绝对路径。
 * @param {URL} url 解析后的 URL
 * @param {string} rawHref 原始 href
 * @returns {string} 归一化路径
 */
function normalizeWorkspacePath(url, rawHref) {
  let value = ''
  if (/^[a-zA-Z]:[\\/]/.test(rawHref)) {
    value = rawHref
  } else if (url.protocol === 'file:') {
    value = decodeURIComponent(url.pathname).replace(/^\/([a-zA-Z]:)/, '$1')
  } else {
    value = decodeURIComponent(url.pathname)
    if (value.startsWith('/m/')) value = value.slice(3)
    else if (value === '/m') value = ''
    else if (value.startsWith('/')) value = value.slice(1)
  }
  return value.split('#')[0].split('?')[0].replace(/\//g, '\\')
}

/**
 * 用网关 files/resolve 解析工作区文件，然后在应用内预览（不自动下载）。
 * @param {string} workspacePath 工作区路径
 * @returns {Promise<void>} 完成
 */
async function openWorkspaceFile(workspacePath) {
  if (state.route.name !== 'session') {
    showToast('打开会话后再点文件')
    return
  }
  if (workspacePath === '') {
    showToast('无法打开该文件')
    return
  }
  try {
    const result = await api.request('/api/v1/files/resolve', {
      method: 'POST',
      body: { sessionId: state.route.id, path: workspacePath },
    })
    const file = result?.file
    if (file === null || typeof file !== 'object' || typeof file.downloadUrl !== 'string' || file.downloadUrl === '') throw new Error('resolve failed')
    openFilePreview({
      sessionId: state.route.id,
      url: api.fileUrl(file.downloadUrl),
      name: String(file.name ?? basenameOf(workspacePath)),
      mime: String(file.mime ?? ''),
      size: typeof file.size === 'number' ? file.size : undefined,
      path: typeof file.path === 'string' ? file.path : workspacePath,
    })
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 403)) showToast('无法打开该文件：不在当前会话工作区内')
    else showToast('无法打开该文件')
  }
}

/**
 * 接管锚点点击：避免 WebView 把同源文件链接导航成 SPA fallback（表现为「跳回主界面」）。
 * @param {MouseEvent} event 点击事件
 * @param {HTMLAnchorElement} anchor 锚点
 * @returns {boolean} 是否已接管（调用方直接 return）
 */
function handleAnchorClick(event, anchor) {
  const href = anchor.getAttribute('href') ?? ''
  if (href === '') return false
  // bridge.download() 自己生成的下载锚点（带 download 属性）必须放行默认行为，否则会递归触发下载。
  if (anchor.hasAttribute('download')) return false
  // 应用内 hash 路由放行。
  if (href.startsWith('#')) return false
  let url
  try {
    url = new URL(href, location.href)
  } catch {
    event.preventDefault()
    return true
  }
  if (url.protocol === 'mailto:' || url.protocol === 'tel:') {
    event.preventDefault()
    void bridge.openUrl(url.href)
    return true
  }
  const rawWinPath = /^[a-zA-Z]:[\\/]/.test(href)
  const rawHasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    event.preventDefault()
    if (url.protocol === 'file:' || rawWinPath || rawHasScheme === false) void openWorkspaceFile(normalizeWorkspacePath(url, href))
    else showToast('无法打开这个链接')
    return true
  }
  if (url.origin !== location.origin) {
    // 跨域外链交给系统浏览器。
    event.preventDefault()
    void bridge.openUrl(url.href)
    return true
  }
  // 同源：应用壳路径放行（普通 hash 导航），其余一律拦截。
  if (APP_SHELL_PATHS.has(url.pathname)) return false
  event.preventDefault()
  // 网关直链（附件/工作区下载）：交给应用内预览，不直接下载。
  if (url.pathname === '/api/v1/files' || url.pathname.startsWith('/api/v1/attachments/')) {
    const pathParam = url.searchParams.get('path')
    const downloadName = anchor.getAttribute('download') ?? basenameOf(decodeURIComponent(pathParam !== null && pathParam !== '' ? pathParam : url.pathname))
    openFilePreview({ url: url.href, name: downloadName, path: decodeURIComponent(pathParam ?? '') || undefined })
    return true
  }
  void openWorkspaceFile(normalizeWorkspacePath(url, href))
  return true
}

/**
 * 全局点击委托。
 * @param {MouseEvent} event 事件
 * @returns {void}
 */
function onClick(event) {
  const target = /** @type {HTMLElement} */ (event.target)
  // 所有链接点击统一接管：应用壳 hash 导航放行，文件链接走 files/resolve，外链交给系统浏览器。
  const anchor = target.closest('a[href]')
  if (anchor !== null && handleAnchorClick(event, anchor)) return
  // 底部弹层条目。
  const sheetItem = target.closest('[data-sheet-item]')
  if (sheetItem !== null) {
    const index = Number(sheetItem.getAttribute('data-sheet-item'))
    const action = sheetActions[index]
    closeSheet()
    action?.onSelect?.()
    return
  }
  const actionEl = target.closest('[data-action]')
  if (actionEl === null) return
  const action = actionEl.getAttribute('data-action') ?? ''
  switch (action) {
    case 'open-session': {
      const id = actionEl.getAttribute('data-id') ?? ''
      if (id !== '') setRoute(`/session/${encodeURIComponent(id)}`)
      return
    }
    case 'back': {
      // 应用内返回：对话页/连接页回到列表；列表页交给浏览器/外壳历史。
      if (state.route.name === 'session' || state.route.name === 'connect') {
        setRoute('/')
        return
      }
      if (history.length > 1) history.back()
      return
    }
    case 'list-menu': openListMenu(); return
    case 'session-menu': openSessionMenu(); return
    case 'new-session': void openNewSession(); return
    case 'refresh': void refreshAll(); return
    case 'show-blank': { state.showBlank = true; renderListBody(); return }
    case 'reconnect': manualReconnect(); return
    case 'send': void onSend(); return
    case 'stop': void onStop(); return
    case 'attach': openAttachSheet(); return
    case 'composer-tools': openComposerToolsSheet(); return
    case 'composer-command': void handleComposerCommand(actionEl); return
    case 'composer-skill': handleComposerSkill(actionEl); return
    case 'context-meter': openContextSheet(); return
    case 'jump-bottom': scrollToBottom('smooth', true); return
    case 'load-earlier': void loadEarlier(); return
    case 'retry-messages': void refreshMessages(state.route.id); return
    case 'retry-send': void retrySend(actionEl.getAttribute('data-id') ?? ''); return
    case 'approval-decision': void onApprovalDecision(actionEl); return
    case 'question-option': onQuestionOption(actionEl); return
    case 'question-submit': void onQuestionSubmit(actionEl); return
    case 'download': void onDownload(actionEl.getAttribute('data-url') ?? '', actionEl.getAttribute('data-name') ?? '', actionEl.getAttribute('data-mime') ?? ''); return
    case 'preview-file': {
      const rawSize = Number(actionEl.getAttribute('data-size') ?? '')
      openFilePreview({
        url: actionEl.getAttribute('data-url') ?? '',
        name: actionEl.getAttribute('data-name') ?? '文件',
        mime: actionEl.getAttribute('data-mime') ?? '',
        size: Number.isFinite(rawSize) && rawSize > 0 ? rawSize : undefined,
      })
      return
    }
    case 'open-image': openLightbox(actionEl.getAttribute('data-url') ?? '', actionEl.getAttribute('data-name') ?? ''); return
    case 'copy-code': void copyCode(actionEl); return
    case 'remove-attachment': {
      const index = Number(actionEl.getAttribute('data-index'))
      state.attachments.splice(index, 1)
      updateComposer()
      return
    }
    case 'sheet-close': closeSheet(); return
    case 'connect-submit': void submitConnect(); return
    case 'connect-scan': void scanPairing(); return
    case 'pairing-link-apply': applyPairingLink(); return
    case 'settings-action': void onSettingsAction(actionEl); return
    default:
  }
}

/**
 * 输入事件委托（问答自定义答案等）。
 * @param {Event} event 事件
 * @returns {void}
 */
function onInput(event) {
  const target = /** @type {HTMLElement} */ (event.target)
  if (target.matches('[data-action="question-custom"]')) {
    const input = /** @type {HTMLInputElement} */ (target)
    const answerId = input.getAttribute('data-answer-id') ?? ''
    const questionId = input.getAttribute('data-question-id') ?? ''
    state.questionCustoms[`${answerId}:${questionId}`] = input.value
  }
}

// ---------------------------------------------------------------------------
// 列表页操作
// ---------------------------------------------------------------------------

/** @returns {Promise<void>} 完成 */
async function refreshAll() {
  try {
    await Promise.all([
      refreshServer(),
      refreshSessions({ silent: true }),
      state.route.name === 'session' ? refreshMessages(state.route.id, { silent: true }) : Promise.resolve(),
    ])
    showToast('已刷新')
  } catch (error) {
    handleApiError(error)
  }
}

/** @returns {void} 列表菜单 */
function openListMenu() {
  openActionSheet('菜单', [
    { label: '刷新', onSelect: () => { void refreshAll() } },
    { label: state.showArchived ? '隐藏已归档' : '显示已归档', onSelect: () => { state.showArchived = !state.showArchived; refreshSessions({ silent: true }).catch(() => {}) } },
    { label: state.showBlank ? '隐藏空白会话' : '显示空白会话', onSelect: () => { state.showBlank = !state.showBlank; renderListBody() } },
    { label: '新建会话', onSelect: () => { void openNewSession() } },
    { label: '通知提醒', description: state.native ? (state.notificationWatchRunning ? '已开启' : '已关闭') : '仅 Android App 支持', onSelect: () => { void toggleNotificationWatch() } },
    { label: '设置', onSelect: () => openSettings() },
    { label: '重新配对', onSelect: () => { void repartner() } },
  ])
}

/** @returns {Promise<void>} 完成 */
async function openNewSession() {
  await refreshSessions({ silent: true }).catch(() => {})
  const workspaces = state.workspaces ?? []
  if (workspaces.length === 0) {
    showToast('没有可用的工作区')
    return
  }
  const defaults = state.defaults ?? state.server?.defaults ?? {}
  const items = workspaces.map((workspace) => ({
    label: workspace.title ?? '工作区',
    description: workspace.path ?? '',
    onSelect: () => { void createSession(workspace, defaults) },
  }))
  openActionSheet('新建会话', items)
}

/**
 * 新建会话。
 * @param {Record<string, any>} workspace 工作区
 * @param {Record<string, any>} defaults 默认模型
 * @returns {Promise<void>} 完成
 */
async function createSession(workspace, defaults) {
  try {
    const result = await api.createSession({
      workspaceId: workspace.id,
      title: null,
      provider: defaults.provider,
      model: defaults.model,
      reasoningEffort: defaults.reasoningEffort,
    })
    const session = result?.session
    await refreshSessions({ silent: true })
    if (session !== null && typeof session === 'object' && typeof session.id === 'string') {
      setRoute(`/session/${encodeURIComponent(session.id)}`)
    }
  } catch (error) {
    handleApiError(error)
  }
}

// ---------------------------------------------------------------------------
// 会话页操作
// ---------------------------------------------------------------------------

/** @returns {void} 会话菜单 */
function openSessionMenu() {
  const session = state.session
  if (session === null) {
    showToast('会话还在加载')
    return
  }
  if (views.isReadOnlySession(session)) {
    // 子代理会话只读：只保留查看类操作。
    openActionSheet('会话操作', [
      { label: '只读：子代理会话', description: '只能查看，不能发送或修改', onSelect: () => showToast('子代理会话只能查看') },
      { label: '回到底部', onSelect: () => scrollToBottom('smooth', true) },
    ])
    return
  }
  const busy = session.status !== 'idle'
  /** @type {Array<{ label: string, description?: string, danger?: boolean, onSelect: () => void }>} */
  const items = [
    { label: '重命名', onSelect: () => openRenameSheet(session) },
    { label: session.pinned ? '取消置顶' : '置顶', onSelect: () => { void togglePinned(session) } },
    { label: '切换模型', description: views.modelLabel(session.model, state), onSelect: () => { void openModelSheet(session) } },
    { label: '归档', description: '从列表里收起', onSelect: () => { void archiveSession(session) } },
  ]
  if (busy) items.push({ label: '停止当前回合', danger: true, onSelect: () => { void onStop() } })
  items.push({ label: '回到底部', onSelect: () => scrollToBottom('smooth', true) })
  openActionSheet('会话操作', items)
}

/**
 * 重命名。
 * @param {Record<string, any>} session 会话
 * @returns {void}
 */
function openRenameSheet(session) {
  if (ensureWritable() === false) return
  openPromptSheet({
    title: '重命名',
    label: '标题',
    value: session.title ?? '',
    placeholder: '会话标题',
    submitText: '保存',
    onSubmit: async (value) => {
      if (value.trim() === '') {
        showToast('标题不能为空')
        return
      }
      try {
        await api.rename(session.id, value.trim())
        if (state.session !== null) state.session.title = value.trim()
        updateSessionSummary({ id: session.id, title: value.trim() })
        updateSessionHeader()
        renderListBodyIfNeeded()
      } catch (error) {
        handleApiError(error)
      }
    },
  })
}

/** @param {Record<string, any>} session 会话 @returns {Promise<void>} 完成 */
async function togglePinned(session) {
  if (ensureWritable() === false) return
  try {
    await api.setPinned(session.id, !session.pinned)
    if (state.session !== null) state.session.pinned = !session.pinned
    updateSessionSummary({ id: session.id, pinned: !session.pinned })
    refreshSessions({ silent: true }).catch(() => {})
    renderListBodyIfNeeded()
    showToast(session.pinned ? '已取消置顶' : '已置顶')
  } catch (error) {
    handleApiError(error)
  }
}

/** @param {Record<string, any>} session 会话 @returns {Promise<void>} 完成 */
async function archiveSession(session) {
  if (ensureWritable() === false) return
  try {
    await api.setArchived(session.id, true)
    refreshSessions({ silent: true }).catch(() => {})
    showToast('已归档')
    setRoute('/')
  } catch (error) {
    handleApiError(error)
  }
}

/**
 * 某个工作区组下要展示的子代理会话（与列表分组逻辑共用 views.sessionGroups）。
 * @param {string} workspaceId 分组 id（含未分组组 key）
 * @returns {Array<Record<string, any>>} 子代理会话（按 updatedAt 倒序）
 */
function subagentSessionsFor(workspaceId) {
  const group = views.sessionGroups(state).find((entry) => entry.id === workspaceId)
  return group === undefined ? [] : group.subagent.slice()
}

/** @returns {void} 如果当前在列表页，刷新列表主体 */
function renderListBodyIfNeeded() {
  if (state.route.name === 'list') renderListBody()
}

/**
 * 归一化模型目录：兼容 0.2.x 的 `{ providers }` 与 0.3 的 `{ groups }`，
 * 以及 `reasoningEfforts` / `reasoning.efforts(+defaultEffort)` 两种思考等级表示。
 * @param {Record<string, any> | null | undefined} catalog 模型目录
 * @returns {Array<Record<string, any>>} providers（每个 provider 带 models）
 */
function normalizedModelProviders(catalog) {
  const rawProviders = Array.isArray(catalog?.providers) && catalog.providers.length > 0 ? catalog.providers : []
  const rawGroups = Array.isArray(catalog?.groups) ? catalog.groups : []
  const source = rawProviders.length > 0 ? rawProviders : rawGroups
  /** @type {Array<Record<string, any>>} */
  const providers = []
  for (const provider of source) {
    if (provider === null || typeof provider !== 'object') continue
    const id = String(provider.id ?? provider.provider ?? provider.providerId ?? '').trim()
    if (id === '') continue
    const models = []
    for (const model of Array.isArray(provider.models) ? provider.models : []) {
      if (model === null || typeof model !== 'object') continue
      const modelId = String(model.id ?? model.model ?? model.modelId ?? '').trim()
      if (modelId === '') continue
      const reasoning = model.reasoning !== null && typeof model.reasoning === 'object' ? model.reasoning : null
      const rawEfforts = Array.isArray(model.reasoningEfforts)
        ? model.reasoningEfforts
        : Array.isArray(reasoning?.efforts) ? reasoning.efforts : []
      const efforts = rawEfforts
        .filter((effort) => effort !== null && typeof effort === 'object')
        .map((effort) => ({
          ...effort,
          id: String(effort.id ?? effort.value ?? effort.name ?? '').trim(),
          name: String(effort.name ?? effort.id ?? effort.value ?? ''),
        }))
        .filter((effort) => effort.id !== '')
      const defaultEffort = typeof model.defaultReasoningEffort === 'string'
        ? model.defaultReasoningEffort
        : typeof reasoning?.defaultEffort === 'string' ? reasoning.defaultEffort : undefined
      models.push({
        ...model,
        id: modelId,
        name: typeof model.name === 'string' && model.name !== '' ? model.name : modelId,
        ...(efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
        ...(defaultEffort === undefined ? {} : { defaultReasoningEffort: defaultEffort }),
      })
    }
    providers.push({
      ...provider,
      id,
      name: typeof provider.name === 'string' && provider.name !== '' ? provider.name : String(provider.title ?? id),
      models,
    })
  }
  return providers
}

/**
 * 打开模型选择。
 * @param {Record<string, any>} session 会话
 * @returns {Promise<void>} 完成
 */
async function openModelSheet(session) {
  if (ensureWritable() === false) return
  let catalog = state.models
  if (catalog === null) {
    try {
      catalog = await api.models()
      state.models = catalog
      buildModelNames(catalog)
    } catch (error) {
      handleApiError(error)
      return
    }
  } else {
    buildModelNames(catalog)
  }
  const items = []
  for (const provider of normalizedModelProviders(catalog)) {
    for (const model of provider.models ?? []) {
      const current = String(session.model?.provider ?? '') === String(provider.id)
        && String(session.model?.model ?? '') === String(model.id)
      items.push({
        label: `${model.name ?? model.id}${current ? '（当前）' : ''}`,
        description: [provider.name ?? provider.id, (model.reasoningEfforts ?? []).length > 1 ? '可选择思考等级' : ''].filter(Boolean).join(' · '),
        onSelect: () => chooseEffort(session, provider, model, catalog),
      })
    }
  }
  if (items.length === 0) {
    showToast('没有可用模型')
    return
  }
  openActionSheet('切换模型', items)
}

/**
 * 选择思考等级并保存。
 * @param {Record<string, any>} session 会话
 * @param {Record<string, any>} provider 提供方
 * @param {Record<string, any>} model 模型
 * @param {Record<string, any>} catalog 模型目录
 * @returns {void}
 */
function chooseEffort(session, provider, model, catalog) {
  const efforts = Array.isArray(model.reasoningEfforts) ? model.reasoningEfforts : []
  const defaultEffort = efforts.find((effort) => effort.default === true)?.id
    ?? model.defaultReasoningEffort
    ?? catalog.default?.reasoningEffort
    ?? session.model?.reasoningEffort
  if (efforts.length <= 1) {
    const effort = efforts[0]?.id ?? defaultEffort
    void submitModel(session, { provider: provider.id, model: model.id, reasoningEffort: effort })
    return
  }
  const currentEffort = String(session.model?.provider ?? '') === String(provider.id)
    && String(session.model?.model ?? '') === String(model.id) ? session.model?.reasoningEffort : undefined
  openActionSheet('思考等级', efforts.map((effort) => {
    const marks = []
    if (effort.id === currentEffort) marks.push('当前')
    else if (effort.id === defaultEffort) marks.push('默认')
    return {
      label: `${effort.name ?? effort.id}${marks.length > 0 ? `（${marks.join(' / ')}）` : ''}`,
      onSelect: () => { void submitModel(session, { provider: provider.id, model: model.id, reasoningEffort: effort.id }) },
    }
  }))
}

/**
 * 提交模型切换。
 * @param {Record<string, any>} session 会话
 * @param {{ provider: string, model: string, reasoningEffort?: string }} model 模型
 * @returns {Promise<void>} 完成
 */
async function submitModel(session, model) {
  if (ensureWritable() === false) return
  try {
    await api.setModel(session.id, model)
    if (state.session !== null) state.session.model = model
    updateSessionSummary({ id: session.id, model })
    updateSessionHeader()
    showToast('已切换模型')
  } catch (error) {
    handleApiError(error)
  }
}

/** @param {Record<string, any>} catalog 模型目录 @returns {void} */
function buildModelNames(catalog) {
  /** @type {Record<string, string>} */
  const names = {}
  for (const provider of normalizedModelProviders(catalog)) {
    for (const model of provider.models ?? []) {
      names[`${provider.id}/${model.id}`] = model.name ?? model.id
    }
  }
  state.modelNames = names
}

/** @returns {Promise<void>} 加载更早消息 */
async function loadEarlier() {
  if (state.route.name !== 'session' || state.itemsHasMore !== true || state.loadingEarlier === true) return
  const sessionId = state.route.id
  const scroll = documentScroll()
  const previousHeight = scroll?.scrollHeight ?? 0
  const previousTop = scroll?.scrollTop ?? 0
  state.loadingEarlier = true
  renderLoadEarlier()
  try {
    const page = await api.messages(sessionId, { before: state.itemsOldestSeq, limit: 30 })
    if (!isCurrentSession(sessionId)) return
    const older = Array.isArray(page.items) ? page.items : []
    state.items = [...older, ...state.items]
    state.itemsHasMore = page.hasMore === true
    state.itemsOldestSeq = typeof page.oldestSeq === 'number' ? page.oldestSeq : (older[0]?.seq ?? state.itemsOldestSeq)
    if (typeof page.revision === 'number') state.itemsRevision = Math.max(state.itemsRevision, page.revision)
    renderMessages()
    requestAnimationFrame(() => {
      const next = documentScroll()
      if (next !== null) next.scrollTop = previousTop + (next.scrollHeight - previousHeight)
    })
  } catch (error) {
    handleApiError(error)
  } finally {
    state.loadingEarlier = false
    renderLoadEarlier()
  }
}

// ---------------------------------------------------------------------------
// 发送 / 附件
// ---------------------------------------------------------------------------

/** @returns {Promise<void>} 完成 */
async function onSend() {
  if (state.route.name !== 'session') return
  if (ensureWritable() === false) return
  const input = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('composer-input'))
  const text = input?.value.trim() ?? ''
  const attachments = state.attachments.slice()
  if (text === '' && attachments.length === 0) return
  if (state.connection === 'offline') {
    showToast('未连接电脑')
    manualReconnect()
    return
  }
  const session = state.session
  const busy = session !== null && session !== undefined && session.status !== 'idle'
  if (busy) {
    openActionSheet('会话正在运行', [
      { label: '排队发送', description: '当前回合结束后处理', onSelect: () => { void sendNow(text, 'queue') } },
      { label: '打断并发送', danger: true, onSelect: () => { void sendNow(text, 'interrupt') } },
    ])
    return
  }
  await sendNow(text, 'queue')
}

/**
 * 执行发送。
 * @param {string} text 文本
 * @param {'queue' | 'interrupt'} mode 模式
 * @returns {Promise<void>} 完成
 */
async function sendNow(text, mode) {
  if (state.route.name !== 'session') return
  if (ensureWritable() === false) return
  const sessionId = state.route.id
  const attachments = state.attachments.slice()
  const attachmentIds = attachments.map((attachment) => attachment.id).filter((id) => typeof id === 'string' && id !== '')
  const input = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('composer-input'))
  const localId = `local_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  const maxSeq = state.items.reduce((max, item) => Math.max(max, Number(item.seq) || 0), 0)
  /** @type {Array<Record<string, any>>} */
  const blocks = []
  if (text !== '') blocks.push({ type: 'text', text })
  for (const attachment of attachments) {
    blocks.push({ type: attachment.kind === 'image' ? 'image' : 'file', attachment })
  }
  /** @type {Record<string, any>} */
  const localItem = {
    id: localId,
    seq: maxSeq + 0.5,
    role: 'user',
    at: Date.now(),
    status: 'sending',
    blocks,
    local: true,
    _text: text,
    _attachmentIds: attachmentIds,
  }
  const previous = state.items[state.items.length - 1]
  state.items.push(localItem)
  appendMessageDom(localItem, previous)
  scrollToBottom()
  if (input !== null) {
    input.value = ''
    autoGrow(input)
  }
  cache.storeDraft(sessionId, '')
  state.attachments = []
  state.uploading = []
  renderAttachments()
  if (state.session !== null) {
    state.session.status = 'running'
    updateSessionHeader()
    updateComposer()
  }

  try {
    await api.sendMessage(sessionId, { text, attachmentIds, mode })
    localItem.status = 'complete'
    updateMessageDom(localItem)
  } catch (error) {
    localItem.status = 'error'
    updateMessageDom(localItem)
    handleApiError(error)
  }
}

/**
 * 重试本地失败的消息。
 * @param {string} localId 本地 id
 * @returns {Promise<void>} 完成
 */
async function retrySend(localId) {
  if (ensureWritable() === false) return
  const item = state.items.find((entry) => entry.id === localId)
  if (item === undefined) return
  const text = typeof item._text === 'string' ? item._text : ''
  const attachmentIds = Array.isArray(item._attachmentIds) ? item._attachmentIds : []
  removeMessageDom(localId)
  state.items = state.items.filter((entry) => entry.id !== localId)
  if (state.route.name !== 'session') return
  try {
    await api.sendMessage(state.route.id, { text, attachmentIds, mode: 'queue' })
  } catch (error) {
    handleApiError(error)
  }
}

/** @returns {Promise<void>} 完成 */
async function onStop() {
  if (state.route.name !== 'session') return
  if (ensureWritable() === false) return
  try {
    await api.cancel(state.route.id)
    if (state.session !== null) state.session.status = 'idle'
    updateSessionHeader()
    updateComposer()
  } catch (error) {
    handleApiError(error)
  }
}

/** @returns {void} 附件来源选择 */
function openAttachSheet() {
  if (ensureWritable() === false) return
  const maxBytes = state.limits?.maxUploadBytes ?? 20 * 1024 * 1024
  openActionSheet('添加附件', [
    { label: '拍照', onSelect: () => { void pickAttachments({ kind: 'image', source: 'camera' }, maxBytes) } },
    { label: '相册', onSelect: () => { void pickAttachments({ kind: 'image', source: 'gallery' }, maxBytes) } },
    { label: '文件', onSelect: () => { void pickAttachments({ kind: 'file', source: 'any' }, maxBytes) } },
  ])
}

/**
 * 选文件并上传。
 * @param {{ kind: 'image' | 'file', source: string }} options 选项
 * @param {number} maxBytes 最大字节
 * @returns {Promise<void>} 完成
 */
async function pickAttachments(options, maxBytes) {
  if (state.route.name !== 'session') return
  if (ensureWritable() === false) return
  try {
    const attachments = await bridge.pickAndUpload(
      {
        kind: options.kind,
        source: options.source,
        multiple: true,
        maxCount: 9,
        maxBytes,
        accept: options.kind === 'image' ? ['image/*'] : [],
      },
      {
        baseUrl: location.origin,
        token: api.token,
        upload: (file, kind, onProgress) => api.upload(file, kind, onProgress),
        onPhase: (payload) => {
          if (payload.phase === 'upload') {
            const percent = Math.round(Number(payload.percent) || 0)
            state.uploading = [{ percent }]
            renderAttachments()
          } else if (payload.phase === 'picked') {
            state.uploading = [{ percent: 0 }]
            renderAttachments()
          }
        },
      },
    )
    state.uploading = []
    state.attachments = [...state.attachments, ...attachments]
    updateComposer()
  } catch (error) {
    state.uploading = []
    renderAttachments()
    if (error?.code === 'cancelled') return
    if (error?.code === 'too_large') {
      showToast('文件超过大小限制')
      return
    }
    showToast(error instanceof Error ? error.message : '上传失败')
  }
}

// ---------------------------------------------------------------------------
// 审批 / 问答
// ---------------------------------------------------------------------------

/**
 * 回答审批。
 * @param {HTMLElement} button 点击的按钮
 * @returns {Promise<void>} 完成
 */
async function onApprovalDecision(button) {
  if (ensureWritable() === false) return
  const id = button.getAttribute('data-id') ?? ''
  const decision = button.getAttribute('data-decision') ?? ''
  const card = button.closest('.card-approval')
  if (card === null) return
  for (const item of card.querySelectorAll('button')) item.disabled = true
  setCardState(card, '提交中…')
  try {
    await api.answerApproval(id, decision)
    state.pendingApprovals = state.pendingApprovals.filter((entry) => entry.id !== id)
    renderPending(false)
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      state.pendingApprovals = state.pendingApprovals.filter((entry) => entry.id !== id)
      renderPending(false)
      showToast('已被电脑端处理')
      return
    }
    setCardState(card, error instanceof Error ? error.message : '提交失败')
    for (const item of card.querySelectorAll('button')) item.disabled = false
  }
}

/**
 * 问答选项选择。
 * @param {HTMLElement} button 按钮
 * @returns {void}
 */
function onQuestionOption(button) {
  const answerId = button.getAttribute('data-answer-id') ?? ''
  const questionId = button.getAttribute('data-question-id') ?? ''
  const optionId = button.getAttribute('data-option-id') ?? ''
  const multi = button.getAttribute('data-multi') === '1'
  const key = `${answerId}:${questionId}`
  const current = Array.isArray(state.questionSelections[key]) ? state.questionSelections[key] : []
  let next
  if (multi) next = current.includes(optionId) ? current.filter((id) => id !== optionId) : [...current, optionId]
  else next = current.includes(optionId) ? [] : [optionId]
  state.questionSelections[key] = next
  const block = button.closest('.question-block')
  if (block !== null) {
    for (const optionButton of block.querySelectorAll('[data-action="question-option"]')) {
      const isSelected = next.includes(optionButton.getAttribute('data-option-id') ?? '')
      optionButton.classList.toggle('is-selected', isSelected)
    }
  }
}

/**
 * 提交问答。
 * @param {HTMLElement} button 按钮
 * @returns {Promise<void>} 完成
 */
async function onQuestionSubmit(button) {
  if (ensureWritable() === false) return
  const id = button.getAttribute('data-id') ?? ''
  const request = state.pendingQuestions.find((entry) => entry.id === id)
  if (request === undefined) return
  const block = button.closest('.card-question')
  /** @type {Array<{ questionId: string, selected: string[], custom: string }>} */
  const answers = []
  for (const question of request.questions ?? []) {
    const key = `${id}:${question.id}`
    const selected = Array.isArray(state.questionSelections[key]) ? state.questionSelections[key] : []
    const custom = String(state.questionCustoms[key] ?? '').trim()
    if (selected.length === 0 && custom === '') {
      if (block !== null) setCardState(block, `请回答「${question.header ?? question.question ?? ''}」`)
      return
    }
    answers.push({ questionId: question.id, selected, custom })
  }
  for (const item of block?.querySelectorAll('button') ?? []) item.disabled = true
  if (block !== null) setCardState(block, '提交中…')
  try {
    await api.answerQuestion(id, answers)
    state.pendingQuestions = state.pendingQuestions.filter((entry) => entry.id !== id)
    cleanupQuestionState(id)
    renderPending(false)
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) {
      state.pendingQuestions = state.pendingQuestions.filter((entry) => entry.id !== id)
      renderPending(false)
      showToast('已被电脑端处理')
      return
    }
    if (block !== null) {
      setCardState(block, error instanceof Error ? error.message : '提交失败')
      for (const item of block.querySelectorAll('button')) item.disabled = false
    }
  }
}

/** @param {string} answerId 问答 id @returns {void} 清理选择状态 */
function cleanupQuestionState(answerId) {
  for (const key of Object.keys(state.questionSelections)) {
    if (key.startsWith(`${answerId}:`)) delete state.questionSelections[key]
  }
  for (const key of Object.keys(state.questionCustoms)) {
    if (key.startsWith(`${answerId}:`)) delete state.questionCustoms[key]
  }
}

/** @param {HTMLElement} card 卡片 @param {string} text 文案 @returns {void} */
function setCardState(card, text) {
  const slot = card.querySelector('[data-card-state]')
  if (slot !== null) slot.textContent = text
}

// ---------------------------------------------------------------------------
// 下载 / 灯箱 / 复制
// ---------------------------------------------------------------------------

/**
 * 下载文件。
 * @param {string} url 地址
 * @param {string} name 文件名
 * @param {string} mime mime
 * @returns {Promise<void>} 完成
 */
async function onDownload(url, name, mime) {
  if (url === '') return
  const label = name !== '' ? name : '文件'
  const nativeDownload = bridge.hasMethod('download')
  const pillId = startDownloadPill(label)
  try {
    const result = await bridge.download({ url, filename: name, mime }, {
      onPhase: (payload) => {
        if (payload.phase === 'start') {
          updateDownloadPill(pillId, { name: payload.filename || label })
        } else if (payload.phase === 'progress') {
          updateDownloadPill(pillId, { percent: payload.percent })
        }
      },
    })
    finishDownloadPill(pillId, !nativeDownload || result === null ? 'browser' : 'done')
  } catch {
    finishDownloadPill(pillId, 'error')
  }
}

/** @type {{ url: string, name: string }} */
const lightboxState = { url: '', name: '' }

/**
 * 打开图片大图。
 * @param {string} url 图片地址
 * @param {string} name 文件名
 * @returns {void}
 */
function openLightbox(url, name) {
  if (url === '') return
  lightboxState.url = url
  lightboxState.name = name
  overlayRoot.innerHTML = [
    '<div class="lightbox" role="dialog" aria-label="图片">',
    '<div class="lightbox-bar">',
    '<button type="button" class="lightbox-btn" data-lightbox-action="save">保存</button>',
    '<button type="button" class="lightbox-btn" data-lightbox-action="close" aria-label="关闭">关闭</button>',
    '</div>',
    `<div class="lightbox-body"><img src="${esc(url)}" alt="${esc(name)}"></div>`,
    '</div>',
  ].join('')
}

/** @returns {void} 关闭大图 */
function closeLightbox() {
  if (overlayRoot.querySelector('.lightbox') !== null) overlayRoot.innerHTML = ''
}

/**
 * 大图点击（全局只绑一次）。
 * @param {MouseEvent} event 事件
 * @returns {void}
 */
function onLightboxClick(event) {
  if (overlayRoot.querySelector('.lightbox') === null) return
  const target = /** @type {HTMLElement} */ (event.target)
  if (target.classList.contains('lightbox-body') || target === overlayRoot) {
    closeLightbox()
    return
  }
  const action = target.closest('[data-lightbox-action]')?.getAttribute('data-lightbox-action')
  if (action === 'close') closeLightbox()
  else if (action === 'save') void onDownload(lightboxState.url, lightboxState.name || '图片.png', '')
}

/**
 * 复制代码块内容。
 * @param {HTMLElement} button 按钮
 * @returns {Promise<void>} 完成
 */
async function copyCode(button) {
  const code = button.closest('.code-block')?.querySelector('code')?.textContent ?? ''
  if (code === '') return
  let copied = false
  try {
    await navigator.clipboard.writeText(code)
    copied = true
  } catch {
    try {
      const textarea = document.createElement('textarea')
      textarea.value = code
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      copied = document.execCommand('copy')
      textarea.remove()
    } catch {
      copied = false
    }
  }
  button.textContent = copied ? '已复制' : '复制失败'
  setTimeout(() => {
    button.textContent = '复制'
  }, 1600)
}

// ---------------------------------------------------------------------------
// 底部弹层
// ---------------------------------------------------------------------------

/** @typedef {{ label: string, description?: string, danger?: boolean, onSelect?: () => void }} SheetAction */
/** @type {SheetAction[]} */
let sheetActions = []

/**
 * 打开动作弹层。
 * @param {string} title 标题
 * @param {SheetAction[]} actions 动作
 * @returns {void}
 */
function openActionSheet(title, actions) {
  sheetActions = actions
  overlayRoot.innerHTML = [
    '<div class="sheet-backdrop" data-action="sheet-close"></div>',
    '<div class="sheet" role="dialog" aria-label="' + esc(title) + '">',
    '<div class="sheet-handle"></div>',
    `<div class="sheet-title">${esc(title)}</div>`,
    '<div class="sheet-list">',
    actions.map((action, index) => [
      `<button type="button" class="sheet-item${action.danger === true ? ' is-danger' : ''}" data-sheet-item="${index}">`,
      `<span class="sheet-item-label">${esc(action.label)}</span>`,
      action.description === undefined || action.description === '' ? '' : `<span class="sheet-item-desc">${esc(action.description)}</span>`,
      '</button>',
    ].join('')).join(''),
    '</div>',
    '<button type="button" class="sheet-cancel" data-action="sheet-close">取消</button>',
    '</div>',
  ].join('')
}

/**
 * 打开输入弹层。
 * @param {{ title: string, label: string, value: string, placeholder: string, submitText: string, onSubmit: (value: string) => void | Promise<void> }} options 选项
 * @returns {void}
 */
function openPromptSheet(options) {
  sheetActions = []
  overlayRoot.innerHTML = [
    '<div class="sheet-backdrop" data-action="sheet-close"></div>',
    '<div class="sheet" role="dialog">',
    '<div class="sheet-handle"></div>',
    `<div class="sheet-title">${esc(options.title)}</div>`,
    `<label class="sheet-field"><span class="sheet-field-label">${esc(options.label)}</span>`,
    `<input type="text" id="sheet-input" class="field-input" value="${esc(options.value)}" placeholder="${esc(options.placeholder)}" autocomplete="off"></label>`,
    `<button type="button" class="btn btn-primary btn-block" id="sheet-submit">${esc(options.submitText)}</button>`,
    '<button type="button" class="sheet-cancel" data-action="sheet-close">取消</button>',
    '</div>',
  ].join('')
  const input = /** @type {HTMLInputElement | null} */ (document.getElementById('sheet-input'))
  const submit = document.getElementById('sheet-submit')
  input?.focus()
  input?.select()
  submit?.addEventListener('click', () => {
    const value = input?.value ?? ''
    closeSheet()
    void options.onSubmit(value)
  })
  input?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      const value = input.value
      closeSheet()
      void options.onSubmit(value)
    }
  })
}

/** @returns {void} 关闭弹层 */
function closeSheet() {
  overlayRoot.innerHTML = ''
  sheetActions = []
  state.contextSheetOpen = false
  state.composerSheetSessionId = ''
}

// ---------------------------------------------------------------------------
// 设置 / 配对 / 通知
// ---------------------------------------------------------------------------

/** @returns {void} 设置 */
function openSettings() {
  const server = state.server
  const env = state.env
  const rows = [
    ['服务器', server ? `${server.hostName ?? ''} · v${server.version ?? ''}` : '未连接'],
    ['协议', server ? `v${server.protocol ?? '?'}` : '—'],
    ['设备', env?.deviceName ?? '浏览器'],
    ['通知监听', state.native ? (state.notificationWatchRunning ? '运行中' : '已关闭') : '仅 Android'],
  ]
  const content = [
    '<div class="settings">',
    rows.map(([label, value]) => `<div class="settings-row"><span class="settings-label">${esc(label)}</span><span class="settings-value">${esc(value)}</span></div>`).join(''),
    '<div class="settings-actions">',
    '<button type="button" class="btn btn-secondary btn-block" data-action="settings-action" data-settings-action="notification">' + (state.notificationWatchRunning ? '关闭通知提醒' : '开启通知提醒') + '</button>',
    '<button type="button" class="btn btn-secondary btn-block" data-action="settings-action" data-settings-action="connect">连接与配对</button>',
    '<button type="button" class="btn btn-secondary btn-block" data-action="settings-action" data-settings-action="clear-cache">清除本地缓存</button>',
    '</div>',
    '</div>',
  ].join('')
  sheetActions = []
  overlayRoot.innerHTML = [
    '<div class="sheet-backdrop" data-action="sheet-close"></div>',
    '<div class="sheet" role="dialog">',
    '<div class="sheet-handle"></div>',
    '<div class="sheet-title">设置</div>',
    `<div class="sheet-body">${content}</div>`,
    '<button type="button" class="sheet-cancel" data-action="sheet-close">关闭</button>',
    '</div>',
  ].join('')
}

/**
 * 设置里的动作。
 * @param {HTMLElement} element 按钮
 * @returns {Promise<void>} 完成
 */
async function onSettingsAction(element) {
  const action = element.getAttribute('data-settings-action')
  closeSheet()
  if (action === 'notification') {
    await toggleNotificationWatch()
    return
  }
  if (action === 'connect') {
    setRoute('/connect')
    return
  }
  if (action === 'clear-cache') {
    await cache.clearCache()
    showToast('缓存已清除')
  }
}

/** @returns {Promise<void>} 完成 */
async function toggleNotificationWatch() {
  if (state.native !== true) {
    showToast('浏览器不支持后台通知')
    return
  }
  try {
    if (state.notificationWatchRunning) {
      await bridge.stopNotificationWatch()
      state.notificationWatchRunning = false
      showToast('已关闭通知提醒')
    } else {
      await bridge.startNotificationWatch()
      state.notificationWatchRunning = true
      showToast('已开启通知提醒')
    }
  } catch (error) {
    showToast(error instanceof Error ? error.message : '操作失败')
  }
}

/** @returns {Promise<void>} 完成 */
async function repartner() {
  if (state.native === true) {
    try {
      await bridge.openPairing()
    } catch {
      setRoute('/connect')
    }
    return
  }
  setRoute('/connect')
}

/** @returns {void} 连接页错误提示 */
function renderConnectError() {
  const error = document.getElementById('connect-error')
  if (error !== null) error.textContent = state.connectError ?? ''
}

/** @returns {Promise<void>} 完成 */
async function scanPairing() {
  if (state.native !== true) {
    showToast('当前环境不支持扫码')
    return
  }
  state.connectError = ''
  renderConnectError()
  try {
    const payload = await bridge.scanPairing()
    const baseUrl = typeof payload.url === 'string' ? payload.url : ''
    const token = typeof payload.token === 'string' ? payload.token : ''
    if (baseUrl !== '') state.pairingAddress = baseUrl
    if (token !== '') storeToken(token)
    if (baseUrl !== '' && token !== '') {
      location.href = `${baseUrl.replace(/\/+$/, '')}/m/?token=${encodeURIComponent(token)}`
    }
  } catch (error) {
    const code = error?.code
    if (code === 'cancelled' || code === 'unsupported') return
    state.connectError = error instanceof Error ? error.message : '扫码失败'
    renderConnectError()
  }
}

/** @returns {void} 解析粘贴的配对链接并填入表单 */
function applyPairingLink() {
  const textarea = /** @type {HTMLTextAreaElement | null} */ (document.getElementById('pairing-link'))
  const parsed = bridge.parsePairingUrl(textarea?.value ?? '')
  if (parsed === null) {
    state.connectError = '无法识别这段配对链接'
    renderConnectError()
    return
  }
  const urlInput = /** @type {HTMLInputElement | null} */ (document.getElementById('connect-url'))
  const tokenInput = /** @type {HTMLInputElement | null} */ (document.getElementById('connect-token'))
  if (urlInput !== null) urlInput.value = parsed.baseUrl
  if (tokenInput !== null) tokenInput.value = parsed.token
  state.connectError = ''
  renderConnectError()
}

/** @returns {Promise<void>} 完成 */
async function submitConnect() {
  const urlInput = /** @type {HTMLInputElement | null} */ (document.getElementById('connect-url'))
  const tokenInput = /** @type {HTMLInputElement | null} */ (document.getElementById('connect-token'))
  const rawBase = (urlInput?.value ?? '').trim()
  const token = (tokenInput?.value ?? '').trim()
  if (rawBase === '') {
    state.connectError = '请输入服务器地址'
    renderConnectError()
    return
  }
  let base = rawBase.replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`
  state.connectError = ''
  renderConnectError()
  const sameOrigin = (() => {
    try {
      return new URL(base).origin === location.origin
    } catch {
      return false
    }
  })()
  const target = token === '' ? `${base}/m/` : `${base}/m/?token=${encodeURIComponent(token)}`
  if (!sameOrigin) {
    // 跨源无法预检（网关不带 CORS），直接交给目标页自己做鉴权。
    if (token !== '') storeToken(token)
    state.pairingAddress = base
    location.href = target
    return
  }
  try {
    const healthResponse = await fetch(`${base}/api/v1/health`)
    if (!healthResponse.ok) throw new Error(`无法连接（HTTP ${healthResponse.status}）`)
    const health = await healthResponse.json()
    if (typeof health.protocol === 'number' && health.protocol !== 1) throw new Error('电脑端协议版本不兼容')
    const serverResponse = await fetch(`${base}/api/v1/server`, {
      headers: token === '' ? {} : { authorization: `Bearer ${token}` },
    })
    if (!serverResponse.ok) {
      if (serverResponse.status === 401) throw new Error('令牌无效，请重新复制')
      throw new Error(`连接失败（HTTP ${serverResponse.status}）`)
    }
    if (token !== '') storeToken(token)
    state.pairingAddress = base
    if (target === location.href) {
      manualReconnect()
      return
    }
    location.href = target
  } catch (error) {
    if (error instanceof TypeError) {
      // fetch 被跨域/网络拦截，但目标页本身可能可以打开。
      if (token !== '') storeToken(token)
      location.href = target
      return
    }
    state.connectError = error instanceof Error ? error.message : '连接失败'
    renderConnectError()
  }
}

// ---------------------------------------------------------------------------
// Toast / 缓存
// ---------------------------------------------------------------------------

/** @type {ReturnType<typeof setTimeout> | null} */
let toastTimer = null

/**
 * 轻提示。
 * @param {string} text 文案
 * @returns {void}
 */
function showToast(text) {
  if (typeof text !== 'string' || text === '') return
  const node = document.createElement('div')
  node.className = 'toast'
  node.textContent = text
  toastRoot.replaceChildren(node)
  if (toastTimer !== null) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    toastRoot.replaceChildren()
    toastTimer = null
  }, 2400)
}

const saveCacheSoon = debounce(() => {
  if (state.route.name !== 'session') return
  cache.cacheMessages(state.route.id, {
    items: state.items.filter((item) => item.local !== true),
    revision: state.itemsRevision,
    hasMore: state.itemsHasMore,
    oldestSeq: state.itemsOldestSeq,
  }).catch(() => {})
}, 1500)

/** @returns {void} 计划写缓存 */
function scheduleCacheSave() {
  saveCacheSoon()
}

/** @param {string} id 会话 id @returns {boolean} 是否当前会话 */
function isCurrentSession(id) {
  return state.route.name === 'session' && state.route.id === id
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

boot().catch((error) => {
  console.error('[dsh-remote] boot failed', error)
  // 原生外壳的页面看门狗 / 诊断脚本据此判断启动是否完成。
  window.__dshRemoteReady = false
  if (window.__dshRemoteBoot && typeof window.__dshRemoteBoot === 'object') {
    window.__dshRemoteBoot.phase = 'failed'
    window.__dshRemoteBoot.error = error instanceof Error ? error.message : String(error)
  }
  appEl.innerHTML = '<div class="boot boot-error"><h1>DSH 远程</h1><p>页面加载失败，点重试重新加载。</p><button class="btn btn-primary" onclick="location.reload()">重试</button></div>'
})
