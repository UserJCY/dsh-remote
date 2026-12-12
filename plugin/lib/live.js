/**
 * Host event pump: turns DSH live events into protocol push events.
 *
 * Three sources feed the phone stream:
 * - `api-session/*` and `session/event` (process-wide metadata changes);
 * - `workspaceController.follow` (workspace grouping, archive, pin);
 * - one `sessionController.follow` per watched session (snapshot + durable
 *   records + assistant-stream frames, i.e. the real streaming channel).
 *
 * Everything is rebroadcast through `store.publish`, which the gateway maps
 * onto SSE event types; per-session item pushes are throttled to ≤10/s per
 * PROTOCOL §3.2 and list snapshots to ≥500ms.
 * @module dsh-remote/live
 */
import {
  BlockAccumulator,
  blocksFromStreamRecords,
  previewOfItem,
  stripMarkdown,
  textOfContent,
  truncateText,
} from './transcript.js'
import { projectionModel } from './sessions.js'

/** List snapshot throttle from PROTOCOL §2.1. */
const LIST_THROTTLE_MS = 500

/** Session detail throttle. */
const SESSION_THROTTLE_MS = 400

/** Streaming item update interval (≤10 updates per second). */
const STREAM_FLUSH_MS = 100

/**
 * Grace before the first streaming push when the prompt's user item has not
 * been broadcast yet: the follow stream can deliver process-local
 * assistant-stream frames ahead of the queued durable `user/message`, and the
 * phone must never show the reply above the prompt.
 */
const STREAM_ORDER_GRACE_MS = 140

/** Retry cadence while waiting for the user item inside the grace window. */
const STREAM_ORDER_RETRY_MS = 40

/** How many messages one follow opening snapshot requests. */
const WATCH_SNAPSHOT_MESSAGES = 30

/**
 * Live Host event pump.
 */
export class LiveService {
  /**
   * @param {object} options wiring.
   * @param {object} options.ctx Cordis plugin context.
   * @param {import('./bridge.js').DshBridge} options.bridge Host bridge.
   * @param {import('./store.js').GatewayStore} options.store gateway state.
   * @param {import('./sessions.js').SessionService} options.sessions session composition.
   * @param {(level: string, message: string) => void} options.logger log sink.
   */
  constructor(options) {
    this.ctx = options.ctx
    this.bridge = options.bridge
    this.store = options.store
    this.sessions = options.sessions
    this.log = options.logger
    this.disposers = []
    /** @type {Set<string>} globally watched sessions (protocol adaptation: per gateway, not per socket). */
    this.watched = new Set()
    /** @type {Map<string, {controller: AbortController, task: Promise<void>}>} */
    this.followers = new Map()
    /** @type {Map<string, {accumulator: BlockAccumulator, turn: number, step: number, startedAt: number, revision: number, attemptId: string, ended: boolean}>} */
    this.streams = new Map()
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this.streamTimers = new Map()
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this.sessionTimers = new Map()
    /** @type {Map<string, number>} */
    this.sessionRevs = new Map()
    /** @type {Map<string, number>} highest metadata event seq applied per session. */
    this.metadataSeen = new Map()
    this.listDirty = false
    this.listTimer = undefined
    this.listBuilding = false
    this.started = false
    this.disposed = false
  }

  /** Install every listener and read the initial baseline. @returns {void} */
  start() {
    if (this.started) return
    this.started = true
    this.trap('workspaces', () => this.followWorkspaces())
    this.trap('initial list', () => this.loadInitialSessions())
    this.trap('session metadata', () => this.installSessionListeners())
    this.scheduleList()
  }

  /**
   * Run one background step, logging failures instead of failing plugin load.
   * @param {string} label step label.
   * @param {() => unknown} operation step.
   * @returns {void}
   */
  trap(label, operation) {
    try {
      const result = operation()
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        /** @type {Promise<unknown>} */ (result).catch((error) => {
          if (!this.disposed) this.log('warn', `[dsh-remote] ${label} failed: ${String(error)}`)
        })
      }
    } catch (error) {
      if (!this.disposed) this.log('warn', `[dsh-remote] ${label} failed: ${String(error)}`)
    }
  }

  /** Stop every listener and follow stream. @returns {void} */
  dispose() {
    this.disposed = true
    for (const dispose of this.disposers) {
      try {
        dispose()
      } catch {
        // Best effort.
      }
    }
    this.disposers = []
    for (const follower of this.followers.values()) follower.controller.abort()
    this.followers.clear()
    for (const timer of this.streamTimers.values()) clearTimeout(timer)
    this.streamTimers.clear()
    for (const timer of this.sessionTimers.values()) clearTimeout(timer)
    this.sessionTimers.clear()
    if (this.listTimer !== undefined) clearTimeout(this.listTimer)
    this.listTimer = undefined
    this.watched.clear()
  }

  /**
   * Register one Cordis listener with failure containment.
   * @param {string} event event name.
   * @param {(...args: any[]) => void} handler listener.
   * @returns {void}
   */
  on(event, handler) {
    try {
      const dispose = this.ctx.on(event, (...args) => {
        try {
          handler(...args)
        } catch (error) {
          this.log('warn', `[dsh-remote] "${event}" listener failed: ${String(error)}`)
        }
      })
      if (typeof dispose === 'function') this.disposers.push(dispose)
    } catch (error) {
      this.log('warn', `[dsh-remote] cannot listen to "${event}": ${String(error)}`)
    }
  }

  /** Read the workspace baseline once. @returns {Promise<void>} resolves after seeding. */
  async loadWorkspaceBaseline() {
    try {
      const baseline = this.bridge.workspaceBaseline()
      this.store.applyWorkspaceFrame({ type: 'baseline', value: baseline })
      this.log('info', `[dsh-remote] workspace baseline: ${baseline.items?.length ?? 0} registered workspaces, ${baseline.archivedSessionIds?.length ?? 0} archived, ${baseline.pinnedSessionIds?.length ?? 0} pinned`)
      this.scheduleList()
    } catch (error) {
      // The follow stream's own opening frame seeds the same state; this read
      // is only a fast path, so a failure here must not stop the follow loop.
      this.log('warn', `[dsh-remote] workspace baseline read failed: ${String(error)}`)
    }
  }

  /** Follow workspace mutations. @returns {Promise<void>} resolves when the stream ends. */
  async followWorkspaces() {
    await this.loadWorkspaceBaseline()
    const controller = new AbortController()
    this.disposers.push(() => controller.abort())
    try {
      let sawBaseline = false
      for await (const frame of this.bridge.watchWorkspaces(controller.signal)) {
        if (this.disposed) return
        if (!sawBaseline && (frame?.type === 'baseline' || frame?.type === 'replace')) {
          sawBaseline = true
          const items = frame?.value?.items
          this.log('info', `[dsh-remote] workspace follow baseline: ${Array.isArray(items) ? items.length : 0} registered workspaces`)
        }
        this.store.applyWorkspaceFrame(frame)
        this.scheduleList()
        if (frame?.type === 'pinned' || frame?.type === 'archived') this.publishSessionsSoon()
      }
    } catch (error) {
      if (!this.disposed && controller.signal.aborted === false) {
        this.log('warn', `[dsh-remote] workspace follow ended: ${String(error)}`)
      }
    }
  }

  /** Seed the session map and creation instants, retrying reload-time timeouts. @returns {Promise<void>} resolves after the read. */
  async loadInitialSessions() {
    const delays = [0, 1200, 3000, 6000, 12_000, 25_000]
    for (const delay of delays) {
      if (this.disposed) return
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      if (this.disposed) return
      try {
        const summaries = await this.bridge.listSessions(AbortSignal.timeout(30_000))
        for (const summary of summaries?.items ?? []) {
          if (summary === null || typeof summary !== 'object') continue
          this.store.upsertSummary(summary)
        }
        this.scheduleList()
        void this.sessions.refreshHeaders()
        return
      } catch (error) {
        this.log('warn', `[dsh-remote] initial session list failed (${String(error)}); retrying`)
      }
    }
    this.log('warn', '[dsh-remote] initial session list kept failing; GET /sessions will backfill it')
  }

  /** Install process-wide Session metadata listeners. @returns {void} */
  installSessionListeners() {
    this.on('api-session/added', (summary) => {
      if (summary === null || typeof summary !== 'object') return
      this.store.upsertSummary(summary)
      this.scheduleList()
      this.scheduleSession(String(summary.sessionId))
    })
    this.on('api-session/removed', (sessionId) => {
      if (typeof sessionId !== 'string') return
      this.store.removeSession(sessionId)
      this.scheduleList()
    })
    this.on('api-session/status', (sessionId, running) => {
      if (typeof sessionId !== 'string' || !this.knownSession(sessionId)) return
      this.store.setRunning(sessionId, running === true)
      this.scheduleList()
      this.scheduleSession(sessionId)
    })
    this.on('api-session/activity', (sessionId, updatedAt) => {
      if (typeof sessionId !== 'string' || !this.knownSession(sessionId)) return
      this.store.setActivity(sessionId, Number(updatedAt))
      this.scheduleList()
    })
    this.on('api-session/error', (sessionId, message) => {
      if (typeof sessionId !== 'string' || !this.knownSession(sessionId)) return
      this.store.setError(sessionId, String(message ?? ''))
      this.scheduleList()
      this.scheduleSession(sessionId)
    })
    this.on('agent/error', (payload) => {
      const sessionId = payload?.agent?.id
      if (typeof sessionId !== 'string' || !this.knownSession(sessionId)) return
      this.store.setError(sessionId, String(payload?.error?.message ?? payload?.error ?? ''))
      this.scheduleSession(sessionId)
    })
    this.on('session/event', (session, event) => {
      if (this.disposed) return
      const header = session?.header
      if (header === undefined) return
      this.store.setCreatedAt(session.id, Number(header.createdAt))
      // Subagent children publish the same metadata feed; record their durable
      // parent so the list/detail can address them read-only. Only a real
      // Host subagent carries `origin:'subagent'`.
      const parentSessionId = typeof header.parentSession === 'string' && header.parentSession !== '' ? header.parentSession : undefined
      const hostSubagent = header.origin === 'subagent'
      if (hostSubagent || parentSessionId !== undefined) {
        this.store.upsertSummary({
          sessionId: String(session.id),
          ...(hostSubagent ? { origin: 'subagent' } : {}),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
        })
      }
      this.handleMetadataEvent(String(session.id), event)
    })
    if (this.bridge.has('sessionProjections')) {
      try {
        const projections = this.bridge.services.get('sessionProjections')
        const dispose = projections.onChanged((session, key, value) => {
          if (this.disposed) return
          const header = session?.header
          if (header === undefined) return
          this.handleProjectionChange(String(session.id), String(key), value)
        })
        if (typeof dispose === 'function') this.disposers.push(dispose)
      } catch (error) {
        this.log('warn', `[dsh-remote] projection change feed unavailable: ${String(error)}`)
      }
    }
  }

  /**
   * Fold one durable metadata event into the gateway state.
   * @param {string} sessionId Session identity.
   * @param {object} event raw session event.
   * @returns {void}
   */
  handleMetadataEvent(sessionId, event) {
    if (event === null || typeof event !== 'object') return
    // The global `session/event` feed and a watched session's follow stream
    // deliver the same committed events; keep each metadata effect once.
    if (Number.isFinite(event.seq)) {
      const seen = this.metadataSeen.get(sessionId)
      if (seen !== undefined && event.seq <= seen) return
      this.metadataSeen.set(sessionId, event.seq)
      if (this.metadataSeen.size > 2000) {
        const oldest = this.metadataSeen.keys().next().value
        if (oldest !== undefined) this.metadataSeen.delete(oldest)
      }
    }
    const data = event.data ?? {}
    switch (event.type) {
      case 'turn/start': {
        this.store.turns.set(sessionId, { startedAt: Number(event.time), turn: Number(data.turn) })
        this.store.errors.delete(sessionId)
        this.store.markEngaged(sessionId)
        this.store.publish('turn', { sessionId, state: 'started', at: Number(event.time) })
        this.scheduleList()
        this.scheduleSession(sessionId)
        break
      }
      case 'turn/end': {
        const reason = data.reason ?? {}
        const turn = this.store.turns.get(sessionId)
        if (turn !== undefined) this.store.turns.delete(sessionId)
        const mapped = reason.kind === 'aborted' ? 'cancelled' : reason.kind === 'error' ? 'error' : 'complete'
        this.store.publish('turn', { sessionId, state: 'ended', at: Number(event.time), reason: mapped })
        if (reason.kind === 'error') this.store.setError(sessionId, String(reason.error?.message ?? 'the turn failed'))
        this.scheduleList()
        this.scheduleSession(sessionId)
        break
      }
      case 'user/message': {
        if (data.source?.kind !== 'user') break
        // PROTOCOL §2.1：预览是纯文本，列表里不能出现 ** / ## / 表格行这类 Markdown 标记。
        const preview = truncateText(stripMarkdown(textOfContent(data.content)), 140)
        if (preview !== '') this.store.setPreview(sessionId, preview, 'user')
        this.scheduleList()
        break
      }
      case 'assistant/message': {
        const text = textOfContent(data.message?.content)
        if (text !== '') this.store.setPreview(sessionId, truncateText(stripMarkdown(text), 140), 'assistant')
        this.scheduleList()
        break
      }
      case 'session/title': {
        if (typeof data.title === 'string' && data.title !== '') {
          this.store.setTitle(sessionId, data.title)
        }
        this.scheduleList()
        this.scheduleSession(sessionId)
        break
      }
      case 'model/selection': {
        // Durable event payload is the flat `{provider, model, reasoningEffort?}`.
        const selection = projectionModel(data)
        if (selection !== undefined) this.store.setModel(sessionId, selection)
        this.scheduleList()
        this.scheduleSession(sessionId)
        break
      }
      case 'command/done': {
        // The command notice item is pushed by the watched follow stream; the
        // session detail refresh carries the same settled lifecycle to anyone
        // reading the session frame only.
        this.scheduleSession(sessionId)
        break
      }
      default:
        break
    }
  }

  /**
   * Apply one projection change (title/model/question hints).
   * @param {string} sessionId Session identity.
   * @param {string} key projection key.
   * @param {unknown} value projection value.
   * @returns {void}
   */
  handleProjectionChange(sessionId, key, value) {
    if (key === 'title') {
      const title = typeof value === 'string' ? value : typeof value?.title === 'string' ? value.title : undefined
      if (title !== undefined && title !== '') this.store.setTitle(sessionId, title)
      this.scheduleList()
      this.scheduleSession(sessionId)
      return
    }
    if (key === 'modelSelection') {
      // Projection wire view is `{lastUsed, next}`; projectionModel unwraps it.
      const selection = projectionModel(value)
      if (selection !== undefined) {
        this.store.setModel(sessionId, selection)
        this.sessions.updateProjectionContext(sessionId, key, value)
        this.scheduleList()
        this.scheduleSession(sessionId)
      }
      return
    }
    // TokenMeter projections drive the context ring (§2.9): recompute the
    // cached context and let the throttled session push carry it to the phone.
    if (key === 'contextPressure' || key === 'contextBreakdown' || key === 'tokenUsage') {
      this.sessions.updateProjectionContext(sessionId, key, value)
      this.scheduleSession(sessionId)
    }
  }

  // ---------------------------------------------------------------------------
  // List/session throttled pushes
  // ---------------------------------------------------------------------------

  /** Mark the list snapshot stale. @returns {void} */
  scheduleList() {
    this.listDirty = true
    if (this.listTimer !== undefined || this.disposed) return
    this.listTimer = setTimeout(() => {
      this.listTimer = undefined
      void this.flushList()
    }, LIST_THROTTLE_MS)
    if (typeof this.listTimer?.unref === 'function') this.listTimer.unref()
  }

  /** Push the list snapshot immediately (used for the opening SSE frame). @returns {void} */
  publishSessionsSoon() {
    this.scheduleList()
  }

  /** Build and publish one list snapshot. @returns {Promise<void>} resolves after publish. */
  async flushList() {
    if (this.disposed || this.listBuilding) {
      this.listDirty = true
      return
    }
    this.listBuilding = true
    try {
      const snapshot = await this.sessions.buildList()
      this.listDirty = false
      this.store.publish('sessions', snapshot)
    } catch (error) {
      this.log('warn', `[dsh-remote] session list snapshot failed: ${String(error)}`)
    } finally {
      this.listBuilding = false
      if (this.listDirty && !this.disposed) this.scheduleList()
    }
  }

  /**
   * Whether one Session is known to the gateway (ordinary or subagent).
   * @param {string} sessionId Session identity.
   * @returns {boolean} known state.
   */
  knownSession(sessionId) {
    return this.store.session(sessionId) !== undefined
  }

  /**
   * Mark one session-detail push pending.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  scheduleSession(sessionId) {
    if (this.disposed) return
    if (!this.knownSession(sessionId)) return
    if (this.sessionTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.sessionTimers.delete(sessionId)
      void this.flushSession(sessionId)
    }, SESSION_THROTTLE_MS)
    if (typeof timer?.unref === 'function') timer.unref()
    this.sessionTimers.set(sessionId, timer)
  }

  /**
   * Build and publish one session-detail event.
   * @param {string} sessionId Session identity.
   * @returns {Promise<void>} resolves after publish.
   */
  async flushSession(sessionId) {
    if (this.disposed || !this.knownSession(sessionId)) return
    try {
      const detail = await this.sessions.buildDetail(sessionId)
      const rev = (this.sessionRevs.get(sessionId) ?? 0) + 1
      this.sessionRevs.set(sessionId, rev)
      this.store.publish('session', { rev, session: detail.session })
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      if (code !== 'not_found' && code !== 'session/not-found') {
        this.log('warn', `[dsh-remote] session detail push failed: ${String(error)}`)
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Watch streams
  // ---------------------------------------------------------------------------

  /**
   * Replace the global watch set (protocol adaptation for multiple sockets).
   * @param {string[]} sessionIds watched Session identities.
   * @returns {string[]} the watched ids that are served.
   */
  setWatch(sessionIds) {
    const next = new Set(sessionIds.map(String).filter((id) => id !== ''))
    for (const id of [...this.watched]) {
      if (next.has(id)) continue
      this.watched.delete(id)
      this.stopFollow(id)
    }
    const started = []
    for (const id of next) {
      this.watched.add(id)
      started.push(id)
      if (!this.followers.has(id)) this.startFollow(id)
    }
    return started
  }

  /** Clear every watch stream (last SSE connection closed). @returns {void} */
  clearWatch() {
    for (const id of [...this.watched]) this.stopFollow(id)
    this.watched.clear()
  }

  /**
   * Start one follow stream for a watched session.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  startFollow(sessionId) {
    if (this.followers.has(sessionId)) return
    const controller = new AbortController()
    const task = this.runFollow(sessionId, controller.signal)
      .catch((error) => {
        if (!controller.signal.aborted && !this.disposed) {
          this.log('warn', `[dsh-remote] follow for "${sessionId}" ended: ${String(error)}`)
        }
      })
      .finally(() => {
        const record = this.followers.get(sessionId)
        if (record !== undefined && record.controller === controller) this.followers.delete(sessionId)
      })
    this.followers.set(sessionId, { controller, task })
  }

  /**
   * Stop one session follow stream.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  stopFollow(sessionId) {
    const record = this.followers.get(sessionId)
    if (record === undefined) return
    this.followers.delete(sessionId)
    record.controller.abort()
    this.streams.delete(sessionId)
  }

  /**
   * Consume one follow stream.
   * @param {string} sessionId Session identity.
   * @param {AbortSignal} signal cancellation.
   * @returns {Promise<void>} resolves when the stream ends.
   */
  async runFollow(sessionId, signal) {
    const address = this.sessions.addressOf(sessionId)
    try {
      await this.consumeFollow(sessionId, address, signal)
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      const row = this.store.session(sessionId)
      const parentSessionId = typeof row?.parentSessionId === 'string' && row.parentSessionId !== '' ? row.parentSessionId : undefined
      if (address.kind === 'session' && code === 'session/agent-busy' && parentSessionId !== undefined) {
        await this.consumeFollow(sessionId, { kind: 'subagent', parentSessionId, childSessionId: sessionId, mode: 'unknown' }, signal)
        return
      }
      throw error
    }
  }

  /**
   * Consume one follow stream for one wire address.
   * @param {string} sessionId Session identity.
   * @param {object} address SessionAddress.
   * @param {AbortSignal} signal cancellation.
   * @returns {Promise<void>} resolves when the stream ends.
   */
  async consumeFollow(sessionId, address, signal) {
    const iterable = this.bridge.sessionFollow(address, {
      maxMessages: WATCH_SNAPSHOT_MESSAGES,
      assistantStream: true,
      activate: false,
    }, signal)
    for await (const frame of iterable) {
      if (signal.aborted || this.disposed) break
      this.handleFollowFrame(sessionId, frame)
    }
  }

  /**
   * Dispatch one follow frame.
   * @param {string} sessionId Session identity.
   * @param {object} frame follow frame.
   * @returns {void}
   */
  handleFollowFrame(sessionId, frame) {
    if (frame === null || typeof frame !== 'object') return
    if (frame.type === 'snapshot') {
      this.applySnapshot(sessionId, frame)
      return
    }
    if (frame.type === 'assistant-stream') {
      this.applyAssistantStream(sessionId, frame.frame)
      return
    }
    if (frame.type === 'event') {
      const event = frame.event
      if (event === null || typeof event !== 'object') return
      this.store.transcript(sessionId).append(event)
      this.handleMetadataEvent(sessionId, event)
      this.handleTranscriptEvent(sessionId, event)
    }
  }

  /**
   * Seed the transcript cache from an opening snapshot and push it.
   * @param {string} sessionId Session identity.
   * @param {object} snapshot follow snapshot frame.
   * @returns {void}
   */
  applySnapshot(sessionId, snapshot) {
    const cache = this.store.transcript(sessionId)
    const records = Array.isArray(snapshot.records) ? snapshot.records : []
    const events = records.map((record) => record.event).filter((event) => event !== undefined)
    cache.seed(events, { hasMore: snapshot.hasMore === true })
    if (Number.isFinite(snapshot.header?.createdAt)) this.store.setCreatedAt(sessionId, Number(snapshot.header.createdAt))
    const folded = this.sessions.fold(sessionId, cache.events)
    cache.items = new Map(folded.items.map((item) => [item.id, item]))
    cache.revision += 1
    if (folded.title !== undefined) cache.title = folded.title
    if (folded.model !== undefined) cache.model = folded.model
    const header = snapshot.header ?? {}
    const parentSessionId = typeof header.parentSession === 'string' && header.parentSession !== '' ? header.parentSession : undefined
    const hostSubagent = header.origin === 'subagent'
    const child = hostSubagent || parentSessionId !== undefined
    if (!this.store.sessions.has(sessionId)) {
      this.store.upsertSummary({
        sessionId,
        updatedAt: Number(header.createdAt ?? Date.now()),
        running: false,
        blank: false,
        ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
        ...(child ? { ...(hostSubagent ? { origin: 'subagent' } : {}), ...(parentSessionId === undefined ? {} : { parentSessionId }) } : {}),
      })
    } else if (child && this.store.session(sessionId)?.parentSessionId === undefined) {
      this.store.upsertSummary({
        sessionId,
        ...(hostSubagent ? { origin: 'subagent' } : {}),
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
      })
    }
    this.store.setPreview(sessionId, folded.preview, folded.lastRole)
    this.store.publish('transcript', {
      sessionId,
      items: folded.items,
      revision: cache.revision,
      hasMore: cache.hasMore,
      oldestSeq: folded.items.length > 0 ? Number(folded.items[0].seq) : 0,
    })
    this.scheduleSession(sessionId)
    this.scheduleList()
    const baseline = snapshot.assistantStream
    if (baseline !== undefined && baseline.activeAttempt !== undefined) {
      const attempt = baseline.activeAttempt
      this.streams.set(sessionId, {
        accumulator: this.accumulatorOf(attempt.stream),
        turn: Number(attempt.turn),
        step: Number(attempt.step),
        startedAt: Date.now(),
        revision: Number(baseline.revision ?? 0),
        attemptId: String(attempt.attemptId ?? ''),
        ended: false,
      })
      this.scheduleStreamFlush(sessionId)
    }
  }

  /**
   * Rebuild live blocks from a baseline stream record list.
   * @param {object[]} records assistant stream records.
   * @returns {BlockAccumulator} accumulator.
   */
  accumulatorOf(records) {
    const accumulator = new BlockAccumulator()
    if (Array.isArray(records)) {
      for (const record of records) {
        if (record === null || typeof record !== 'object') continue
        if (record.type === 'text-chunks' || record.type === 'reasoning-chunks') {
          accumulator.push({ type: 'block-start', index: record.index, blockType: record.type === 'text-chunks' ? 'text' : 'reasoning' })
          accumulator.push({
            type: record.type === 'text-chunks' ? 'text-delta' : 'reasoning-delta',
            index: record.index,
            text: Array.isArray(record.texts) ? record.texts.join('') : '',
          })
        } else if (record.type === 'tool-call-chunks') {
          accumulator.push({ type: 'block-start', index: record.index, blockType: 'tool-call' })
          accumulator.push({
            type: 'tool-call-delta',
            index: record.index,
            id: record.id,
            name: record.name,
            argumentsDelta: Array.isArray(record.args) ? record.args.join('') : '',
          })
        } else if (record.type === 'chunk') {
          accumulator.push(record.chunk)
        }
      }
    }
    return accumulator
  }

  /**
   * Fold one live assistant-stream frame.
   * @param {string} sessionId Session identity.
   * @param {object} frame assistant stream frame.
   * @returns {void}
   */
  applyAssistantStream(sessionId, frame) {
    if (frame === null || typeof frame !== 'object') return
    const state = this.streams.get(sessionId)
    if (frame.type === 'start') {
      this.streams.set(sessionId, {
        accumulator: new BlockAccumulator(),
        turn: Number(frame.turn),
        step: Number(frame.step),
        startedAt: Date.now(),
        revision: Number(frame.revision ?? 0),
        attemptId: String(frame.attemptId ?? ''),
        ended: false,
        partialEmitted: false,
      })
      this.scheduleStreamFlush(sessionId)
      return
    }
    if (state === undefined) return
    if (frame.type === 'chunk') {
      if (typeof frame.attemptId === 'string' && frame.attemptId !== state.attemptId) return
      if (Number.isFinite(frame.revision) && frame.revision < state.revision) return
      if (Number.isFinite(frame.revision)) state.revision = frame.revision
      state.accumulator.push(frame.chunk)
      // A fast turn can commit its assistant/message before the 0ms first-flush
      // timer gets a macrotask; push the first partial synchronously so the
      // phone always sees a streaming item before the final append.
      if (state.partialEmitted !== true) {
        this.flushStreamingItem(sessionId)
        return
      }
      this.scheduleStreamFlush(sessionId)
      return
    }
    if (frame.type === 'end') {
      state.ended = true
      this.scheduleStreamFlush(sessionId)
    }
  }

  /**
   * Schedule one throttled streaming item update.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  scheduleStreamFlush(sessionId, delayOverride) {
    if (this.disposed || this.streamTimers.has(sessionId)) return
    // The first update of one attempt goes out immediately so the phone shows
    // the first token; later deltas respect the ≤10/s throttle.
    const state = this.streams.get(sessionId)
    const base = state !== undefined && state.partialEmitted === true ? STREAM_FLUSH_MS : 0
    const delay = Number.isFinite(delayOverride) ? delayOverride : base
    const timer = setTimeout(() => {
      this.streamTimers.delete(sessionId)
      this.flushStreamingItem(sessionId)
    }, delay)
    if (typeof timer?.unref === 'function') timer.unref()
    this.streamTimers.set(sessionId, timer)
  }

  /**
   * Whether the current prompt's user item has been broadcast already.
   *
   * Walks the cached window backwards: the newest renderable user message after
   * the last assistant message is the prompt of the open turn, and it counts as
   * satisfied only once its item is in the emitted set. When the durable event
   * is already cached but un-emitted, the caller can flush the append inline.
   * @param {string} sessionId Session identity.
   * @param {import('./store.js').TranscriptCache} cache transcript cache.
   * @returns {{satisfied: boolean, pendingUserSeq: number | undefined}} ordering state.
   */
  userAppendState(sessionId, cache) {
    void sessionId
    for (let index = cache.events.length - 1; index >= 0; index -= 1) {
      const event = cache.events[index]
      if (event.type === 'assistant/message') return { satisfied: true, pendingUserSeq: undefined }
      if (event.type !== 'user/message') continue
      const source = event.data?.source
      if (source?.kind !== 'user') continue
      const itemId = `u${event.seq}`
      return { satisfied: cache.items.has(itemId), pendingUserSeq: event.seq }
    }
    return { satisfied: false, pendingUserSeq: undefined }
  }

  /**
   * Build and push the current streaming item for one session.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  flushStreamingItem(sessionId) {
    if (this.disposed) return
    const cache = this.store.transcript(sessionId)
    const state = this.streams.get(sessionId)
    if (state === undefined) {
      this.clearPartial(sessionId)
      return
    }
    const blocks = state.accumulator.blocks()
    if (state.ended) {
      // The committed assistant/message event will supersede this partial item.
      this.clearPartial(sessionId)
      return
    }
    if (blocks.length === 0) return
    // Ordering guard: the phone must receive the prompt's user item before the
    // assistant streaming item. If the durable user message is already cached
    // but not yet broadcast, inline-flush it; if it has not arrived at all yet,
    // wait out a short grace window (durable events are queued behind the
    // process-local stream frames).
    const ordering = this.userAppendState(sessionId, cache)
    if (!ordering.satisfied) {
      if (ordering.pendingUserSeq !== undefined) {
        this.rebuildAndDiff(sessionId)
      } else {
        const now = Date.now()
        if (state.firstChunkAt === undefined) state.firstChunkAt = now
        if (now - state.firstChunkAt < STREAM_ORDER_GRACE_MS) {
          this.scheduleStreamFlush(sessionId, STREAM_ORDER_RETRY_MS)
          return
        }
      }
    }
    cache.partial = {
      turn: state.turn,
      step: state.step,
      blocks,
      startedAt: state.startedAt,
    }
    state.partialEmitted = true
    this.pushItemUpdate(sessionId, `a${state.turn}.${state.step}`, {
      id: `a${state.turn}.${state.step}`,
      seq: cache.maxSeq,
      role: 'assistant',
      at: state.startedAt,
      status: 'streaming',
      blocks,
      meta: {},
    })
  }

  /**
   * Drop the live partial item of one session.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  clearPartial(sessionId) {
    const cache = this.store.transcript(sessionId)
    if (cache.partial === undefined) return
    const id = `a${cache.partial.turn}.${cache.partial.step}`
    cache.partial = undefined
    if (cache.items.delete(id)) {
      cache.revision += 1
      this.store.publish('item', { sessionId, revision: cache.revision, op: 'remove', id })
    }
  }

  /**
   * Push one item that the live stream just produced.
   * @param {string} sessionId Session identity.
   * @param {string} id item identity.
   * @param {object} item full item.
   * @returns {void}
   */
  pushItemUpdate(sessionId, id, item) {
    const cache = this.store.transcript(sessionId)
    const previous = cache.items.get(id)
    cache.items.set(id, item)
    cache.revision += 1
    if (previous === undefined) {
      this.store.publish('item', { sessionId, revision: cache.revision, op: 'append', item })
      return
    }
    if (JSON.stringify(previous) === JSON.stringify(item)) return
    this.store.publish('item', {
      sessionId,
      revision: cache.revision,
      op: 'update',
      id,
      patch: { status: item.status, blocks: item.blocks, meta: item.meta, at: item.at },
    })
  }

  /**
   * Rebuild and diff items after one durable event landed in a watched cache.
   * @param {string} sessionId Session identity.
   * @param {object} event the durable event just appended.
   * @returns {void}
   */
  handleTranscriptEvent(sessionId, event) {
    const cache = this.store.transcript(sessionId)
    if (event.type === 'assistant/message') {
      this.streams.delete(sessionId)
      const partial = cache.partial
      if (partial !== undefined) {
        const partialId = `a${partial.turn}.${partial.step}`
        if (partialId === `a${Number(event.data?.turn)}.${Number(event.data?.step)}`) cache.partial = undefined
      }
    } else if (event.type === 'turn/end') {
      this.streams.delete(sessionId)
      cache.partial = undefined
    }
    // Item-producing durable events are broadcast immediately: the prompt's
    // user item must never wait behind a streaming flush for the same turn.
    // Slash-command lifecycle events fold into notice items (§6), so they also
    // push at once instead of waiting for the next turn boundary.
    if (
      event.type === 'turn/end'
      || event.type === 'assistant/message'
      || event.type === 'user/message'
      || event.type === 'system/message'
      || event.type === 'tool/result'
      || event.type === 'command/run'
      || event.type === 'command/done'
    ) {
      this.rebuildAndDiff(sessionId)
    }
  }

  /**
   * Rebuild items from the cached window and emit diffs.
   * @param {string} sessionId Session identity.
   * @returns {void}
   */
  rebuildAndDiff(sessionId) {
    const cache = this.store.transcript(sessionId)
    const folded = this.sessions.fold(sessionId, cache.events, cache.partial === undefined ? {} : { partial: cache.partial })
    const next = new Map(folded.items.map((item) => [item.id, item]))
    for (const [id, item] of next) {
      const previous = cache.items.get(id)
      if (previous === undefined) {
        cache.revision += 1
        this.store.publish('item', { sessionId, revision: cache.revision, op: 'append', item })
        continue
      }
      if (JSON.stringify(previous) === JSON.stringify(item)) continue
      cache.revision += 1
      this.store.publish('item', {
        sessionId,
        revision: cache.revision,
        op: 'update',
        id,
        patch: { status: item.status, blocks: item.blocks, meta: item.meta, at: item.at },
      })
    }
    for (const id of [...cache.items.keys()]) {
      if (next.has(id)) continue
      const previous = cache.items.get(id)
      if (typeof previous?.seq === 'number' && previous.seq < cache.minSeq) continue
      cache.revision += 1
      this.store.publish('item', { sessionId, revision: cache.revision, op: 'remove', id })
    }
    cache.items = next
    this.store.setPreview(sessionId, folded.preview, folded.lastRole)
    if (folded.title !== undefined) cache.title = folded.title
    if (folded.model !== undefined) cache.model = folded.model
    this.scheduleList()
    this.scheduleSession(sessionId)
  }

  /**
   * Current protocol preview text for one watched session (test helper).
   * @param {string} sessionId Session identity.
   * @returns {string} preview.
   */
  previewOf(sessionId) {
    const cache = this.store.transcript(sessionId)
    const items = [...cache.items.values()]
    return items.length === 0 ? '' : previewOfItem(items[items.length - 1])
  }
}
