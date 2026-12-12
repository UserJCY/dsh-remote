/**
 * In-memory gateway state: workspace baseline, Session summaries, per-session
 * transcript caches and the attachment reference index.
 *
 * The store owns no Host services and performs no I/O. Everything here is fed
 * by `lib/live.js` from Host events, or seeded by a request that already read
 * the authoritative Host value.
 * @module dsh-remote/store
 */

/** How many events one watched Session's cache keeps before pruning the front. */
const TRANSCRIPT_CACHE_MAX_EVENTS = 4000

/** How many events one transcript cache keeps after a prune. */
const TRANSCRIPT_CACHE_KEEP_EVENTS = 2500

/**
 * One cached transcript window for a watched Session.
 */
export class TranscriptCache {
  /**
   * @param {string} sessionId Session identity.
   */
  constructor(sessionId) {
    this.sessionId = sessionId
    /** @type {object[]} ascending events. */
    this.events = []
    /** @type {number} lowest cached seq (0 until a page is seeded). */
    this.minSeq = 0
    /** @type {number} highest cached seq. */
    this.maxSeq = -1
    /** @type {boolean} whether a snapshot/page seeded this cache. */
    this.loaded = false
    /** @type {boolean} whether older history remains. */
    this.hasMore = false
    /** @type {number} monotonic wire revision for item pushes. */
    this.revision = 0
    /** @type {Map<string, object>} last emitted items by id. */
    this.items = new Map()
    /** @type {object | undefined} live streaming partial. */
    this.partial = undefined
    /** @type {string | undefined} title learned from the log. */
    this.title = undefined
    /** @type {object | undefined} model learned from the log. */
    this.model = undefined
  }

  /**
   * Replace the cached window with one authoritative page.
   * @param {object[]} events ascending events.
   * @param {{hasMore?: boolean, revision?: number}} [meta] page metadata.
   * @returns {void}
   */
  seed(events, meta = {}) {
    this.events = [...events].sort((left, right) => left.seq - right.seq)
    this.minSeq = this.events.length > 0 ? this.events[0].seq : 0
    this.maxSeq = this.events.length > 0 ? this.events[this.events.length - 1].seq : -1
    this.loaded = true
    this.hasMore = meta.hasMore === true
    if (Number.isFinite(meta.revision)) this.revision = Math.max(this.revision, meta.revision)
  }

  /**
   * Insert one newer event, ignoring duplicates and replacing a same-seq copy.
   * @param {object} event raw session event.
   * @returns {boolean} whether the window changed.
   */
  append(event) {
    const seq = Number(event?.seq)
    if (!Number.isFinite(seq)) return false
    if (seq > this.maxSeq) {
      this.events.push(event)
      this.maxSeq = seq
      this.prune()
      return true
    }
    const index = this.events.findIndex((candidate) => candidate.seq === seq)
    if (index === -1) {
      this.events.push(event)
      this.events.sort((left, right) => left.seq - right.seq)
      return true
    }
    this.events[index] = event
    return true
  }

  /**
   * Merge an older page in front of the current window.
   * @param {object[]} events ascending events.
   * @param {boolean} hasMore whether still older history remains.
   * @returns {void}
   */
  prepend(events, hasMore) {
    const known = new Set(this.events.map((event) => event.seq))
    const fresh = events.filter((event) => !known.has(event.seq))
    this.events = [...fresh, ...this.events].sort((left, right) => left.seq - right.seq)
    this.minSeq = this.events.length > 0 ? this.events[0].seq : 0
    this.hasMore = hasMore
    this.prune()
  }

  /** Drop the oldest half once the cache exceeds its bound. @returns {void} */
  prune() {
    if (this.events.length <= TRANSCRIPT_CACHE_MAX_EVENTS) return
    this.events = this.events.slice(this.events.length - TRANSCRIPT_CACHE_KEEP_EVENTS)
    this.minSeq = this.events.length > 0 ? this.events[0].seq : this.maxSeq
    for (const id of [...this.items.keys()]) {
      const item = this.items.get(id)
      if (typeof item?.seq === 'number' && item.seq < this.minSeq) this.items.delete(id)
    }
  }

  /**
   * Whether one event seq lies inside the cached window.
   * @param {number} seq event sequence.
   * @returns {boolean} inside state.
   */
  covers(seq) {
    return this.loaded && seq >= this.minSeq && seq <= this.maxSeq
  }
}

/**
 * All gateway-owned mutable state.
 */
export class GatewayStore {
  /**
   * @param {{ emit: (type: string, data: unknown) => void }} options event sink.
   */
  constructor(options) {
    this.emit = options.emit
    /** @type {Map<string, object>} Session summary rows by id. */
    this.sessions = new Map()
    /** @type {{items: object[], archived: Set<string>, pinned: Set<string>}} workspace baseline. */
    this.workspaces = { items: [], archived: new Set(), pinned: new Set() }
    /** @type {Map<string, TranscriptCache>} */
    this.transcripts = new Map()
    /** @type {Map<string, {sessionId: string, ref: object, kind: 'image'|'file'}>} attachment refs by id. */
    this.attachments = new Map()
    /** @type {Map<string, number>} session createdAt by id. */
    this.createdAt = new Map()
    /** @type {Map<string, {preview: string|null, lastRole: string|null}>} list previews. */
    this.previews = new Map()
    /** @type {Map<string, {startedAt: number, turn: number}>} last running turn state. */
    this.turns = new Map()
    /** @type {Map<string, string>} last error message by session. */
    this.errors = new Map()
    /** @type {number} list snapshot revision. */
    this.listRev = 1
    /** @type {number} monotonic SSE frame id. */
    this.frameId = 0
  }

  /**
   * Emit one normalized gateway event to the SSE hub.
   * @param {string} type event name.
   * @param {unknown} data payload.
   * @returns {void}
   */
  publish(type, data) {
    try {
      this.emit(type, data)
    } catch {
      // A broken sink must never break Host event handling.
    }
  }

  /** Advance the list revision. @returns {number} the new revision. */
  bumpList() {
    this.listRev += 1
    return this.listRev
  }

  /**
   * Next SSE frame id.
   * @returns {number} monotonic frame id.
   */
  nextFrameId() {
    this.frameId += 1
    return this.frameId
  }

  /**
   * Get or create one transcript cache.
   * @param {string} sessionId Session identity.
   * @returns {TranscriptCache} cache.
   */
  transcript(sessionId) {
    let cache = this.transcripts.get(sessionId)
    if (cache === undefined) {
      cache = new TranscriptCache(sessionId)
      this.transcripts.set(sessionId, cache)
    }
    return cache
  }

  /**
   * Get one Session summary row.
   * @param {string} sessionId Session identity.
   * @returns {object | undefined} summary.
   */
  session(sessionId) {
    return this.sessions.get(sessionId)
  }

  /**
   * Upsert one Session summary (fields are merged; undefined fields are kept).
   * @param {object} summary Session summary row.
   * @returns {object} the stored row.
   */
  upsertSummary(summary) {
    if (summary === null || typeof summary !== 'object' || typeof summary.sessionId !== 'string') {
      throw new TypeError('session summary must carry a sessionId')
    }
    const existing = this.sessions.get(summary.sessionId)
    const next = existing === undefined ? { ...summary } : { ...existing, ...summary }
    this.sessions.set(summary.sessionId, next)
    return next
  }

  /**
   * Remove one Session row.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  removeSession(sessionId) {
    this.sessions.delete(sessionId)
    this.transcripts.delete(sessionId)
    this.previews.delete(sessionId)
    this.turns.delete(sessionId)
    this.errors.delete(sessionId)
    this.createdAt.delete(sessionId)
  }

  /**
   * Record one Session's creation instant.
   * @param {string} sessionId Session identity.
   * @param {number} createdAt epoch milliseconds.
   * @returns {void}
   */
  setCreatedAt(sessionId, createdAt) {
    if (Number.isFinite(createdAt)) this.createdAt.set(sessionId, createdAt)
  }

  /**
   * Record one Session's authoritative title (user rename or live event).
   * @param {string} sessionId Session identity.
   * @param {string} title accepted title.
   * @returns {void}
   */
  setTitle(sessionId, title) {
    if (typeof title !== 'string' || title === '') return
    this.transcript(sessionId).title = title
    const row = this.sessions.get(sessionId)
    if (row !== undefined) {
      row.projections = {
        kind: row.projections?.kind ?? 'sequenced',
        asOfSeq: row.projections?.asOfSeq ?? 0,
        values: { ...(row.projections?.values ?? {}), title },
      }
    }
    const cached = this.previews.get(sessionId)
    if (cached !== undefined) this.previews.set(sessionId, { ...cached })
  }

  /**
   * Record one Session's authoritative model selection (switch or live event).
   * @param {string} sessionId Session identity.
   * @param {object} model `{provider, model, reasoningEffort?}`.
   * @returns {void}
   */
  setModel(sessionId, model) {
    if (model === null || typeof model !== 'object') return
    if (typeof model.provider !== 'string' || typeof model.model !== 'string') return
    this.transcript(sessionId).model = {
      provider: model.provider,
      model: model.model,
      ...(typeof model.reasoningEffort === 'string' ? { reasoningEffort: model.reasoningEffort } : {}),
    }
    const row = this.sessions.get(sessionId)
    if (row !== undefined) {
      row.projections = {
        kind: row.projections?.kind ?? 'sequenced',
        asOfSeq: row.projections?.asOfSeq ?? 0,
        values: { ...(row.projections?.values ?? {}), modelSelection: this.transcript(sessionId).model },
      }
    }
  }

  /**
   * Record activity metadata for one Session.
   *
   * Activity means the Session has been engaged (the DSH desktop client clears
   * its blank bit on the same signal). Without this, sessions created or taken
   * over by agents stay `blank:true` forever and the phone hides them as
   * "empty sessions".
   * @param {string} sessionId Session identity.
   * @param {number} updatedAt epoch milliseconds.
   * @returns {void}
   */
  setActivity(sessionId, updatedAt) {
    const row = this.sessions.get(sessionId)
    if (row === undefined) return
    if (!Number.isFinite(updatedAt)) return
    const previous = Number.isFinite(row.updatedAt) ? row.updatedAt : 0
    row.updatedAt = updatedAt
    if (updatedAt > previous) row.blank = false
  }

  /**
   * Mark one Session as engaged (e.g. a turn started): it is no longer blank.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  markEngaged(sessionId) {
    const row = this.sessions.get(sessionId)
    if (row !== undefined) row.blank = false
  }

  /**
   * Record running state for one Session.
   * @param {string} sessionId Session identity.
   * @param {boolean} running running state.
   * @returns {void}
   */
  setRunning(sessionId, running) {
    const row = this.sessions.get(sessionId)
    if (row === undefined) return
    row.running = running === true
    if (running === true) {
      this.errors.delete(sessionId)
      // 开始运行说明已经参与过（与桌面客户端的 blank 对账一致）。
      row.blank = false
    }
  }

  /**
   * Record one Session-level error message.
   * @param {string} sessionId Session identity.
   * @param {string} message error text.
   * @returns {void}
   */
  setError(sessionId, message) {
    if (typeof message === 'string' && message !== '') this.errors.set(sessionId, message)
  }

  /**
   * Record a preview for one Session.
   * @param {string} sessionId Session identity.
   * @param {string|null} preview preview text.
   * @param {string|null} lastRole preview role.
   * @returns {void}
   */
  setPreview(sessionId, preview, lastRole) {
    this.previews.set(sessionId, { preview, lastRole })
    // 有预览说明这条会话已经有内容（用户消息/助手回复），不再是空白会话。
    if (typeof preview === 'string' && preview.trim() !== '') {
      const row = this.sessions.get(sessionId)
      if (row !== undefined) row.blank = false
    }
  }

  /**
   * Read the cached preview for one Session.
   * @param {string} sessionId Session identity.
   * @returns {{preview: string|null, lastRole: string|null}} preview row.
   */
  preview(sessionId) {
    return this.previews.get(sessionId) ?? { preview: null, lastRole: null }
  }

  /**
   * Apply one workspace follow frame.
   * @param {object} frame workspace follow frame.
   * @returns {void}
   */
  applyWorkspaceFrame(frame) {
    if (frame === null || typeof frame !== 'object') return
    switch (frame.type) {
      case 'baseline':
      case 'replace': {
        const value = frame.value ?? {}
        this.workspaces.items = Array.isArray(value.items) ? value.items.map((item) => ({ ...item })) : []
        this.workspaces.archived = new Set((value.archivedSessionIds ?? []).map(String))
        this.workspaces.pinned = new Set((value.pinnedSessionIds ?? []).map(String))
        break
      }
      case 'upsert': {
        const workspace = frame.workspace
        if (workspace === undefined || typeof workspace !== 'object') return
        const id = String(workspace.workspaceId)
        const index = this.workspaces.items.findIndex((item) => String(item.workspaceId) === id)
        if (index === -1) this.workspaces.items.push({ ...workspace })
        else this.workspaces.items[index] = { ...workspace }
        break
      }
      case 'remove': {
        const id = String(frame.workspaceId)
        this.workspaces.items = this.workspaces.items.filter((item) => String(item.workspaceId) !== id)
        break
      }
      case 'order': {
        const order = Array.isArray(frame.workspaceIds) ? frame.workspaceIds.map(String) : []
        const byId = new Map(this.workspaces.items.map((item) => [String(item.workspaceId), item]))
        const ordered = order.flatMap((id) => (byId.has(id) ? [byId.get(id)] : []))
        const rest = this.workspaces.items.filter((item) => !order.includes(String(item.workspaceId)))
        this.workspaces.items = [...ordered, ...rest]
        break
      }
      case 'archived': {
        this.workspaces.archived = new Set((frame.archivedSessionIds ?? []).map(String))
        break
      }
      case 'pinned': {
        this.workspaces.pinned = new Set((frame.pinnedSessionIds ?? []).map(String))
        break
      }
      default:
        break
    }
  }

  /**
   * Record one attachment reference for later serving.
   * @param {{sessionId: string, ref: object, kind: 'image'|'file'}} descriptor reference descriptor.
   * @returns {void}
   */
  rememberAttachment(descriptor) {
    const id = String(descriptor?.ref?.attachmentId ?? '')
    if (id === '') return
    this.attachments.set(id, descriptor)
    if (this.attachments.size > 5000) {
      const oldest = this.attachments.keys().next().value
      if (oldest !== undefined) this.attachments.delete(oldest)
    }
  }

  /**
   * Look up a remembered attachment reference.
   * @param {string} attachmentId attachment identity.
   * @returns {{sessionId: string, ref: object, kind: 'image'|'file'} | undefined} descriptor.
   */
  attachment(attachmentId) {
    return this.attachments.get(String(attachmentId))
  }
}
