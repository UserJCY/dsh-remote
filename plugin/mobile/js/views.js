/**
 * 视图模板：会话列表、对话文档流、审批/问答卡、输入区、连接页。
 * 全部返回 HTML 字符串，由 app.js 决定整页替换或局部更新。
 * @module dsh-remote-mobile/views
 */
import {
  esc,
  fmtTime,
  fmtListTime,
  fmtBytes,
  fmtDuration,
  fmtTokens,
  statusInfo,
  toolStatusInfo,
  plainPreview,
} from './util.js'
import { renderMarkdown, renderStreamingText } from './markdown.js'

/** 输入区「指令与技能」入口图标（2×2 圆角方块网格，避免看起来像菜单）。 */
const COMPOSER_TOOLS_ICON = [
  '<svg viewBox="0 0 18 18" width="18" height="18" aria-hidden="true" focusable="false">',
  '<rect x="1.5" y="1.5" width="6.2" height="6.2" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.7" />',
  '<rect x="10.3" y="1.5" width="6.2" height="6.2" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.7" />',
  '<rect x="1.5" y="10.3" width="6.2" height="6.2" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.7" />',
  '<rect x="10.3" y="10.3" width="6.2" height="6.2" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.7" />',
  '</svg>',
].join('')

/** @typedef {Record<string, any>} State */

/**
 * 模型名。
 * @param {Record<string, any> | null | undefined} model 模型对象
 * @param {State} state 状态
 * @returns {string} 展示名
 */
export function modelLabel(model, state) {
  if (model === null || model === undefined) return '未设置模型'
  const key = `${model.provider ?? ''}/${model.model ?? ''}`
  const known = state.modelNames?.[key]
  if (typeof known === 'string' && known !== '') return known
  const raw = String(model.model ?? '未知模型')
  /** @type {Record<string, string>} */
  const fallbackNames = {
    'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
    'deepseek-v4.1-pro': 'DeepSeek V4.1 Pro',
    'claude-sonnet-4.5': 'Claude Sonnet 4.5',
    'claude-haiku-5-5': 'Claude Haiku 5.5',
  }
  if (fallbackNames[raw] !== undefined) return fallbackNames[raw]
  // 取不到官方名称时直接显示 id，不猜测版本号的断词。
  return raw
}

/**
 * 工作区名。
 * @param {State} state 状态
 * @param {string | null} workspaceId 工作区
 * @returns {string} 名称
 */
export function workspaceTitle(state, workspaceId) {
  if (workspaceId === null || workspaceId === undefined) return '未分组'
  const workspace = (state.workspaces ?? []).find((entry) => entry.id === workspaceId)
  return workspace?.title ?? '工作区'
}

/**
 * 连接状态文案。
 * @param {State} state 状态
 * @returns {string} 文案
 */
export function connectionText(state) {
  if (state.connection === 'connected') {
    return state.server?.hostName ? `已连接 · ${state.server.hostName}` : '已连接'
  }
  if (state.connection === 'connecting') return '正在连接…'
  return '已断开'
}

/** @param {State} state 状态 @returns {string} 状态点 class */
function connectionDot(state) {
  if (state.connection === 'connected') return 'conn-dot is-online'
  if (state.connection === 'connecting') return 'conn-dot is-connecting'
  return 'conn-dot is-offline'
}

/** @param {State} state 状态 @returns {string} 状态点 + 连接文案 HTML */
export function connectionIndicatorHtml(state) {
  return `<span class="${connectionDot(state)}"></span>${esc(connectionText(state))}`
}

/**
 * 离线提示条。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function offlineBarHtml(state) {
  if (state.connection === 'connected') return '<div class="offline-bar" id="offline-bar" hidden></div>'
  const text = state.connection === 'connecting'
    ? '正在连接电脑…'
    : state.restOk === true
      ? '实时连接断开 · 正在重连'
      : '未连接 · 当前显示缓存内容'
  return `<div class="offline-bar" id="offline-bar"><span>${esc(text)}</span><button type="button" class="link-btn" data-action="reconnect">重连</button></div>`
}

/**
 * 站点头部（列表页）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function listHeaderHtml(state) {
  return [
    '<header class="topbar">',
    '<div class="topbar-main">',
    '<h1 class="topbar-title">会话</h1>',
    `<div class="topbar-sub">${connectionIndicatorHtml(state)}</div>`,
    '</div>',
    '<button type="button" class="icon-btn" data-action="list-menu" aria-label="更多">⋯</button>',
    '<button type="button" class="icon-btn accent" data-action="new-session" aria-label="新建会话">＋</button>',
    '</header>',
  ].join('')
}

/**
 * 会话状态点。
 * @param {string} status 协议状态
 * @returns {string} HTML
 */
function statusDot(status) {
  const tone = statusInfo(status).tone
  return `<span class="status-dot tone-${tone}" aria-hidden="true"></span>`
}

/**
 * 是否 subagent（子代理）会话。
 * 只认后端新字段：`subagent === true` 或 `origin === 'subagent'`。
 * 旧字段 `isSubagent` 不可靠（只有 parentSession 的普通会话也可能被标 true），不再参与判定。
 * @param {Record<string, any> | null | undefined} session 会话（详情或摘要）
 * @returns {boolean} 结果
 */
export function isSubagentSession(session) {
  if (session === null || typeof session !== 'object') return false
  return session.subagent === true || session.origin === 'subagent'
}

/**
 * 是否只读会话：subagent 或后端标记 readOnly。
 * @param {Record<string, any> | null | undefined} session 会话（详情或摘要）
 * @returns {boolean} 结果
 */
export function isReadOnlySession(session) {
  if (session === null || typeof session !== 'object') return false
  return session.readOnly === true || isSubagentSession(session)
}

/**
 * 单个会话行。
 * @param {Record<string, any>} session SessionSummary
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function sessionRowHtml(session, state) {
  const status = statusInfo(session.status)
  const unread = state.unread?.has(session.id) === true
  const subagent = isSubagentSession(session)
  const preview = plainPreview(session.lastPreview ?? '', 140) || (session.status === 'idle' ? '暂无消息' : status.label)
  const badge = session.status === 'waiting_approval'
    ? '<span class="row-status tone-waiting">待审批</span>'
    : session.status === 'waiting_question'
      ? '<span class="row-status tone-waiting">待回答</span>'
      : session.status === 'error'
        ? '<span class="row-status tone-error">出错</span>'
        : ''
  return [
    `<li class="session-row${subagent ? ' is-subagent' : ''}" data-action="open-session" data-id="${esc(session.id)}"${subagent ? ' data-subagent="1"' : ''}>`,
    statusDot(session.status),
    '<div class="row-main">',
    '<div class="row-title-line">',
    `<span class="row-title">${esc(session.title ?? '新会话')}</span>`,
    subagent ? '<span class="row-sub">子代理</span>' : '',
    badge,
    session.pinned ? '<span class="row-pin">置顶</span>' : '',
    `<time class="row-time">${esc(fmtListTime(session.updatedAt))}</time>`,
    '</div>',
    `<div class="row-preview">${esc(preview)}</div>`,
    '</div>',
    unread ? '<span class="unread-dot" aria-label="未读"></span>' : '',
    '</li>',
  ].join('')
}

/** 未分组组的内部 key（Host 用 id:null / '' 表示未分组）。 */
const UNGROUPED_GROUP_KEY = '__ungrouped'
const UNGROUPED_GROUP_TITLE = '未分组'

/**
 * 归一化工作区路径，用于识别「同名同路径」的重复组。
 * @param {unknown} path 路径
 * @returns {string} key
 */
function workspacePathKey(path) {
  if (typeof path !== 'string') return ''
  const trimmed = path.trim().replace(/[\\/]+$/, '')
  if (trimmed === '') return ''
  return trimmed.replace(/\//g, '\\').toLowerCase()
}

/**
 * 构建归一化后的会话分组（列表渲染与子代理展开共用，保证两边看到同一套组）。
 *
 * 兼容三种 Host 快照：
 * - 新语义：注册工作区 + 一个 id:null 的「未分组」workspace；未计入任何组会话并入未分组；
 * - 旧语义：注册工作区 uuid 与同路径 `dir:` 兜底组并存（防御性合并为一个组）；
 * - 无 registry 的兜底：按 cwd 的 `dir:` 组保留原样。
 * 每个会话最多进入一个组；空白会话默认隐藏、归档会话不进入分组（由归档区单独渲染）。
 *
 * @param {State} state 状态
 * @returns {Array<{ id: string, title: string, fallback: boolean, normal: Record<string, any>[], subagent: Record<string, any>[] }>} 分组
 */
export function sessionGroups(state) {
  const sessions = Array.isArray(state.sessions) ? state.sessions : []
  const showBlank = state.showBlank === true
  const isVisible = (session) => session !== null && typeof session === 'object'
    && session.archived !== true && (showBlank || session.blank !== true)
  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map()
  for (const session of sessions) {
    if (session === null || typeof session !== 'object') continue
    const id = typeof session.id === 'string' ? session.id : ''
    if (id !== '' && byId.has(id) === false) byId.set(id, session)
  }
  const rawWorkspaces = Array.isArray(state.workspaces)
    ? state.workspaces.filter((entry) => entry !== null && typeof entry === 'object')
    : []

  /**
   * 归一化后的 workspace 条目（按显示顺序，同组只保留一个）。
   * @type {Array<{ key: string, title: string, fallback: boolean, pathKey: string, ids: string[] }>}
   */
  const entries = []
  /** @type {Map<string, (typeof entries)[number]>} */
  const entryByKey = new Map()
  /** @type {Map<string, (typeof entries)[number]>} */
  const entryBySignature = new Map()
  /** @type {Map<string, string>} */
  const aliasToKey = new Map()
  for (const workspace of rawWorkspaces) {
    const rawId = typeof workspace.id === 'string' && workspace.id !== '' ? workspace.id : ''
    const key = rawId === '' ? UNGROUPED_GROUP_KEY : rawId
    const fallback = key !== UNGROUPED_GROUP_KEY && key.startsWith('dir:')
    const rawTitle = typeof workspace.title === 'string' ? workspace.title.trim() : ''
    const title = rawTitle !== '' ? rawTitle : key === UNGROUPED_GROUP_KEY ? UNGROUPED_GROUP_TITLE : '工作区'
    const pathKey = workspacePathKey(workspace.path)
    const signature = pathKey === '' ? '' : `${pathKey}\u0000${title}`
    let entry = entryByKey.get(key)
    if (entry === undefined && signature !== '') entry = entryBySignature.get(signature)
    if (entry === undefined && pathKey !== '') {
      // 旧 Host 会同时给出注册工作区与同 cwd 的 dir: 兜底组（标题可能被改过）：视为同一组。
      entry = entries.find((candidate) => candidate.pathKey === pathKey && (candidate.fallback === true || fallback === true))
    }
    if (entry === undefined) {
      entry = { key, title, fallback, pathKey, ids: [] }
      entries.push(entry)
    } else {
      // 注册工作区优先：先遇到 dir: 兜底、后遇到同路径注册组时升级成注册组。
      if (fallback === false && entry.fallback === true) {
        entry.fallback = false
        if (rawTitle !== '') entry.title = rawTitle
      }
      if (entry.pathKey === '') entry.pathKey = pathKey
    }
    entryByKey.set(key, entry)
    if (signature !== '' && entryBySignature.has(signature) === false) entryBySignature.set(signature, entry)
    if (rawId !== '') aliasToKey.set(rawId, entry.key)
    for (const id of Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []) {
      if (typeof id === 'string' && id !== '') entry.ids.push(id)
    }
  }

  /** @type {Array<{ id: string, title: string, fallback: boolean, normal: Record<string, any>[], subagent: Record<string, any>[] }>} */
  const groups = []
  /** @type {Map<string, (typeof groups)[number]>} */
  const groupByKey = new Map()
  /**
   * @param {string} key 组 key
   * @param {string} title 标题
   * @param {boolean} fallback 是否 cwd 兜底组
   * @returns {(typeof groups)[number]} 组
   */
  const ensureGroup = (key, title, fallback) => {
    let group = groupByKey.get(key)
    if (group === undefined) {
      group = { id: key, title, fallback, normal: [], subagent: [] }
      groupByKey.set(key, group)
      groups.push(group)
    }
    return group
  }
  for (const entry of entries) ensureGroup(entry.key, entry.title, entry.fallback)

  /** @type {Set<string>} */
  const placed = new Set()
  /** @type {Set<string>} */
  const assigned = new Set()
  /**
   * @param {(typeof groups)[number]} group 组
   * @param {Record<string, any>} session 会话
   * @returns {void}
   */
  const place = (group, session) => {
    const id = String(session.id)
    if (placed.has(id)) return
    placed.add(id)
    if (isSubagentSession(session)) group.subagent.push(session)
    else group.normal.push(session)
  }

  // 1) 按 Host 给的工作区顺序和 sessionIds 顺序入组（置顶在前由 Host 保证，随后只做稳定兜底）。
  for (const entry of entries) {
    const group = groupByKey.get(entry.key)
    if (group === undefined) continue
    for (const id of entry.ids) {
      assigned.add(id)
      const session = byId.get(id)
      if (session === undefined || isVisible(session) === false) continue
      place(group, session)
    }
  }

  // 2) 未被任何 workspace.sessionIds 计入的会话。
  const hasRegisteredWorkspace = entries.some((entry) => entry.key !== UNGROUPED_GROUP_KEY && entry.fallback === false)
  for (const session of sessions) {
    if (session === null || typeof session !== 'object') continue
    const id = typeof session.id === 'string' ? session.id : ''
    if (id === '' || assigned.has(id) || placed.has(id) || isVisible(session) === false) continue
    const rawWorkspaceId = typeof session.workspaceId === 'string' && session.workspaceId !== '' ? session.workspaceId : ''
    // 2a) workspaceId 能对上已归一化的组（包含被合并的旧 dir: 组 / 注册组）→ 直接归入。
    const aliasKey = rawWorkspaceId === '' ? UNGROUPED_GROUP_KEY : aliasToKey.get(rawWorkspaceId)
    if (aliasKey !== undefined && groupByKey.has(aliasKey)) {
      place(groupByKey.get(aliasKey), session)
      continue
    }
    // 2b) 新 Host 语义：未计入任何组的会话 → 同一个「未分组」组（已有 id:null 组则复用，不新建第二个）。
    //     registry 非空时不再按 cwd 造 dir: 幽灵组。
    if (rawWorkspaceId === '' || hasRegisteredWorkspace) {
      place(ensureGroup(UNGROUPED_GROUP_KEY, UNGROUPED_GROUP_TITLE, false), session)
      continue
    }
    // 2c) registry 为空：保留旧的 cwd `dir:` 兜底分组。
    place(ensureGroup(rawWorkspaceId, UNGROUPED_GROUP_TITLE, rawWorkspaceId.startsWith('dir:')), session)
  }

  for (const group of groups) {
    // 置顶会话排前（稳定排序，保持 Host 其余顺序）。
    if (group.normal.length > 1) {
      group.normal.sort((left, right) => Number(right.pinned === true) - Number(left.pinned === true))
    }
    if (group.subagent.length > 1) {
      group.subagent.sort((left, right) => (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0))
    }
  }
  return groups
}

/**
 * 会话列表主体（不含头部）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function listBodyHtml(state) {
  const sessions = state.sessions ?? []
  const openSet = state.subagentOpen instanceof Set ? state.subagentOpen : new Set()
  const groups = sessionGroups(state)
  /** @type {string[]} */
  const groupHtml = []
  let displayedCount = 0
  const subagentBlockHtml = (groupId, subs) => {
    const sorted = subs.slice().sort((left, right) => (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0))
    const open = openSet.has(groupId)
    // 默认收起时连行都不渲染：真机上有 270+ 子代理会话，避免一次塞满 DOM。
    return [
      `<details class="sub-group" data-sub-workspace="${esc(groupId)}"${open ? ' open' : ''}>`,
      `<summary><span class="sub-group-caret" aria-hidden="true"></span><span class="sub-group-title">子代理 ${sorted.length}</span></summary>`,
      open ? `<ul class="session-list">${sorted.map((session) => sessionRowHtml(session, state)).join('')}</ul>` : '',
      '</details>',
    ].join('')
  }
  for (const group of groups) {
    const total = group.normal.length + group.subagent.length
    if (total === 0) continue
    // dir: 兜底工作区如果只有子代理，整组隐藏；真实注册工作区即使只有子代理也显示。
    if (group.fallback === true && group.normal.length === 0) continue
    displayedCount += total
    groupHtml.push([
      `<section class="ws-group" data-group-id="${esc(group.id)}">`,
      `<h2 class="ws-title"><span>${esc(group.title)}</span><span class="ws-count">${total}</span></h2>`,
      group.normal.length > 0 ? `<ul class="session-list">${group.normal.map((session) => sessionRowHtml(session, state)).join('')}</ul>` : '',
      group.subagent.length > 0 ? subagentBlockHtml(group.id, group.subagent) : '',
      '</section>',
    ].join(''))
  }
  if (state.showArchived === true) {
    const archived = sessions.filter((session) => session.archived === true)
    if (archived.length > 0) {
      displayedCount += archived.length
      groupHtml.push([
        '<section class="ws-group ws-group-archived">',
        `<h2 class="ws-title"><span>已归档</span><span class="ws-count">${archived.length}</span></h2>`,
        `<ul class="session-list">${archived.map((session) => sessionRowHtml(session, state)).join('')}</ul>`,
        '</section>',
      ].join(''))
    }
  }

  const blankCount = sessions.filter((session) => session.archived !== true && session.blank === true).length
  if (groupHtml.length === 0) {
    if (state.sessionsLoading === true) {
      return `<div class="list-inner" id="list-inner">
        <div class="skeleton-list">${'<div class="skeleton-row"><span class="skeleton-dot"></span><span class="skeleton-lines"><i></i><i></i></span></div>'.repeat(5)}</div>
      </div>`
    }
    if (state.listError) {
      return `<div class="list-inner" id="list-inner">
        <div class="empty-state">
          <div class="empty-title">加载失败</div>
          <div class="empty-sub">${esc(state.listError)}</div>
          <div class="empty-actions">
            <button type="button" class="btn btn-secondary" data-action="reconnect">重试</button>
            <button type="button" class="btn btn-primary" data-action="new-session">新建会话</button>
          </div>
        </div>
      </div>`
    }
    return `<div class="list-inner" id="list-inner">
      <div class="empty-state">
        <div class="empty-title">还没有会话</div>
        <div class="empty-sub">${blankCount > 0 ? `有 ${blankCount} 个空白会话已隐藏。` : '在电脑上开始一个会话，或在这里新建。'}</div>
        <div class="empty-actions">
          ${blankCount > 0 ? '<button type="button" class="btn btn-secondary" data-action="show-blank">显示空白会话</button>' : ''}
          <button type="button" class="btn btn-primary" data-action="new-session">新建会话</button>
        </div>
      </div>
    </div>`
  }

  return [
    '<div class="list-inner" id="list-inner">',
    '<div class="pull-indicator" id="pull-indicator"><span>下拉刷新</span></div>',
    groupHtml.join(''),
    `<div class="list-foot">共 ${displayedCount} 个会话</div>`,
    '</div>',
  ].join('')
}

/**
 * 列表整页。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function listPage(state) {
  return [
    '<div class="page page-list">',
    listHeaderHtml(state),
    offlineBarHtml(state),
    `<main class="list-scroll" id="list-scroll">${listBodyHtml(state)}</main>`,
    '</div>',
  ].join('')
}

/**
 * 会话上下文用量（优先会话详情，其次列表摘要）；不可用时返回 null。
 * @param {State} state 状态
 * @returns {Record<string, any> | null} context
 */
export function sessionContext(state) {
  const session = state.session ?? state.sessionSummary
  const context = session?.context
  if (context === null || typeof context !== 'object') return null
  const percent = Number(context.percent)
  if (!Number.isFinite(percent)) return null
  return context
}

/**
 * 顶栏上下文小圆环（放在 ⋯ 之前）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function contextMeterHtml(state) {
  if (state.features?.context === false) return ''
  if (isReadOnlySession(state.session ?? state.sessionSummary)) return ''
  const context = sessionContext(state)
  if (context === null) return ''
  const percent = Math.max(0, Math.min(100, Math.round(Number(context.percent) || 0)))
  const tone = percent >= 90 ? ' is-danger' : percent >= 70 ? ' is-warn' : ''
  const radius = 8
  const circumference = 2 * Math.PI * radius
  const offset = circumference * (1 - percent / 100)
  return [
    `<button type="button" class="ctx-meter${tone}" data-action="context-meter" aria-label="上下文用量 ${percent}%">`,
    '<svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">',
    `<circle class="ctx-ring-track" cx="10" cy="10" r="${radius}" fill="none" stroke="currentColor" stroke-width="2.4" />`,
    `<circle class="ctx-ring-fill" cx="10" cy="10" r="${radius}" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${offset.toFixed(2)}" transform="rotate(-90 10 10)" />`,
    '</svg>',
    `<span class="ctx-percent">${percent}%</span>`,
    '</button>',
  ].join('')
}

/**
 * 上下文用量面板内容（底部弹层内嵌）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function contextSheetHtml(state) {
  const context = sessionContext(state)
  if (context === null) return '<div class="ctx-empty">暂无上下文数据</div>'
  const percent = Math.max(0, Math.min(100, Math.round(Number(context.percent) || 0)))
  const used = Number(context.projectedTokens ?? context.pressureTokens ?? context.usedTokens)
  const windowSize = Number(context.contextWindow)
  const hasWindow = Number.isFinite(windowSize) && windowSize > 0
  const breakdown = context.breakdown !== null && typeof context.breakdown === 'object' ? context.breakdown : null
  const systemTokens = Number(breakdown?.systemTokens)
  const toolsTokens = Number(breakdown?.toolsTokens)
  const messageTokens = Number(breakdown?.messageTokens)
  const total = [systemTokens, toolsTokens, messageTokens].filter((value) => Number.isFinite(value) && value > 0).reduce((sum, value) => sum + value, 0)
  // 长条轨道 = 上下文容量（100%）；彩色段总和 = 当前用量 percent（与桌面端一致），
  // 按 breakdown 构成比例分配（breakdown 是启发式，可能小于 usedTokens）。
  let bar
  if (total > 0) {
    const widthOf = (value) => Math.min(100, Math.max(0, (percent * (Number(value) || 0)) / total)).toFixed(2)
    bar = [
      '<div class="ctx-bar" aria-hidden="true">',
      `<span class="ctx-bar-seg is-system" style="width:${widthOf(systemTokens)}%"></span>`,
      `<span class="ctx-bar-seg is-tools" style="width:${widthOf(toolsTokens)}%"></span>`,
      `<span class="ctx-bar-seg is-messages" style="width:${widthOf(messageTokens)}%"></span>`,
      '</div>',
    ].join('')
  } else {
    bar = [
      '<div class="ctx-bar" aria-hidden="true">',
      `<span class="ctx-bar-seg is-accent" style="width:${percent}%"></span>`,
      '</div>',
    ].join('')
  }
  const rows = []
  const row = (label, value, tone) => {
    if (!Number.isFinite(value) || value < 0) return
    rows.push(`<div class="ctx-row"><span class="ctx-dot ${tone}"></span><span class="ctx-row-label">${label}</span><span class="ctx-row-value">~${fmtTokens(value)}</span></div>`)
  }
  row('系统提示词', systemTokens, 'is-system')
  row('工具', toolsTokens, 'is-tools')
  row('对话', messageTokens, 'is-messages')
  return [
    '<div class="ctx-sheet-body">',
    '<div class="ctx-headline"><span class="ctx-headline-label">上下文已用</span><span class="ctx-headline-percent">' + percent + '%</span></div>',
    `<div class="ctx-figures-row"><span class="ctx-figures">~${fmtTokens(used)} / ${hasWindow ? fmtTokens(windowSize) : '—'}</span>${hasWindow ? `<span class="ctx-capacity">上限 ${fmtTokens(windowSize)}</span>` : ''}</div>`,
    bar,
    rows.length > 0 ? `<div class="ctx-rows">${rows.join('')}</div>` : '',
    '<div class="ctx-note">估算值</div>',
    '</div>',
  ].join('')
}

/**
 * 对话页头部。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function sessionHeaderHtml(state) {
  const session = state.session
  const title = session?.title ?? (state.sessionSummary?.title ?? '新会话')
  const status = statusInfo(session?.status ?? state.sessionSummary?.status ?? 'idle')
  const subagent = isSubagentSession(session ?? state.sessionSummary)
  const subParts = [
    subagent ? '子代理' : '',
    workspaceTitle(state, session?.workspaceId ?? state.sessionSummary?.workspaceId ?? null),
    modelLabel(session?.model ?? state.sessionSummary?.model, state),
    status.label,
  ].filter((part) => typeof part === 'string' && part !== '')
  return [
    '<header class="topbar topbar-session">',
    '<button type="button" class="icon-btn back-btn" data-action="back" aria-label="返回">←</button>',
    '<div class="topbar-main">',
    `<h1 class="topbar-title" id="session-title">${esc(title)}</h1>`,
    `<div class="topbar-sub" id="session-sub">${esc(subParts.join(' · '))}</div>`,
    '</div>',
    `<span class="ctx-meter-slot" id="context-meter-slot">${contextMeterHtml(state)}</span>`,
    '<button type="button" class="icon-btn" data-action="session-menu" aria-label="会话操作">⋯</button>',
    '</header>',
  ].join('')
}

/**
 * 只读会话底部提示（替代 composer）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function readonlyNoteHtml(state) {
  const session = state.session ?? state.sessionSummary
  const parentId = typeof session?.parentSessionId === 'string' && session.parentSessionId !== '' ? session.parentSessionId : ''
  let parentHtml = ''
  if (parentId !== '') {
    const parent = Array.isArray(state.sessions) ? state.sessions.find((entry) => entry.id === parentId) : undefined
    const label = typeof parent?.title === 'string' && parent.title !== '' ? `回到父会话：${parent.title}` : '回到父会话'
    parentHtml = `<a class="readonly-parent" href="#/session/${encodeURIComponent(parentId)}">${esc(label)}</a>`
  }
  return `<footer class="readonly-note" id="readonly-note"><span>子代理会话，只能查看</span>${parentHtml}</footer>`
}

/**
 * 最新消息位置的运行状态指示（处理中 spinner / 等待审批 / 等待回答）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function runningIndicatorHtml(state) {
  const session = state.session ?? state.sessionSummary
  const status = session?.status ?? 'idle'
  if (status === 'running') {
    return [
      '<div class="running-indicator" id="running-indicator" role="status" aria-live="polite">',
      '<span class="running-spinner" aria-hidden="true"></span>',
      '<span class="running-label">正在处理…</span>',
      '</div>',
    ].join('')
  }
  if (status === 'waiting_approval' || status === 'waiting_question') {
    const label = status === 'waiting_approval' ? '等待审批' : '等待回答'
    return [
      '<div class="running-indicator is-waiting" id="running-indicator" role="status">',
      '<span class="running-wait-dot" aria-hidden="true"></span>',
      `<span class="running-label">${label}</span>`,
      '</div>',
    ].join('')
  }
  return ''
}

/**
 * 整页对话视图（消息与卡片随后由 app.js 填充）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function sessionPage(state) {
  const readonly = isReadOnlySession(state.session ?? state.sessionSummary)
  return [
    '<div class="page page-session">',
    sessionHeaderHtml(state),
    offlineBarHtml(state),
    '<main class="doc-scroll" id="doc-scroll">',
    '<div class="doc-inner" id="doc-inner">',
    '<div class="load-earlier-slot" id="load-earlier-slot"></div>',
    `<div class="messages" id="messages">${messagesHtml(state)}</div>`,
    `<div class="running-indicator-slot" id="running-indicator-slot">${runningIndicatorHtml(state)}</div>`,
    `<div class="pending-slot" id="pending-slot">${pendingHtml(state)}</div>`,
    '<div class="doc-end"></div>',
    '</div>',
    '</main>',
    '<button type="button" class="jump-bottom" id="jump-bottom" data-action="jump-bottom" aria-label="回到底部" hidden>回到底部</button>',
    readonly ? readonlyNoteHtml(state) : composerHtml(state),
    '</div>',
  ].join('')
}

/**
 * 空/加载/错误态（消息区用）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
function messagesPlaceholderHtml(state) {
  if (state.sessionLoading === true || state.itemsLoading === true) {
    return '<div class="doc-loading"><span class="spinner" aria-hidden="true"></span>加载中…</div>'
  }
  if (state.messagesError) {
    return `<div class="doc-loading is-error"><span>${esc(state.messagesError)}</span><button type="button" class="link-btn" data-action="retry-messages">重试</button></div>`
  }
  return '<div class="doc-empty">还没有消息</div>'
}

/**
 * 历史消息 HTML（带时间分隔，同一轮的「工具活动」消息会聚合成一个可折叠组）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function messagesHtml(state) {
  const items = Array.isArray(state.items) ? state.items : []
  if (items.length === 0) return messagesPlaceholderHtml(state)
  /** @type {string[]} */
  const parts = []
  let lastAt = 0
  let index = 0
  while (index < items.length) {
    const item = items[index]
    // 连续的「只有思考/工具」assistant 消息聚合成一个工具活动组（桌面端同款观感）。
    if (isToolActivityItem(item)) {
      const run = []
      while (index < items.length && isToolActivityItem(items[index])) {
        run.push(items[index])
        index += 1
      }
      if (lastAt === 0 || (Number(run[0].at) - lastAt > 10 * 60 * 1000)) {
        parts.push(`<div class="time-sep"><span>${esc(fmtTime(run[0].at))}</span></div>`)
      }
      lastAt = Number(run[run.length - 1].at) || lastAt
      parts.push(toolRunArticleHtml(run, state))
      continue
    }
    if (lastAt === 0 || (Number(item.at) - lastAt > 10 * 60 * 1000)) {
      parts.push(`<div class="time-sep"><span>${esc(fmtTime(item.at))}</span></div>`)
    }
    lastAt = Number(item.at) || lastAt
    parts.push(messageHtml(item, state))
    index += 1
  }
  return parts.join('')
}

/**
 * 是否只含思考/工具/notice 的 assistant 消息（可以并入工具活动组）。
 * @param {Record<string, any>} item MessageItem
 * @returns {boolean} 是否活动消息
 */
export function isToolActivityItem(item) {
  if (item === null || typeof item !== 'object' || item.role !== 'assistant') return false
  const blocks = Array.isArray(item.blocks) ? item.blocks : []
  if (blocks.length === 0) return false
  let tools = 0
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') return false
    if (block.type === 'tool') tools += 1
    else if (block.type !== 'reasoning' && block.type !== 'notice') return false
  }
  return tools > 0
}

/**
 * 一组工具的中文摘要（如「执行了命令，共 3 个工具」）。
 * @param {Array<Record<string, any>>} tools tool block 列表
 * @returns {string} 摘要文案
 */
export function toolGroupTitleText(tools) {
  const list = Array.isArray(tools) ? tools : []
  const count = list.length
  if (count === 0) return '工具调用'
  const verbs = []
  for (const tool of list) {
    const verb = toolVerbOf(tool)
    if (!verbs.includes(verb)) verbs.push(verb)
  }
  let phrase
  if (verbs.length === 1) phrase = verbs[0]
  else if (verbs.length === 2) phrase = `${verbs[0]}、${verbs[1]}`
  else phrase = `${verbs[0]}等 ${verbs.length} 类操作`
  const failures = list.filter((tool) => tool.status === 'error' || tool.status === 'denied').length
  return `${phrase}，共 ${count} 个工具${failures > 0 ? ` · ${failures} 个失败` : ''}`
}

/**
 * 单个工具的中文动作词。
 * @param {Record<string, any>} tool tool block
 * @returns {string} 动作词
 */
function toolVerbOf(tool) {
  const name = String(tool?.name ?? '').toLowerCase()
  const summary = String(tool?.summary ?? '').toLowerCase()
  const haystack = `${name} ${summary}`
  if (/(pwsh|powershell|bash|shell|terminal|command|exec|cmd|\brun\b)/.test(haystack)) return '执行了命令'
  if (/(write|edit|patch|replace|apply_patch|create_file|insert)/.test(haystack)) return '编辑了文件'
  if (/(read|view|cat|open|file_read|read_file)/.test(haystack)) return '读取了文件'
  if (/(grep|glob|rg|ripgrep|search|find)/.test(haystack)) return '搜索了文件'
  if (/(web_search|web_fetch|fetch|http|browse)/.test(haystack)) return '检索了网络'
  if (/(agent|message|send_message|wait_agent)/.test(haystack)) return '调用了 Agent'
  return '调用了工具'
}

/**
 * 工具块折叠组（消息内部相邻 tool 块使用）。
 * @param {Array<Record<string, any>>} tools tool blocks
 * @param {string} key 折叠状态存储键
 * @param {State} state 状态
 * @returns {string} HTML
 */
function toolGroupHtml(tools, key, state) {
  const open = state.toolGroupOpen instanceof Map && state.toolGroupOpen.get(key) === true
  return [
    `<details class="tool-group" data-group-key="${esc(key)}"${open ? ' open' : ''}>`,
    `<summary><span class="tool-group-caret" aria-hidden="true"></span><span class="tool-group-title">${esc(toolGroupTitleText(tools))}</span></summary>`,
    `<div class="tool-group-body">${tools.map((tool) => toolHtml(tool)).join('')}</div>`,
    '</details>',
  ].join('')
}

/**
 * 工具活动组（连续多条活动 assistant 消息聚合成一行，展开看具体工具）。
 * @param {Array<Record<string, any>>} items 活动消息
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function toolRunArticleHtml(items, state) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return ''
  const first = list[0]
  const last = list[list.length - 1]
  const key = `run:${first.id}`
  const open = state.toolGroupOpen instanceof Map && state.toolGroupOpen.get(key) === true
  const tools = collectTools(list)
  const streaming = list.some((item) => item.status === 'streaming')
  const classes = ['msg', 'msg-assistant', 'tool-run']
  if (streaming) classes.push('is-streaming')
  return [
    `<article class="${classes.join(' ')}" id="run-${esc(first.id)}" data-run-first="${esc(first.id)}" data-run-last="${esc(last.id)}">`,
    `<details class="tool-group tool-run-group" data-group-key="${esc(key)}"${open ? ' open' : ''}>`,
    `<summary><span class="tool-group-caret" aria-hidden="true"></span><span class="tool-group-title" data-run-title>${esc(toolGroupTitleText(tools))}${streaming ? ' · 进行中' : ''}</span></summary>`,
    `<div class="tool-group-body" data-run-body>${list.map((item) => toolRunSegmentHtml(item, state)).join('')}</div>`,
    '</details>',
    '</article>',
  ].join('')
}

/**
 * 工具活动组里单条消息的内容（流式增量时替换这一段）。
 * @param {Record<string, any>} item MessageItem
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function toolRunSegmentHtml(item, state) {
  const blocks = Array.isArray(item.blocks) ? item.blocks : []
  const parts = []
  blocks.forEach((block, index) => {
    if (block === null || typeof block !== 'object') return
    if (block.type === 'tool') {
      parts.push(toolHtml(block))
      return
    }
    parts.push(blockHtml(block, item, state, index, blocks))
  })
  if (item.status === 'cancelled') parts.push('<div class="msg-meta">已中断</div>')
  else if (item.status !== 'streaming') {
    const meta = metaHtml(item)
    if (meta !== '') parts.push(meta)
  }
  return `<div class="tool-run-item" data-run-item="${esc(item.id)}">${parts.join('')}</div>`
}

/**
 * 从活动消息里收集全部 tool blocks。
 * @param {Array<Record<string, any>>} items 活动消息
 * @returns {Array<Record<string, any>>} tool blocks
 */
export function collectTools(items) {
  const tools = []
  for (const item of Array.isArray(items) ? items : []) {
    for (const block of Array.isArray(item?.blocks) ? item.blocks : []) {
      if (block !== null && typeof block === 'object' && block.type === 'tool') tools.push(block)
    }
  }
  return tools
}

/**
 * 加载更早消息的按钮/提示。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function loadEarlierHtml(state) {
  if (state.itemsHasMore !== true) return ''
  if (state.loadingEarlier === true) return '<div class="load-earlier"><span class="spinner" aria-hidden="true"></span>加载更早的消息…</div>'
  return '<button type="button" class="load-earlier" data-action="load-earlier">加载更早的消息</button>'
}

/**
 * 消息外层 class。
 * @param {Record<string, any>} item MessageItem
 * @returns {string} class 名
 */
export function messageClass(item) {
  const status = item.status ?? 'complete'
  const classes = ['msg', `msg-${item.role}`]
  if (item.local === true) classes.push('is-local')
  if (status === 'streaming') classes.push('is-streaming')
  if (status === 'error') classes.push('is-error')
  if (status === 'cancelled') classes.push('is-cancelled')
  return classes.join(' ')
}

/**
 * 消息外层。
 * @param {Record<string, any>} item MessageItem
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function messageHtml(item, state) {
  return `<article class="${messageClass(item)}" id="msg-${esc(item.id)}" data-msg-id="${esc(item.id)}">${messageInnerHtml(item, state)}</article>`
}

/**
 * 消息内部 HTML（流式更新时只替换这里）。
 * @param {Record<string, any>} item MessageItem
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function messageInnerHtml(item, state) {
  if (item.role === 'system') return systemMessageInnerHtml(item, state)
  const status = item.status ?? 'complete'
  const blocks = Array.isArray(item.blocks) ? item.blocks : []
  /** @type {string[]} */
  const parts = []
  if (item.role === 'user') parts.push('<div class="msg-label">你</div>')
  // 相邻 tool 块聚合成一个折叠组（同一轮里的工具调用可以一键收起）。
  let index = 0
  let groupIndex = 0
  while (index < blocks.length) {
    const block = blocks[index]
    if (block !== null && typeof block === 'object' && block.type === 'tool') {
      /** @type {Array<Record<string, any>>} */
      const tools = []
      while (index < blocks.length && blocks[index] !== null && typeof blocks[index] === 'object' && blocks[index].type === 'tool') {
        tools.push(blocks[index])
        index += 1
      }
      if (tools.length >= 2) parts.push(toolGroupHtml(tools, `${item.id}:tools:${groupIndex}`, state))
      else parts.push(toolHtml(tools[0]))
      groupIndex += 1
      continue
    }
    parts.push(blockHtml(block, item, state, index, blocks))
    index += 1
  }
  if (status === 'cancelled') parts.push('<div class="msg-meta">已中断</div>')
  else if (status === 'error' && item.local === true) {
    parts.push(`<div class="msg-meta is-error">未发送 <button type="button" class="link-btn" data-action="retry-send" data-id="${esc(item.id)}">重试</button></div>`)
  } else if (status !== 'streaming') {
    const meta = metaHtml(item)
    if (meta !== '') parts.push(meta)
  }
  return parts.join('')
}

/**
 * 系统消息（运行时上下文/压缩提示等）默认收敛成一行，点开再看全文。
 * @param {Record<string, any>} item MessageItem
 * @param {State} state 状态
 * @returns {string} HTML
 */
function systemMessageInnerHtml(item, state) {
  const blocks = Array.isArray(item.blocks) ? item.blocks : []
  /** @type {string[]} */
  const textParts = []
  /** @type {string[]} */
  const others = []
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'notice' || block.type === 'text') {
      const text = String(block.text ?? '').trim()
      if (text !== '') textParts.push(text)
    } else {
      const html = blockHtml(block, item, state, 0, blocks)
      if (html !== '') others.push(html)
    }
  }
  const text = textParts.join('\n\n')
  if (text === '' && others.length === 0) return ''
  const firstLine = text.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? '系统消息'
  const summary = firstLine.length > 110 ? `${firstLine.slice(0, 110)}…` : firstLine
  return [
    '<details class="sys-msg">',
    `<summary><span class="sys-tag">系统</span><span class="sys-summary">${esc(summary)}</span></summary>`,
    '<div class="sys-body">',
    text === '' ? '' : `<div class="md">${renderMarkdown(text)}</div>`,
    others.join(''),
    '</div>',
    '</details>',
  ].join('')
}

/**
 * 助手消息尾部的元信息。
 * @param {Record<string, any>} item MessageItem
 * @returns {string} HTML
 */
function metaHtml(item) {
  if (item.role !== 'assistant' || item.meta === null || typeof item.meta !== 'object') return ''
  /** @type {string[]} */
  const parts = []
  if (item.meta.durationMs) parts.push(fmtDuration(item.meta.durationMs))
  if (item.meta.tokensOut) parts.push(`${item.meta.tokensOut} tokens`)
  if (parts.length === 0) return ''
  return `<div class="msg-meta">${esc(parts.join(' · '))}</div>`
}

/**
 * 单个 block。
 * @param {Record<string, any>} block Block
 * @param {Record<string, any>} item 所属消息
 * @param {State} state 状态
 * @param {number} index 序号
 * @param {Record<string, any>[]} blocks 全部 blocks
 * @returns {string} HTML
 */
function blockHtml(block, item, state, index, blocks) {
  if (block === null || typeof block !== 'object') return ''
  switch (block.type) {
    case 'text': {
      const text = String(block.text ?? '')
      if (item.status === 'streaming' && index === blocks.length - 1) {
        return `<div class="md">${renderStreamingText(text)}</div>`
      }
      return `<div class="md">${renderMarkdown(text)}</div>`
    }
    case 'reasoning': {
      const running = item.status === 'streaming' && index === blocks.length - 1
      const duration = block.durationMs ? fmtDuration(block.durationMs) : ''
      return [
        '<details class="reasoning">',
        `<summary><span class="reasoning-title">${running ? '思考中' : '思考'}</span>${duration === '' ? '' : `<span class="reasoning-time">${esc(duration)}</span>`}</summary>`,
        `<div class="reasoning-body md">${renderMarkdown(String(block.text ?? ''))}</div>`,
        '</details>',
      ].join('')
    }
    case 'tool': return toolHtml(block)
    case 'image': return imageBlockHtml(block, state)
    case 'file': return fileBlockHtml(block, state)
    case 'notice': {
      const level = block.level === 'warn' ? 'warn' : block.level === 'error' ? 'error' : 'info'
      return `<div class="notice notice-${level}">${esc(block.text ?? '')}</div>`
    }
    default: {
      if (typeof block.text === 'string' && block.text !== '') return `<div class="notice notice-info">${esc(block.text)}</div>`
      return ''
    }
  }
}

/**
 * 工具调用折叠卡。
 * @param {Record<string, any>} block 工具 block
 * @returns {string} HTML
 */
function toolHtml(block) {
  const info = toolStatusInfo(block.status)
  const name = String(block.name ?? '工具')
  const rawSummary = String(block.summary ?? '')
  const summary = rawSummary.startsWith(`${name}:`)
    ? rawSummary.slice(name.length + 1).trim()
    : (rawSummary !== '' ? rawSummary : String(block.title ?? ''))
  /** @type {string[]} */
  const fields = []
  if (typeof block.input === 'string' && block.input !== '') {
    fields.push(`<div class="tool-field"><div class="tool-field-label">参数</div><pre>${esc(block.input)}</pre></div>`)
  }
  if (typeof block.output === 'string' && block.output !== '') {
    fields.push(`<div class="tool-field"><div class="tool-field-label">输出</div><pre>${esc(block.output)}</pre></div>`)
  }
  const truncated = block.truncated === true ? '<div class="tool-truncated">输出已截断</div>' : ''
  return [
    `<details class="tool tool-${info.tone}">`,
    `<summary><span class="tool-mark">${esc(info.mark)}</span><span class="tool-name">${esc(block.name ?? '工具')}</span>`,
    `<span class="tool-summary">${esc(summary)}</span></summary>`,
    '<div class="tool-body">',
    fields.join(''),
    truncated,
    '</div>',
    '</details>',
  ].join('')
}

/**
 * 图片 block。
 * @param {Record<string, any>} block 图片 block
 * @param {State} state 状态
 * @returns {string} HTML
 */
function imageBlockHtml(block, state) {
  const attachment = block.attachment ?? {}
  const url = state.api?.fileUrl(attachment.url ?? '') ?? attachment.url ?? ''
  const name = attachment.name ?? '图片'
  if (url === '') return ''
  return `<figure class="msg-image">
    <img src="${esc(url)}" alt="${esc(name)}" loading="lazy" decoding="async" data-action="open-image" data-url="${esc(url)}" data-name="${esc(name)}">
  </figure>`
}

/**
 * 文件 block。
 * @param {Record<string, any>} block 文件 block
 * @param {State} state 状态
 * @returns {string} HTML
 */
function fileBlockHtml(block, state) {
  const attachment = block.attachment ?? {}
  const url = state.api?.fileUrl(attachment.url ?? '') ?? attachment.url ?? ''
  const name = attachment.name ?? '文件'
  const meta = [attachment.mime, fmtBytes(attachment.size)].filter((part) => typeof part === 'string' && part !== '').join(' · ')
  const size = Number(attachment.size)
  return `<button type="button" class="file-card" data-action="preview-file" data-url="${esc(url)}" data-name="${esc(name)}" data-mime="${esc(attachment.mime ?? '')}" data-size="${Number.isFinite(size) && size > 0 ? String(size) : ''}">
    <span class="file-icon" aria-hidden="true">件</span>
    <span class="file-main"><span class="file-name">${esc(name)}</span><span class="file-meta">${esc(meta)}</span></span>
  </button>`
}

/**
 * 审批卡。
 * @param {Record<string, any>} approval ApprovalRequest
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function approvalCardHtml(approval, state) {
  const features = state.features ?? {}
  const mode = state.approvalMode ?? 'auto'
  const supported = features.approvals !== false && mode !== 'never' && approval.canAnswer !== false
  const expired = typeof approval.expiresAt === 'number' && approval.expiresAt > 0 && approval.expiresAt < Date.now()
  const options = Array.isArray(approval.options) ? approval.options : []
  /** @type {string[]} */
  const buttons = []
  if (supported && !expired) {
    for (const option of options) {
      const kind = option.kind === 'deny' ? 'btn-danger' : option.remember === true ? 'btn-secondary' : 'btn-primary'
      buttons.push(`<button type="button" class="btn ${kind}" data-action="approval-decision" data-id="${esc(approval.id)}" data-decision="${esc(option.id)}">${esc(option.label ?? option.id)}</button>`)
    }
  }
  /** @type {string[]} */
  const details = []
  const args = approval.details?.args
  if (args !== undefined && args !== null) {
    details.push(`<details class="card-details"><summary>详情</summary><pre>${esc(JSON.stringify(args, null, 2))}</pre></details>`)
  }
  const hint = supported
    ? (expired ? '已过期' : '')
    : mode === 'never'
      ? '审批接管已关闭，需要在电脑上处理'
      : '需要在电脑上处理'
  return [
    `<section class="card card-approval" data-approval-id="${esc(approval.id)}">`,
    `<div class="card-head"><span class="card-tag tag-warn">审批</span><time>${esc(fmtTime(approval.createdAt))}</time></div>`,
    `<h3 class="card-title">${esc(approval.title ?? '需要确认')}</h3>`,
    approval.toolName
      ? `<div class="card-tool"><span class="card-mono">${esc(approval.toolName)}</span>${approval.description ? `<span class="card-desc">${esc(approval.description)}</span>` : ''}</div>`
      : (approval.description ? `<div class="card-desc">${esc(approval.description)}</div>` : ''),
    details.join(''),
    buttons.length > 0 ? `<div class="card-actions">${buttons.join('')}</div>` : '',
    hint === '' ? '' : `<div class="card-hint">${esc(hint)}</div>`,
    '<div class="card-state" data-card-state></div>',
    '</section>',
  ].join('')
}

/**
 * 问答卡。
 * @param {Record<string, any>} question QuestionRequest
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function questionCardHtml(question, state) {
  const features = state.features ?? {}
  const supported = features.questions !== false
  const questions = Array.isArray(question.questions) ? question.questions : []
  const selections = state.questionSelections ?? {}
  /** @type {string[]} */
  const blocks = questions.map((entry) => {
    const key = `${question.id}:${entry.id}`
    const selected = Array.isArray(selections[key]) ? selections[key] : []
    const options = Array.isArray(entry.options) ? entry.options : []
    /** @type {string[]} */
    const optionButtons = options.map((option) => {
      const isSelected = selected.includes(option.id)
      return `<button type="button" class="q-option${isSelected ? ' is-selected' : ''}" data-action="question-option" data-answer-id="${esc(question.id)}" data-question-id="${esc(entry.id)}" data-option-id="${esc(option.id)}" data-multi="${entry.multiSelect === true ? '1' : '0'}">${esc(option.label ?? option.id)}</button>`
    })
    const custom = state.questionCustoms?.[key] ?? ''
    return [
      `<div class="question-block" data-question-key="${esc(key)}">`,
      entry.header ? `<div class="q-header">${esc(entry.header)}</div>` : '',
      `<div class="q-text">${esc(entry.question ?? '')}</div>`,
      optionButtons.length > 0 ? `<div class="q-options">${optionButtons.join('')}</div>` : '',
      entry.allowCustom === true
        ? `<input type="text" class="q-custom" data-action="question-custom" data-answer-id="${esc(question.id)}" data-question-id="${esc(entry.id)}" placeholder="其他（可输入）" value="${esc(custom)}" autocomplete="off">`
        : '',
      '</div>',
    ].join('')
  })
  return [
    `<section class="card card-question" data-question-id="${esc(question.id)}">`,
    `<div class="card-head"><span class="card-tag tag-accent">问答</span><time>${esc(fmtTime(question.createdAt))}</time></div>`,
    blocks.join(''),
    supported ? `<div class="card-actions"><button type="button" class="btn btn-primary" data-action="question-submit" data-id="${esc(question.id)}">提交</button></div>` : '',
    supported ? '' : '<div class="card-hint">需要在电脑上回答</div>',
    '<div class="card-state" data-card-state></div>',
    '</section>',
  ].join('')
}

/**
 * 待处理卡片（审批 + 问答）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function pendingHtml(state) {
  const approvals = Array.isArray(state.pendingApprovals) ? state.pendingApprovals : []
  const questions = Array.isArray(state.pendingQuestions) ? state.pendingQuestions : []
  if (approvals.length === 0 && questions.length === 0) return ''
  return [
    '<div class="pending-head">需要你处理</div>',
    approvals.map((approval) => approvalCardHtml(approval, state)).join(''),
    questions.map((question) => questionCardHtml(question, state)).join(''),
  ].join('')
}

/**
 * 输入区。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function composerHtml(state) {
  const readonly = isReadOnlySession(state.session ?? state.sessionSummary)
  // 入口始终渲染，由 app.js 按 features.composer/只读/不可用状态隐藏（避免 server 信息晚到时按钮缺失）。
  const showTools = readonly === false
  return [
    '<footer class="composer" id="composer">',
    `<div class="attach-strip slot" id="attach-strip">${attachStripHtmlContent(state)}</div>`,
    '<div class="composer-box">',
    '<div class="composer-side">',
    showTools
      ? `<button type="button" class="icon-btn composer-tools-btn" data-action="composer-tools" aria-label="指令与技能">${COMPOSER_TOOLS_ICON}</button>`
      : '',
    '<button type="button" class="icon-btn attach-btn" data-action="attach" aria-label="添加附件">＋</button>',
    '</div>',
    `<textarea id="composer-input" class="composer-input" rows="1" placeholder="发消息" enterkeyhint="send" autocomplete="off" autocapitalize="sentences" spellcheck="false"></textarea>`,
    '<button type="button" class="stop-btn" id="stop-btn" data-action="stop" aria-label="停止" hidden>■</button>',
    '<button type="button" class="send-btn" id="send-btn" data-action="send">发送</button>',
    '</div>',
    '<div class="composer-meta" id="composer-meta"></div>',
    '</footer>',
  ].join('')
}

/**
 * 附件条内部（composer 内嵌用）。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function attachStripHtmlContent(state) {
  const attachments = Array.isArray(state.attachments) ? state.attachments : []
  const uploads = Array.isArray(state.uploading) ? state.uploading : []
  if (attachments.length === 0 && uploads.length === 0) return ''
  /** @type {string[]} */
  const parts = []
  attachments.forEach((attachment, index) => {
    const thumb = attachment.kind === 'image' && attachment.previewUrl
      ? `<img src="${esc(attachment.previewUrl)}" alt="">`
      : `<span class="chip-icon">${attachment.kind === 'image' ? '图' : '件'}</span>`
    parts.push(`<span class="chip" title="${esc(attachment.name ?? '')}">${thumb}<span class="chip-name">${esc(attachment.localName ?? attachment.name ?? '附件')}</span><button type="button" class="chip-remove" data-action="remove-attachment" data-index="${index}" aria-label="移除">×</button></span>`)
  })
  uploads.forEach((upload) => {
    parts.push(`<span class="chip chip-upload"><span class="chip-name">上传 ${upload.percent}%</span></span>`)
  })
  return parts.join('')
}

/**
 * 输入区状态文案。
 * @param {State} state 状态
 * @returns {string} 文案
 */
export function composerMetaText(state) {
  if (state.connection !== 'connected') {
    return state.restOk === true ? '实时连接断开，正在重连' : '未连接，发送前会先尝试重连'
  }
  const session = state.session
  if (session === null || session === undefined) return ''
  if (session.status === 'running') {
    const queued = Array.isArray(session.queue) ? session.queue.length : 0
    return queued > 0 ? `运行中 · ${queued} 条排队` : '运行中'
  }
  if (session.status === 'waiting_approval') return '等待审批'
  if (session.status === 'waiting_question') return '等待回答'
  return ''
}

/**
 * 连接页。
 * @param {State} state 状态
 * @returns {string} HTML
 */
export function connectPage(state) {
  const current = state.server
  return [
    '<div class="page page-connect">',
    '<header class="topbar">',
    '<button type="button" class="icon-btn back-btn" data-action="back" aria-label="返回">←</button>',
    '<div class="topbar-main"><h1 class="topbar-title">连接电脑</h1></div>',
    '</header>',
    '<main class="connect-scroll">',
    '<div class="connect-form">',
    `<label class="field"><span class="field-label">服务器地址</span><input type="url" id="connect-url" class="field-input" placeholder="http://192.168.1.5:8765" value="${esc(current?.baseUrl ?? state.pairingAddress ?? '')}" autocomplete="off" spellcheck="false"></label>`,
    '<label class="field"><span class="field-label">令牌</span><input type="password" id="connect-token" class="field-input" placeholder="面板上复制的令牌" autocomplete="off" spellcheck="false"></label>',
    '<button type="button" class="btn btn-primary btn-block" data-action="connect-submit">连接</button>',
    `<div class="connect-error" id="connect-error">${esc(state.connectError ?? '')}</div>`,
    state.native ? '<button type="button" class="btn btn-secondary btn-block" data-action="connect-scan">扫码配对</button>' : '',
    '<details class="connect-help"><summary>粘贴配对链接</summary>',
    '<textarea id="pairing-link" class="field-input field-textarea" rows="3" placeholder="dshremote://pair?v=1&u=...&t=...&n=..." spellcheck="false"></textarea>',
    '<button type="button" class="btn btn-secondary btn-block" data-action="pairing-link-apply">解析并填入</button>',
    '</details>',
    current ? `<div class="connect-current">已连接 ${esc(current.hostName ?? '')} · 网关 v${esc(current.version ?? '')}</div>` : '',
    '<p class="connect-note">地址和令牌在电脑 DSH 的「手机访问」面板里。</p>',
    '</div>',
    '</main>',
    '</div>',
  ].join('')
}
