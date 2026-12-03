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
 * Read the `modelSelection` projection value in either wire shape.
 * @param {unknown} value projection value.
 * @returns {object | undefined} model selection.
 */
function projectionModel(value) {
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
    const projected = projectionModel(row?.projections?.values?.modelSelection)
    if (projected !== undefined) return projected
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
    // Directory fallback: this deployment often has no registered Workspace
    // rows, so group the remaining sessions by their header cwd. Virtual
    // workspace ids are `dir:<cwd>`; POST /sessions accepts the same id.
    const cwdGroups = new Map()
    const stale = []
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
      isSubagent: subagent,
      subagent,
      origin: subagent ? 'subagent' : 'session',
      readOnly: subagent,
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
      blank: row.blank === true,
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
    const deliverables = await this.deliverablesOf(sessionId, transcript.events, transcript.at)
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
      blank: row.blank === true,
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
