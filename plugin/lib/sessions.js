/**
 * Protocol-facing Session composition: list snapshot, detail object, message
 * pages and the model catalog.
 *
 * All Host reads are funneled through `lib/bridge.js`; everything exposed here
 * already has the PROTOCOL §2/§6 shape so the HTTP layer only serializes.
 * @module dsh-remote/sessions
 */
import path from 'node:path'
import { foldTranscript, guessMime, textOfContent, truncateText } from './transcript.js'
import { GatewayError } from './errors.js'

/** Localized first-party slash commands exposed to the phone composer. */
const FIRST_PARTY_COMMANDS = Object.freeze([
  {
    definitionId: '@deepseek-ai/dsh-command-compact',
    name: 'compact',
    title: '压缩上下文',
    description: '压缩较早的对话，释放上下文空间',
    hint: null,
    needsInput: false,
  },
  {
    definitionId: '@deepseek-ai/dsh-command-goal',
    name: 'goal',
    title: '目标',
    description: '设置或查看长期任务的目标',
    hint: '<目标描述>',
    needsInput: true,
  },
  {
    definitionId: '@deepseek-ai/dsh-plan-mode',
    name: 'plan',
    title: '计划',
    description: '切换计划模式：先规划再执行',
    hint: '<计划>',
    needsInput: true,
  },
  {
    definitionId: '@deepseek-ai/dsh-command-feedback',
    name: 'feedback',
    title: '反馈',
    description: '提交对本次会话的反馈',
    hint: '<反馈内容>',
    needsInput: true,
  },
])

/** Known display data for non-core commands whose source plugin is identified. */
const KNOWN_COMMAND_LOCALIZATIONS = Object.freeze({
  // FastFollow contributes this command without a `definitionId`; localize by
  // name so the phone shows a readable title instead of the raw command name.
  'computer-use': {
    title: '电脑操作',
    description: '开启或关闭 Computer Use',
    hint: '[off|message]',
    plugin: 'FastFollow',
  },
  '@deepseek-ai/dsh-computer-use': {
    title: '电脑操作',
    description: '开启或关闭 Computer Use',
    hint: '[off|message]',
    plugin: 'FastFollow',
  },
})

/** First-party commands whose UI is a desktop-only popup. */
const HIDDEN_COMMAND_DEFINITION_IDS = new Set([
  '@deepseek-ai/dsh-permission-presets',
  '@deepseek-ai/dsh-session-log-export',
])

/** Command names that only make sense with a desktop popup. */
const HIDDEN_COMMAND_NAMES = new Set(['permission', 'export', 'model'])

/** Desktop ordering of the localized first-party commands. */
const FIRST_PARTY_COMMAND_ORDER = new Map(FIRST_PARTY_COMMANDS.map((entry, index) => [entry.name, index]))

/**
 * Sort key for one composer command: first-party desktop order first, then any
 * other first-party (`command`) rows, and plugin rows last.
 * @param {object} item protocol command item.
 * @returns {number} sort key.
 */
function commandOrderKey(item) {
  const index = FIRST_PARTY_COMMAND_ORDER.get(item.name)
  return index === undefined ? FIRST_PARTY_COMMANDS.length : index
}

/**
 * Whether one command descriptor is a desktop-only popup command.
 * @param {{name?: string, definitionId?: string}} descriptor command descriptor.
 * @returns {boolean} hidden state.
 */
function isHiddenCommand(descriptor) {
  const name = String(descriptor?.name ?? '').toLowerCase()
  const definitionId = String(descriptor?.definitionId ?? '').toLowerCase()
  if (HIDDEN_COMMAND_NAMES.has(name)) return true
  if (HIDDEN_COMMAND_DEFINITION_IDS.has(definitionId)) return true
  return /permission-presets|session-log-export|command-permission|command-export|command-model|dsh-model-switch/.test(definitionId)
}

/**
 * Display label for a third-party command's owning plugin.
 * @param {string} definitionId command definition id (`@scope/pkg/...`).
 * @returns {string} label.
 */
function pluginLabelOf(definitionId) {
  const trimmed = definitionId.replace(/\/+$/, '')
  const slash = trimmed.lastIndexOf('/')
  const base = slash === -1 ? trimmed : trimmed.slice(slash + 1)
  return base === '' ? definitionId : base
}

/**
 * Map one Host command descriptor onto the protocol composer item.
 *
 * Only the four core first-party commands keep `group:'command'`; every other
 * descriptor (non-core first-party contributions such as `computer-use`, and
 * third-party commands) is a plugin command, so the phone's 插件 section is
 * populated. Hidden desktop-popup commands are filtered out.
 * @param {object} descriptor Host descriptor (`{definitionId?, name, description, input?}`).
 * @returns {object | undefined} protocol command item.
 */
function commandItemOf(descriptor) {
  const name = typeof descriptor?.name === 'string' ? descriptor.name : ''
  if (name === '' || isHiddenCommand(descriptor)) return undefined
  const definitionId = typeof descriptor.definitionId === 'string' ? descriptor.definitionId : undefined
  const hint = typeof descriptor?.input?.hint === 'string' && descriptor.input.hint !== '' ? descriptor.input.hint : null
  const attachments = descriptor?.input?.attachments === true
  const core = FIRST_PARTY_COMMANDS.find((entry) => entry.definitionId === definitionId || entry.name === name)
  if (core !== undefined) {
    return {
      name,
      title: core.title,
      description: core.description,
      hint: core.hint,
      needsInput: core.needsInput,
      attachments,
      group: 'command',
      plugin: null,
    }
  }
  const localized = (definitionId === undefined ? undefined : KNOWN_COMMAND_LOCALIZATIONS[definitionId])
    ?? KNOWN_COMMAND_LOCALIZATIONS[name]
  const localizedHint = localized?.hint ?? hint
  return {
    name,
    title: localized?.title ?? name,
    description: localized?.description ?? (typeof descriptor?.description === 'string' ? descriptor.description : ''),
    hint: localizedHint,
    needsInput: localizedHint !== null,
    attachments,
    group: 'plugin',
    plugin: localized?.plugin ?? pluginLabelOf(definitionId ?? name),
  }
}

/**
 * Static first-party catalog used while a session has no live Agent.
 * @returns {object[]} protocol command items.
 */
function staticFirstPartyCommands() {
  return FIRST_PARTY_COMMANDS.map((entry) => ({
    name: entry.name,
    title: entry.title,
    description: entry.description,
    hint: entry.hint,
    needsInput: entry.needsInput,
    attachments: false,
    group: 'command',
    plugin: null,
  }))
}

/**
 * Read one finite number from an untrusted value.
 * @param {unknown} value candidate.
 * @returns {number | undefined} finite number.
 */
function finiteNumber(value) {
  return Number.isFinite(value) ? value : undefined
}

/**
 * Build the protocol context object from TokenMeter projection values.
 * @param {object | null | undefined} values projection value bag.
 * @returns {object | null} context object or null when no usage is known.
 */
export function contextFromProjectionValues(values) {
  if (values === null || typeof values !== 'object') return null
  const pressure = values.contextPressure
  const breakdown = values.contextBreakdown
  const pressureTokens = finiteNumber(pressure?.pressureTokens)
  const projectedTokens = finiteNumber(pressure?.projectedTokens)
  const contextWindow = finiteNumber(pressure?.contextWindow)
  const usedTokens = projectedTokens ?? pressureTokens
  const model = projectionModel(values.modelSelection)
  return buildContext({ usedTokens, pressureTokens, projectedTokens, contextWindow, breakdown, model })
}

/**
 * Build the protocol context object from the transcript fallback scan.
 * @param {object[]} events transcript events.
 * @param {{provider: string, model: string} | null} [fallbackModel] model from the summary cache.
 * @returns {object | null} context object or null when no usage is known.
 */
export function contextFromEvents(events, fallbackModel) {
  let requestContext
  let usage
  for (const event of events) {
    if (event?.type === 'request/context' && event.data !== null && typeof event.data === 'object') requestContext = event.data
    if (event?.type === 'assistant/message' && event.data?.usage !== null && typeof event.data?.usage === 'object') usage = event.data.usage
  }
  const pressureTokens = usage === undefined
    ? undefined
    : [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens]
      .map(finiteNumber)
      .reduce((total, value) => total + (value ?? 0), 0)
  const contextWindow = finiteNumber(requestContext?.contextWindow)
  const model = typeof requestContext?.provider === 'string' && typeof requestContext?.model === 'string'
    ? { provider: requestContext.provider, model: requestContext.model }
    : fallbackModel ?? undefined
  return buildContext({
    usedTokens: pressureTokens,
    pressureTokens,
    projectedTokens: undefined,
    contextWindow,
    breakdown: undefined,
    model,
  })
}

/**
 * Assemble one protocol context object, omitting unknown members.
 * @param {object} parts context parts.
 * @returns {object | null} context object or null when nothing is known.
 */
function buildContext(parts) {
  const context = {}
  if (parts.usedTokens !== undefined) context.usedTokens = parts.usedTokens
  if (parts.pressureTokens !== undefined) context.pressureTokens = parts.pressureTokens
  if (parts.projectedTokens !== undefined) context.projectedTokens = parts.projectedTokens
  if (parts.contextWindow !== undefined) context.contextWindow = parts.contextWindow
  if (parts.usedTokens !== undefined && parts.contextWindow !== undefined && parts.contextWindow > 0) {
    context.percent = Math.min(100, Math.round((parts.usedTokens / parts.contextWindow) * 100))
  }
  const breakdown = parts.breakdown
  if (
    breakdown !== null && typeof breakdown === 'object'
    && Number.isFinite(breakdown.systemTokens)
    && Number.isFinite(breakdown.toolsTokens)
    && Number.isFinite(breakdown.messageTokens)
  ) {
    context.breakdown = {
      systemTokens: breakdown.systemTokens,
      toolsTokens: breakdown.toolsTokens,
      messageTokens: breakdown.messageTokens,
    }
  }
  if (parts.model !== undefined && typeof parts.model?.provider === 'string' && typeof parts.model?.model === 'string') {
    context.model = { provider: parts.model.provider, model: parts.model.model }
  }
  return Object.keys(context).length === 0 ? null : context
}

/** How long a cold Session preview/title read is reused. */
const PREVIEW_TTL_MS = 30_000

/** Overall budget for enriching a list snapshot with cold previews. */
const PREVIEW_ENRICH_BUDGET_MS = 1600

/** How long the model catalog is reused before re-reading the Host. */
const MODEL_CACHE_MS = 60_000

/** How many tail messages a detail read scans for deliverables. */
const DETAIL_SCAN_MESSAGES = 80

/**
 * Read the `title` projection value in either wire shape.
 * @param {unknown} value projection value.
 * @returns {string | undefined} title text.
 */
function projectionTitle(value) {
  if (typeof value === 'string' && value.trim() !== '') return value
  if (value !== null && typeof value === 'object') {
    const title = Reflect.get(value, 'title')
    if (typeof title === 'string' && title.trim() !== '') return title
  }
  return undefined
}

/**
 * Read one model selection record (`{provider, model, reasoningEffort?}`).
 * @param {unknown} value candidate value.
 * @returns {object | undefined} model selection.
 */
function readSelection(value) {
  if (value === null || typeof value !== 'object') return undefined
  const provider = Reflect.get(value, 'provider')
  const model = Reflect.get(value, 'model')
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  const reasoningEffort = Reflect.get(value, 'reasoningEffort')
  return {
    provider,
    model,
    ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
  }
}

/**
 * Read the `modelSelection` projection value in either wire shape.
 *
 * The Host's wire view is `{ lastUsed, next }` where `next = pending ?? lastUsed`
 * (see `modelSelectionProjectionDefinition` in `@deepseek-ai/dsh-agent`); the
 * durable `model/selection` event itself carries the flat `{provider, model}`.
 * Accept both so the phone shows each Session's own model instead of the
 * default one.
 * @param {unknown} value projection value.
 * @returns {object | undefined} model selection.
 */
export function projectionModel(value) {
  const direct = readSelection(value)
  if (direct !== undefined) return direct
  if (value === null || typeof value !== 'object') return undefined
  const next = readSelection(Reflect.get(value, 'next'))
  if (next !== undefined) return next
  return readSelection(Reflect.get(value, 'lastUsed'))
}

/**
 * Read the last model actually used by one Session from its transcript events.
 *
 * `request/context` carries the provider/model of the request that produced it,
 * so it is a good fallback when the projection cache has no `modelSelection`
 * (very old Sessions). `model/selection` wins because it is an explicit choice.
 * @param {object[]} events transcript events (oldest first).
 * @returns {object | undefined} model selection.
 */
function lastRequestModel(events) {
  if (!Array.isArray(events)) return undefined
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'model/selection') {
      const selection = readSelection(event.data)
      if (selection !== undefined) return selection
    }
    if (event?.type === 'request/context') {
      const selection = readSelection(event.data)
      if (selection !== undefined) return selection
    }
  }
  return undefined
}

/**
 * Whether one Host Session summary is a true subagent child.
 *
 * Classification is origin-only, matching the Host: `origin:'subagent'` is the
 * only marker that makes a Session read-only/subagent-addressed. A seeded child
 * that merely carries `parentSession` (no origin) is an ordinary writable
 * Session on the desktop and here too; `parentSessionId` stays an information
 * field only.
 * @param {object} summary SessionSummary.
 * @returns {boolean} subagent state.
 */
export function isSubagentSummary(summary) {
  if (summary === null || typeof summary !== 'object') return false
  return summary.origin === 'subagent'
}

/**
 * Whether a stored preview carries real content.
 *
 * `blank` comes from the Host's persisted list metadata and can lag behind
 * reality (agent-created Sessions have no human turn but do have messages).
 * A non-empty preview proves the Session has content, so it must not be
 * treated as blank and hidden by the phone's "empty sessions" filter.
 * @param {{preview: string|null} | null | undefined} preview preview row.
 * @returns {boolean} true when the preview text is non-empty.
 */
function hasPreviewContent(preview) {
  return typeof preview?.preview === 'string' && preview.preview.trim() !== ''
}

/**
 * Effective blank flag: Host's blank bit AND no preview content.
 * @param {object} row stored summary row.
 * @param {{preview: string|null} | null | undefined} preview preview row.
 * @returns {boolean} blank state.
 */
function effectiveBlank(row, preview) {
  return row?.blank === true && hasPreviewContent(preview) === false
}

/**
 * Session list/detail/message/page composition.
 */
export class SessionService {
  /**
   * @param {object} options wiring.
   * @param {import('./bridge.js').DshBridge} options.bridge Host bridge.
   * @param {import('./store.js').GatewayStore} options.store gateway state.
   * @param {object} options.interactions interaction registry.
   * @param {() => string} options.token current pairing token.
   * @param {(level: string, message: string) => void} options.logger log sink.
   */
  constructor(options) {
    this.bridge = options.bridge
    this.store = options.store
    this.interactions = options.interactions
    this.token = options.token
    this.log = options.logger
    this.notices = options.notices === 'all' ? 'all' : 'essential'
    /** @type {Map<string, {at: number, value: {preview: string|null, lastRole: string|null, title?: string, model?: object}}>} */
    this.previewCache = new Map()
    /** @type {Map<string, Promise<void>>} in-flight preview reads by session. */
    this.previewReads = new Map()
    this.modelCache = { at: 0, value: null }
    this.headersRefreshedAt = 0
    this.headerRefresh = undefined
    /** @type {Map<string, {seq: number, at: number, value: object[]}>} */
    this.deliverableCache = new Map()
    /** @type {Map<string, object|null>} last computed context usage by session. */
    this.contextCache = new Map()
    /** @type {Map<string, object>} raw TokenMeter projection values by session. */
    this.projectionValues = new Map()
  }

  /**
   * Build one public attachment URL and remember the reference for serving.
   * @param {{kind: 'image'|'file', sessionId: string, ref: object, id: string}} descriptor attachment descriptor.
   * @returns {string} URL with the pairing token.
   */
  attachmentUrl(descriptor) {
    this.store.rememberAttachment(descriptor)
    const token = encodeURIComponent(this.token())
    return `/api/v1/attachments/${encodeURIComponent(descriptor.id)}?sessionId=${encodeURIComponent(descriptor.sessionId)}&token=${token}`
  }

  /**
   * Build one public workspace-file URL.
   * @param {string} sessionId owning session.
   * @param {string} filePath host path.
   * @returns {string} URL with the pairing token.
   */
  fileUrl(sessionId, filePath) {
    const token = encodeURIComponent(this.token())
    return `/api/v1/files?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(filePath)}&token=${token}`
  }

  /**
   * Read one history page, addressing true Host subagents correctly.
   *
   * If a row still lacks its Host origin but the Host rejects the ordinary
   * address with `session/agent-busy` (subagent sessions require the durable
   * parent address), retry once through the subagent address.
   * @param {string} sessionId Session identity.
   * @param {{beforeSeq?: number, maxMessages?: number}} window page window.
   * @param {AbortSignal} signal cancellation.
   * @returns {Promise<object>} Host page.
   */
  async eventsPage(sessionId, window, signal) {
    const address = this.addressOf(sessionId)
    try {
      return await this.bridge.sessionEvents(address, window, signal)
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      const row = this.store.session(sessionId)
      const parentSessionId = typeof row?.parentSessionId === 'string' && row.parentSessionId !== '' ? row.parentSessionId : undefined
      if (address.kind === 'session' && code === 'session/agent-busy' && parentSessionId !== undefined) {
        try {
          return await this.bridge.sessionEvents({ kind: 'subagent', parentSessionId, childSessionId: sessionId, mode: 'unknown' }, window, signal)
        } catch (retryError) {
          throw this.readFailure(sessionId, retryError)
        }
      }
      throw this.readFailure(sessionId, error)
    }
  }

  /**
   * Convert an unreadable child-session history into a protocol 404.
   *
   * Read-only subagent trees can be partially pruned (archived parent, corrupt
   * descriptor); the phone should show "history unavailable", never a 500.
   * @param {string} sessionId Session identity.
   * @param {unknown} error Host failure.
   * @returns {unknown} a 404 GatewayError for child rows, the original error otherwise.
   */
  readFailure(sessionId, error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    const row = this.store.session(sessionId)
    const subagent = row !== undefined && isSubagentSummary(row)
    if (subagent && (code === 'subagent/unauthorized' || code === 'subagent/not-found' || code === 'subagent/catalog-diagnostic' || code === 'session/agent-busy')) {
      return new GatewayError(404, 'not_found', `子代理会话历史暂不可读（${code}）`)
    }
    return error
  }

  /**
   * Resolve the wire address for one session.
   *
   * Subagent children are stored in the parent's durable log and must be
   * addressed with `kind:'subagent'`; ordinary sessions use `kind:'session'`.
   * @param {string} sessionId Session identity.
   * @returns {{kind: string, sessionId?: string, parentSessionId?: string, childSessionId?: string, mode?: string}} wire address.
   */
  addressOf(sessionId) {
    return this.bridge.sessionAddress(this.store.session(sessionId), sessionId)
  }

  /**
   * Fold one event window with the gateway's attachment URL builder.
   * @param {string} sessionId owning session.
   * @param {object[]} events raw events.
   * @param {{partial?: object}} [extra] extra fold inputs.
   * @returns {ReturnType<typeof foldTranscript>} fold result.
   */
  fold(sessionId, events, extra = {}) {
    return foldTranscript(events, {
      sessionId,
      notices: this.notices,
      attachmentUrl: (descriptor) => this.attachmentUrl(descriptor),
      toolView: () => undefined,
      ...(extra.partial === undefined ? {} : { partial: extra.partial }),
    })
  }

  /**
   * Refresh createdAt metadata from `sessionQuery.listSessions` (throttled).
   * @returns {Promise<void>} resolves after the read.
   */
  async refreshHeaders() {
    if (Date.now() - this.headersRefreshedAt < 5000) return
    try {
      const records = await this.bridge.listSessionHeaders(AbortSignal.timeout(30_000))
      for (const record of records) {
        const header = record?.header
        if (header === undefined || typeof header.id !== 'string') continue
        // Subagent children are listed read-only, but they still need their
        // durable parent id and cwd recorded so the list/detail can address them.
        // `header.origin==='subagent'` marks a true Host subagent (needs the
        // subagent address); a seeded/child session may carry `parentSession`
        // without that origin and stays addressable as an ordinary session.
        const parentSessionId = typeof header.parentSession === 'string' && header.parentSession !== '' ? header.parentSession : undefined
        const hostSubagent = header.origin === 'subagent'
        const child = hostSubagent || parentSessionId !== undefined
        this.store.setCreatedAt(header.id, Number(header.createdAt))
        const existing = this.store.session(header.id)
        if (existing === undefined) {
          this.store.upsertSummary({
            sessionId: header.id,
            updatedAt: Number(header.createdAt),
            running: false,
            blank: false,
            ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
            ...(child
              ? {
                ...(hostSubagent ? { origin: 'subagent' } : {}),
                ...(parentSessionId === undefined ? {} : { parentSessionId }),
              }
              : {}),
          })
        } else if (
          child
          && (
            existing.parentSessionId !== parentSessionId
            || (hostSubagent && existing.origin !== 'subagent')
          )
        ) {
          this.store.upsertSummary({
            sessionId: header.id,
            ...(hostSubagent ? { origin: 'subagent' } : {}),
            ...(parentSessionId === undefined ? {} : { parentSessionId }),
            ...(existing.cwd === undefined && header.cwd !== undefined ? { cwd: header.cwd } : {}),
          })
        }
      }
      this.headersRefreshedAt = Date.now()
    } catch (error) {
      // Leave the throttle stamp unset so the next list request retries.
      this.log('warn', `[dsh-remote] session header refresh failed: ${String(error)}`)
    }
  }

  /**
   * Resolve one Session's protocol status.
   * @param {string} sessionId Session identity.
   * @param {object} [row] stored summary row.
   * @returns {'idle'|'running'|'waiting_approval'|'waiting_question'|'error'} status.
   */
  statusOf(sessionId, row = this.store.session(sessionId)) {
    const pending = this.interactions?.pendingFor?.(sessionId)
    if (pending !== undefined && pending.approvals.length > 0) return 'waiting_approval'
    if (pending !== undefined && pending.questions.length > 0) return 'waiting_question'
    if (this.store.errors.has(sessionId)) return 'error'
    if (row?.running === true) return 'running'
    return 'idle'
  }

  /**
   * Resolve one Session's model selection.
   * @param {object} row stored summary row.
   * @param {string} sessionId Session identity.
   * @returns {object | null} model selection.
   */
  modelOf(row, sessionId) {
    // A live `model/selection` event or a rename/switch response is newer than
    // the list-time projection hint, so the transcript cache wins.
    const cached = this.store.transcripts.get(sessionId)?.model
    if (cached !== undefined) return cached
    // Exact projection values fetched for this Session (context reads, detail).
    const exact = projectionModel(this.projectionValues.get(sessionId)?.modelSelection)
    if (exact !== undefined) return exact
    const projected = projectionModel(row?.projections?.values?.modelSelection)
    if (projected !== undefined) return projected
    // Never-used Sessions inherit the deployment default; the picker shows it as
    // the intended selection instead of claiming the Session picked it.
    return this.bridge.defaultModel()
  }

  /**
   * Resolve one Session's title.
   * @param {object} row stored summary row.
   * @param {string} sessionId Session identity.
   * @returns {string} title.
   */
  titleOf(row, sessionId) {
    const cached = this.store.transcripts.get(sessionId)?.title
    if (typeof cached === 'string' && cached !== '') return cached
    const projected = projectionTitle(row?.projections?.values?.title)
    if (projected !== undefined) return projected
    const previewTitle = this.previewCache.get(sessionId)?.value.title
    if (typeof previewTitle === 'string' && previewTitle !== '') return previewTitle
    return '新会话'
  }

  /**
   * Read a cold Session's tail once to fill preview/title/model hints.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after the cache is filled.
   */
  async readPreview(sessionId) {
    const cached = this.previewCache.get(sessionId)
    if (cached !== undefined && Date.now() - cached.at < PREVIEW_TTL_MS) return
    const inFlight = this.previewReads.get(sessionId)
    if (inFlight !== undefined) return await inFlight
    const read = (async () => {
      try {
        const page = await this.eventsPage(sessionId, { maxMessages: 8 }, AbortSignal.timeout(10_000))
        const events = Array.isArray(page?.records) ? page.records.map((record) => record.event) : []
        const folded = this.fold(sessionId, events)
        const value = {
          preview: folded.preview,
          lastRole: folded.lastRole,
          ...(folded.title === undefined ? {} : { title: folded.title }),
          ...(folded.model === undefined ? {} : { model: folded.model }),
        }
        this.previewCache.set(sessionId, { at: Date.now(), value })
        this.store.setPreview(sessionId, folded.preview, folded.lastRole)
        const cache = this.store.transcript(sessionId)
        if (folded.model !== undefined) cache.model = folded.model
        if (folded.title !== undefined) cache.title = folded.title
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : ''
        if (code !== 'session/not-found' && code !== 'not_found' && code !== 'subagent/not-found') {
          this.log('warn', `[dsh-remote] preview read for "${sessionId}" failed: ${String(error)}`)
        }
        this.previewCache.set(sessionId, { at: Date.now(), value: { preview: null, lastRole: null } })
      }
    })()
    this.previewReads.set(sessionId, read)
    try {
      await read
    } finally {
      if (this.previewReads.get(sessionId) === read) this.previewReads.delete(sessionId)
    }
  }

  /**
   * Enrich a set of sessions with previews inside one time budget.
   * @param {string[]} sessionIds sessions without a live preview.
   * @returns {Promise<void>} resolves when the budget expires.
   */
  async enrichPreviews(sessionIds) {
    const pending = sessionIds.filter((id) => {
      if (this.store.preview(id).preview !== null) return false
      const cached = this.previewCache.get(id)
      return cached === undefined || Date.now() - cached.at >= PREVIEW_TTL_MS
    })
    if (pending.length === 0) return
    const work = (async () => {
      const queue = [...pending]
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        for (;;) {
          const next = queue.shift()
          if (next === undefined) return
          await this.readPreview(next)
        }
      })
      await Promise.all(workers)
    })()
    await Promise.race([work, new Promise((resolve) => setTimeout(resolve, PREVIEW_ENRICH_BUDGET_MS))])
  }

  /**
   * Build the protocol session-list snapshot.
   * @param {{archived?: boolean}} [options] list options.
   * @returns {Promise<{rev: number, workspaces: object[], sessions: object[]}>} snapshot.
   */
  async buildList(options = {}) {
    const includeArchived = options.archived === true
    const rows = [...this.store.sessions.values()]
    const visible = rows.filter((row) => {
      // DSH 0.3 side conversations (`origin:'side'`) are not sidebar rows on the
      // desktop — its `sessionVisible` hides them like subagent children. Keep
      // them out of the phone list as well so they can never be mistaken for an
      // ordinary writable session; direct detail/history routes stay readable.
      if (row.origin === 'side') return false
      // Subagent children are shown read-only; they never join the archive set.
      const archived = isSubagentSummary(row) ? false : this.store.workspaces.archived.has(row.sessionId)
      if (!includeArchived && archived) return false
      return true
    })
    if (rows.length === 0) void this.refreshHeaders()
    // Subagent trees can hold hundreds of children; reading a preview for every
    // one on each list build would hammer the Host for rows the phone collapses
    // anyway. Ordinary sessions keep eager previews; subagent previews fill in
    // lazily once a session is opened/watched.
    await this.enrichPreviews(visible.filter((row) => isSubagentSummary(row) === false).map((row) => row.sessionId))
    const pinnedOrder = new Map([...this.store.workspaces.pinned].map((id, index) => [id, index]))
    const sortSessions = (left, right) => {
      const leftPinned = pinnedOrder.get(left.sessionId)
      const rightPinned = pinnedOrder.get(right.sessionId)
      if (leftPinned !== undefined || rightPinned !== undefined) {
        if (leftPinned === undefined) return 1
        if (rightPinned === undefined) return -1
        return leftPinned - rightPinned
      }
      return (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
    }
    const byId = new Map(visible.map((row) => [row.sessionId, row]))
    const assigned = new Set()
    /** @type {object[]} */
    const workspaces = []
    for (const workspace of this.store.workspaces.items) {
      const sessionIds = (workspace.sessionIds ?? [])
        .map(String)
        .filter((id) => byId.has(id) && !assigned.has(id))
      for (const id of sessionIds) assigned.add(id)
      sessionIds.sort((left, right) => sortSessions(byId.get(left), byId.get(right)))
      workspaces.push({
        id: String(workspace.workspaceId),
        title: typeof workspace.title === 'string' ? workspace.title : '',
        path: typeof workspace.path === 'string' ? workspace.path : '',
        sessionIds,
      })
    }
    const ungrouped = visible.filter((row) => !assigned.has(row.sessionId))
    // DSH 0.3's desktop `groupByWorkspace`: registered Workspaces keep their
    // accounted members, and every remaining visible Session lands in ONE
    // 「未分组」 group. The old cwd fallback now duplicates registered paths
    // ("新建文件夹" twice), so it only runs while the registry is empty (cold
    // start or a legacy Host that has no registered Workspace rows yet).
    const hasRegisteredWorkspaces = this.store.workspaces.items.length > 0
    let stale = ungrouped
    if (!hasRegisteredWorkspaces) {
      const cwdGroups = new Map()
      stale = []
      for (const row of ungrouped) {
        const cwd = typeof row.cwd === 'string' && row.cwd !== '' ? row.cwd : undefined
        if (cwd === undefined) {
          stale.push(row)
          continue
        }
        const key = cwd.toLowerCase()
        let group = cwdGroups.get(key)
        if (group === undefined) {
          group = { cwd, rows: [] }
          cwdGroups.set(key, group)
        }
        group.rows.push(row)
      }
      const dirGroups = [...cwdGroups.values()]
        .map((group) => {
          const rows = [...group.rows].sort(sortSessions)
          const title = path.win32.basename(group.cwd.replace(/[\\/]+$/, '')) || group.cwd
          return {
            cwd: group.cwd,
            title,
            updatedAt: rows.reduce((highest, row) => Math.max(highest, row.updatedAt ?? 0), 0),
            sessionIds: rows.map((row) => row.sessionId),
          }
        })
        .sort((left, right) => (right.updatedAt - left.updatedAt) || left.title.localeCompare(right.title, 'zh'))
      for (const group of dirGroups) {
        workspaces.push({
          id: `dir:${group.cwd}`,
          title: group.title,
          path: group.cwd,
          sessionIds: group.sessionIds,
          kind: 'directory',
        })
      }
    }
    if (stale.length > 0) {
      stale.sort(sortSessions)
      workspaces.push({ id: null, title: '未分组', path: null, sessionIds: stale.map((row) => row.sessionId) })
    }
    const sessions = []
    for (const workspace of workspaces) {
      for (const sessionId of workspace.sessionIds) {
        const row = byId.get(sessionId)
        if (row === undefined) continue
        sessions.push(this.summaryObject(row, workspace.id))
      }
    }
    this.store.bumpList()
    return { rev: this.store.listRev, workspaces, sessions }
  }

  /**
   * Build one protocol SessionSummary.
   * @param {object} row stored summary row.
   * @param {string|null} workspaceId owning workspace id.
   * @returns {object} summary object.
   */
  summaryObject(row, workspaceId) {
    const sessionId = String(row.sessionId)
    const preview = this.store.preview(sessionId)
    const createdAt = this.store.createdAt.get(sessionId) ?? row.updatedAt ?? Date.now()
    const subagent = isSubagentSummary(row)
    const parentSessionId = typeof row.parentSessionId === 'string' && row.parentSessionId !== '' ? row.parentSessionId : undefined
    return {
      id: sessionId,
      title: this.titleOf(row, sessionId),
      workspaceId,
      status: this.statusOf(sessionId, row),
      createdAt,
      updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : createdAt,
      pinned: subagent ? false : this.store.workspaces.pinned.has(sessionId),
      // Seeded children keep their real Host archive state; true subagents
      // never join the archive set.
      archived: subagent ? false : this.store.workspaces.archived.has(sessionId),
      model: this.modelOf(row, sessionId),
      lastPreview: preview.preview,
      lastRole: preview.lastRole,
      context: this.contextCache.get(sessionId) ?? null,
      isSubagent: subagent,
      subagent,
      origin: subagent ? 'subagent' : 'session',
      readOnly: subagent,
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      blank: effectiveBlank(row, preview),
      cwd: typeof row.cwd === 'string' ? row.cwd : null,
    }
  }

  /**
   * Build the protocol session-detail object.
   *
   * Subagent children are read-only: `state()` rejects them (`session/agent-busy`
   * owned by subagent routing) and no write actions apply, so queue/pending are
   * reported empty and `readOnly:true` is set.
   * @param {string} sessionId Session identity.
   * @returns {Promise<object>} detail payload `{session}`.
   */
  async buildDetail(sessionId) {
    let row = this.store.session(sessionId)
    const subagent = row !== undefined && isSubagentSummary(row)
    let state
    if (subagent !== true) {      try {
        state = await this.bridge.sessionState(sessionId, AbortSignal.timeout(12_000))
      } catch (error) {
        if (row === undefined) throw error
        state = undefined
      }
      if (row === undefined) {
        if (state === undefined) throw new GatewayError(404, 'not_found', `session "${sessionId}" not found`)
        row = this.store.upsertSummary({ sessionId, updatedAt: Date.now(), running: false, blank: false })
      }
    }
    const transcript = await this.transcriptWindow(sessionId)
    // Very old Sessions can lack the modelSelection projection: fall back to the
    // last request/context in the transcript so the header and model picker show
    // the model that was actually used, not the deployment default.
    if (this.store.transcripts.get(sessionId)?.model === undefined) {
      const fallbackModel = lastRequestModel(transcript.events)
      if (fallbackModel !== undefined) this.store.setModel(sessionId, fallbackModel)
    }
    const deliverables = await this.deliverablesOf(sessionId, transcript.events, transcript.at)
    const context = await this.contextOf(sessionId)
    const pending = subagent === true
      ? { approvals: [], questions: [] }
      : (this.interactions?.pendingFor?.(sessionId) ?? { approvals: [], questions: [] })
    const turn = this.store.turns.get(sessionId)
    const queue = subagent !== true && Array.isArray(state?.queue)
      ? state.queue.map((item) => ({
        id: String(item.id ?? ''),
        text: truncateText(textOfContent(item.content) || '[附件]', 400),
      }))
      : []
    const cwd = state?.cwd ?? row?.cwd ?? null
    const workspaceId = this.workspaceOf(sessionId)
      ?? (subagent === true && typeof cwd === 'string' && cwd !== '' ? `dir:${cwd}` : null)
    const parentSessionId = typeof row?.parentSessionId === 'string' && row.parentSessionId !== '' ? row.parentSessionId : undefined
    const session = {
      id: sessionId,
      title: this.titleOf(row, sessionId),
      workspaceId,
      cwd,
      status: this.statusOf(sessionId, row),
      createdAt: this.store.createdAt.get(sessionId) ?? row.updatedAt ?? Date.now(),
      updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : Date.now(),
      pinned: subagent === true ? false : this.store.workspaces.pinned.has(sessionId),
      archived: subagent === true ? false : this.store.workspaces.archived.has(sessionId),
      model: this.modelOf(row, sessionId),
      context,
      turnStartedAt: turn?.startedAt ?? null,
      queue,
      pending: {
        approvals: pending.approvals.map((entry) => this.interactions.approvalView(entry)),
        questions: pending.questions.map((entry) => this.interactions.questionView(entry)),
      },
      deliverables,
      ...(this.store.errors.has(sessionId) ? { lastError: this.store.errors.get(sessionId) } : {}),
      running: subagent === true ? row?.running === true : state?.running === true || row?.running === true,
      active: subagent === true ? false : state?.active === true,
      blank: effectiveBlank(row, this.store.preview(sessionId)),
      isSubagent: subagent === true,
      subagent: subagent === true,
      origin: subagent === true ? 'subagent' : 'session',
      readOnly: subagent === true,
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
    }
    return { session }
  }

  /**
   * Find the workspace a session belongs to.
   * @param {string} sessionId Session identity.
   * @returns {string | null} workspace id.
   */
  workspaceOf(sessionId) {
    for (const workspace of this.store.workspaces.items) {
      if ((workspace.sessionIds ?? []).some((id) => String(id) === sessionId)) return String(workspace.workspaceId)
    }
    return null
  }

  /**
   * Read the transcript event window for one session (cache first, tail read otherwise).
   * @param {string} sessionId Session identity.
   * @returns {Promise<{events: object[], at: number}>} event window.
   */
  async transcriptWindow(sessionId) {
    const cache = this.store.transcript(sessionId)
    if (cache.loaded && cache.events.length > 0) return { events: cache.events, at: Date.now() }
    const page = await this.eventsPage(sessionId, { maxMessages: DETAIL_SCAN_MESSAGES }, AbortSignal.timeout(15_000))
    const events = Array.isArray(page?.records) ? page.records.map((record) => record.event) : []
    cache.seed(events, { hasMore: page?.hasMore === true })
    return { events, at: Date.now() }
  }

  /**
   * Fold `deliverables/presented` events into protocol deliverables.
   * @param {string} sessionId Session identity.
   * @param {object[]} events event window.
   * @param {number} at scan wall-clock (cache key).
   * @returns {Promise<object[]>} deliverables.
   */
  async deliverablesOf(sessionId, events, at) {
    const maxSeq = events.length > 0 ? Number(events[events.length - 1].seq) : -1
    const cached = this.deliverableCache.get(sessionId)
    if (cached !== undefined && cached.seq === maxSeq && Date.now() - cached.at < 10_000) return cached.value
    const folded = this.fold(sessionId, events)
    const value = await this.mapDeliverables(sessionId, folded.deliverables, at)
    this.deliverableCache.set(sessionId, { seq: maxSeq, at: Date.now(), value })
    return value
  }

  /**
   * Map raw presentation events onto protocol deliverables.
   * @param {string} sessionId Session identity.
   * @param {object[]} presentations raw presentation groups.
   * @param {number} [at] scan time (unused for stable identity).
   * @returns {Promise<object[]>} deliverables.
   */
  async mapDeliverables(sessionId, presentations, at) {
    void at
    const row = this.store.session(sessionId)
    const cwd = typeof row?.cwd === 'string' && row.cwd !== '' ? row.cwd : undefined
    const root = cwd ?? this.bridge.sandboxWorkspaceRoot()
    const seen = new Set()
    const scope = root === undefined ? undefined : { sessionId, workspaceRoot: root }
    const deliverables = []
    for (const presentation of presentations) {
      for (const [index, file] of presentation.files.entries()) {
        const filePath = typeof file.path === 'string' ? file.path : ''
        if (filePath === '' || seen.has(filePath)) continue
        seen.add(filePath)
        let size = 0
        if (scope !== undefined) {
          try {
            const stat = await this.bridge.statWorkspaceFile(scope, filePath, AbortSignal.timeout(4000))
            size = Number.isFinite(stat?.bytes) ? stat.bytes : 0
          } catch {
            size = 0
          }
        }
        const name = path.win32.basename(filePath) || filePath
        deliverables.push({
          id: `d${presentation.turn}_${index}_${deliverables.length}`,
          name,
          path: filePath,
          size,
          mime: guessMime(name),
          downloadUrl: this.fileUrl(sessionId, filePath),
          createdAt: Number.isFinite(presentation.at) ? presentation.at : Date.now(),
          ...(typeof file.description === 'string' && file.description !== '' ? { description: file.description } : {}),
        })
      }
    }
    return deliverables
  }

  /**
   * Make sure one Session is known to the gateway, reading headers when needed.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves once the row exists.
   * @throws {GatewayError} 404 when the Host has no such Session.
   */
  async ensureKnown(sessionId) {
    if (this.store.session(sessionId) !== undefined) return
    try {
      await this.refreshHeaders()
    } catch {
      // refreshHeaders logs its own failure; the transcript read below is the fallback probe.
    }
    if (this.store.session(sessionId) !== undefined) return
    await this.transcriptWindow(sessionId)
  }

  /**
   * Read the live context usage for one Session (§2.9).
   *
   * TokenMeter projections are authoritative; cold Sessions fall back to
   * scanning the transcript for the last `request/context` route and the last
   * assistant usage. Returns null when neither pressure nor capacity is known.
   * @param {string} sessionId Session identity.
   * @returns {Promise<object|null>} protocol context object.
   */
  async contextOf(sessionId) {
    await this.ensureKnown(sessionId)
    let values
    try {
      const snapshot = await this.bridge.sessionProjections(sessionId, AbortSignal.timeout(6000))
      values = snapshot?.values ?? snapshot ?? undefined
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code !== 'session/not-found' && code !== 'not_found') {
        this.log('warn', `[dsh-remote] context projections for "${sessionId}" failed: ${String(error)}`)
      }
      values = undefined
    }
    if (values !== undefined && values !== null) {
      this.projectionValues.set(sessionId, { ...(this.projectionValues.get(sessionId) ?? {}), ...values })
    }
    const direct = contextFromProjectionValues(values)
    if (direct !== null) {
      this.contextCache.set(sessionId, direct)
      return direct
    }
    let events = this.store.transcript(sessionId).events
    try {
      const transcript = await this.transcriptWindow(sessionId)
      events = transcript.events
    } catch {
      // Warm/cold transcript read failures keep the cached window as the source.
    }
    const context = contextFromEvents(events, this.modelOf(this.store.session(sessionId), sessionId))
    this.contextCache.set(sessionId, context)
    return context
  }

  /**
   * Merge one TokenMeter projection change and refresh the cached context.
   * @param {string} sessionId Session identity.
   * @param {string} key projection key.
   * @param {unknown} value projection value.
   * @returns {void}
   */
  updateProjectionContext(sessionId, key, value) {
    const values = { ...(this.projectionValues.get(sessionId) ?? {}) }
    values[key] = value
    this.projectionValues.set(sessionId, values)
    const context = contextFromProjectionValues(values)
    if (context !== null) this.contextCache.set(sessionId, context)
  }

  /**
   * Read the composer catalog for one Session (§2.10).
   *
   * Live Sessions list the Host command registry (localized first-party items,
   * plugin commands grouped last); cold Sessions get the static first-party
   * fallback so opening the composer never wakes an Agent. Skills are always
   * read through `sessionSkillCatalog` (cold-safe).
   * @param {string} sessionId Session identity.
   * @returns {Promise<{sessionId: string, commands: object[], skills: object[]}>} catalog.
   */
  async composerCatalog(sessionId) {
    await this.ensureKnown(sessionId)
    const agent = typeof this.bridge.liveAgent === 'function' ? this.bridge.liveAgent(sessionId) : undefined
    /** @type {object[]} */
    const commands = []
    if (agent !== undefined && typeof this.bridge.has === 'function' && this.bridge.has('commands')) {
      let descriptors = []
      try {
        descriptors = this.bridge.commandsList(agent)
      } catch (error) {
        this.log('warn', `[dsh-remote] command list for "${sessionId}" failed: ${String(error)}`)
        descriptors = []
      }
      for (const descriptor of Array.isArray(descriptors) ? descriptors : []) {
        const item = commandItemOf(descriptor)
        if (item !== undefined) commands.push(item)
      }
    }
    if (commands.length === 0) commands.push(...staticFirstPartyCommands())
    commands.sort((left, right) => {
      if (left.group !== right.group) return left.group === 'command' ? -1 : 1
      if (left.group === 'plugin') {
        // Plugin rows group by owning plugin label, then command title.
        const byPlugin = String(left.plugin ?? '').localeCompare(String(right.plugin ?? ''), 'zh')
        if (byPlugin !== 0) return byPlugin
        return String(left.title ?? left.name).localeCompare(String(right.title ?? right.name), 'zh')
      }
      // Match the desktop composer order: compact → goal → plan → feedback,
      // then any other first-party rows.
      const leftIndex = commandOrderKey(left)
      const rightIndex = commandOrderKey(right)
      if (leftIndex !== rightIndex) return leftIndex - rightIndex
      return String(left.title ?? left.name).localeCompare(String(right.title ?? right.name), 'zh')
    })
    return { sessionId, commands, skills: await this.skillsOf(sessionId) }
  }

  /**
   * Read the skill catalog for one Session (cold-safe, empty when unavailable).
   * @param {string} sessionId Session identity.
   * @returns {Promise<object[]>} protocol skill items.
   */
  async skillsOf(sessionId) {
    if (typeof this.bridge.has !== 'function' || this.bridge.has('sessionSkillCatalog') !== true) return []
    try {
      const skills = await this.bridge.skillCatalog(sessionId, AbortSignal.timeout(8000))
      return skills.map((skill) => ({
        name: String(skill?.name ?? ''),
        title: String(skill?.name ?? ''),
        description: typeof skill?.description === 'string' ? skill.description : '',
        modelInvocable: skill?.modelInvocable === true,
      })).filter((skill) => skill.name !== '')
    } catch (error) {
      this.log('warn', `[dsh-remote] skill catalog for "${sessionId}" failed: ${String(error)}`)
      return []
    }
  }

  /**
   * Execute one slash-command line on behalf of the phone (§2.11).
   *
   * Validation happens synchronously; the execution is fire-and-forget because
   * a compaction can outlive the HTTP request. Results reach the phone through
   * `command/run` and `command/done` transcript notices.
   * @param {string} sessionId Session identity.
   * @param {unknown} line complete slash-command line.
   * @returns {Promise<{ok: boolean, code?: string, accepted?: boolean}>} admission result.
   */
  async executeCommandLine(sessionId, line) {
    const text = typeof line === 'string' ? line : ''
    const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u.exec(text)
    if (match === null) return { ok: false, code: 'unknown_command' }
    const name = match[1]
    await this.ensureKnown(sessionId)
    // The gateway guard runs before routing; re-check after the header backfill
    // in case the row was cold and only became known through ensureKnown().
    if (this.store.session(sessionId)?.origin === 'subagent') {
      throw new GatewayError(409, 'subagent_read_only', '子代理会话只能查看')
    }
    let agent = typeof this.bridge.liveAgent === 'function' ? this.bridge.liveAgent(sessionId) : undefined
    if (agent === undefined) {
      let found
      try {
        found = await this.bridge.resolveAgent(sessionId)
      } catch (error) {
        throw new GatewayError(503, 'unavailable', `session could not be awakened: ${String(error?.message ?? error)}`)
      }
      if (found === null || typeof found !== 'object' || found.agent === undefined || found.error !== undefined) {
        throw new GatewayError(503, 'unavailable', 'session could not be awakened')
      }
      agent = found.agent
    }
    if (typeof this.bridge.has !== 'function' || this.bridge.has('commands') !== true) {
      return { ok: false, code: 'unknown_command' }
    }
    let definition
    try {
      definition = this.bridge.commandFind(agent, name)
    } catch (error) {
      this.log('warn', `[dsh-remote] command lookup for "${name}" failed: ${String(error)}`)
      definition = undefined
    }
    if (definition === undefined || isHiddenCommand(definition)) return { ok: false, code: 'unknown_command' }
    const controller = new AbortController()
    void Promise.resolve()
      .then(() => this.bridge.executeCommand(agent, text, controller.signal))
      .catch((error) => {
        this.log('warn', `[dsh-remote] command "${name}" execution failed: ${String(error)}`)
      })
    return { ok: true, accepted: true }
  }

  /**
   * Read one page of protocol message items.
   * @param {string} sessionId Session identity.
   * @param {{limit?: number, before?: number}} query page query.
   * @returns {Promise<{sessionId: string, items: object[], hasMore: boolean, oldestSeq: number, revision: number}>} page.
   */
  async messages(sessionId, query) {
    const limit = Number.isInteger(query.limit) && query.limit > 0 ? Math.min(query.limit, 100) : 30
    const page = await this.eventsPage(
      sessionId,
      {
        maxMessages: limit,
        ...(Number.isFinite(query.before) ? { beforeSeq: query.before } : {}),
      },
      AbortSignal.timeout(20_000),
    )
    const events = (page?.records ?? []).map((record) => record.event)
    const cache = this.store.transcript(sessionId)
    const isTail = !Number.isFinite(query.before)
    if (isTail) {
      cache.seed(events, { hasMore: page?.hasMore === true })
      cache.revision += 1
    }
    const partial = isTail ? cache.partial : undefined
    const folded = this.fold(sessionId, events, partial === undefined ? {} : { partial })
    if (isTail) {
      for (const item of folded.items) cache.items.set(item.id, item)
    }
    if (folded.title !== undefined) cache.title = folded.title
    if (folded.model !== undefined) cache.model = folded.model
    const items = folded.items
    const oldestSeq = items.length > 0 ? Number(items[0].seq) : Number(events[0]?.seq ?? 0)
    return {
      sessionId,
      items,
      hasMore: page?.hasMore === true,
      oldestSeq,
      revision: cache.revision,
    }
  }

  /**
   * Read (and cache) the Host model catalog in protocol shape.
   * @returns {Promise<{providers: object[], default: object|null}>} catalog.
   */
  async models() {
    if (this.modelCache.value !== null && Date.now() - this.modelCache.at < MODEL_CACHE_MS) return this.modelCache.value
    const catalog = await this.bridge.modelCatalog()
    const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
    const providers = []
    for (const group of groups) {
      const models = []
      for (const model of group.models ?? []) {
        const resolved = await this.bridge.resolveModelInfo(String(group.id), String(model.id))
        const efforts = Array.isArray(model?.reasoning?.efforts)
          ? model.reasoning.efforts.map((effort) => ({
            id: String(effort.id),
            name: String(effort.name ?? effort.id),
            ...(typeof effort.id === 'string' && effort.id === model.reasoning.defaultEffort ? { default: true } : {}),
          }))
          : undefined
        models.push({
          id: String(model.id),
          name: String(model.name ?? model.id),
          ...(typeof model.description === 'string' ? { description: model.description } : {}),
          ...(Number.isFinite(resolved?.context?.contextWindow) ? { contextWindow: resolved.context.contextWindow } : {}),
          ...(Number.isFinite(resolved?.defaultMaxTokens) ? { maxTokens: resolved.defaultMaxTokens } : {}),
          ...(Array.isArray(resolved?.inputModalities) ? { input: resolved.inputModalities.map(String) } : {}),
          ...(efforts === undefined ? {} : { reasoningEfforts: efforts }),
          ...(typeof model?.reasoning?.defaultEffort === 'string' ? { defaultReasoningEffort: model.reasoning.defaultEffort } : {}),
        })
      }
      providers.push({ id: String(group.id), name: String(group.name ?? group.id), models })
    }
    const value = { providers, default: this.bridge.defaultModel() ?? catalog?.default ?? null }
    this.modelCache = { at: Date.now(), value }
    return value
  }
}
