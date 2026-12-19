/**
 * Bridge to the live DSH Host services (DSH NEXT 2.0.22-next / dsh-*-0.2.2-rc.1).
 *
 * Every gateway module talks to DSH through this class so the rest of the Host
 * half never imports a Harness package and so a missing/renamed service only
 * degrades one capability instead of crashing the process.
 *
 * Service contracts were taken from the running app.asar image (see
 * docs/API_NOTES.md): `sessionController`, `workspaceController`,
 * `workspaceRegistry`, `sessionQuery`, `sessionProjections`, `agents`,
 * `sessions`, `attachments`, `fileUploads`, `workspaceFiles`, `approval`,
 * `userQuestions`, `typertGateway`, `agentDefaultModel`, `llm`, `webServer`.
 * @module dsh-remote/bridge
 */
import os from 'node:os'
import { GatewayError } from './errors.js'

/** Services bound through `ctx.inject`; each one is optional at runtime. */
export const OPTIONAL_SERVICES = Object.freeze([
  'workspaceRegistry',
  'sessionQuery',
  'sessionProjections',
  'agents',
  'sessions',
  'attachments',
  'fileUploads',
  'workspaceFiles',
  'approval',
  'userQuestions',
  'typertGateway',
  'agentDefaultModel',
  'llm',
  'webServer',
  'sandboxPolicy',
  'commands',
  'sessionSkillCatalog',
  'settingsController',
  'modelController',
])

/** Core services the gateway cannot serve sessions without. */
export const REQUIRED_SERVICES = Object.freeze(['sessionController', 'workspaceController'])

/**
 * The live Host service registry plus the capability flags derived from it.
 */
export class DshBridge {
  /**
   * @param {object} ctx Cordis plugin context.
   * @param {{ logger: (level: string, message: string) => void }} options log sink.
   */
  constructor(ctx, options) {
    this.ctx = ctx
    this.log = options.logger
    /** @type {Map<string, any>} */
    this.services = new Map()
    /** @type {Map<string, Set<() => void>>} */
    this.listeners = new Set()
    this.disposed = false
  }

  /**
   * Bind every capability available in this context.
   * @returns {void}
   */
  bind() {
    for (const name of REQUIRED_SERVICES) {
      const service = this.lookup(name)
      if (service !== undefined) this.setService(name, service)
      try {
        this.ctx.inject([name], (child) => {
          this.setService(name, child[name])
          child.effect(() => () => this.clearService(name, child[name]))
        })
      } catch (error) {
        this.log('warn', `[dsh-remote] required service "${name}" is unavailable: ${String(error)}`)
      }
    }
    for (const name of OPTIONAL_SERVICES) {
      const immediate = this.lookup(name)
      if (immediate !== undefined) this.setService(name, immediate)
      try {
        this.ctx.inject([name], (child) => {
          const service = child[name]
          this.setService(name, service)
          child.effect(() => () => this.clearService(name, service))
        })
      } catch (error) {
        this.log('warn', `[dsh-remote] optional service "${name}" is unavailable: ${String(error)}`)
      }
    }
  }

  /**
   * Read a service from the context without throwing.
   * @param {string} name service key.
   * @returns {any} the service, or undefined.
   */
  lookup(name) {
    try {
      const value = this.ctx.get(name)
      if (value !== undefined && value !== null) return value
    } catch {
      // A service that is pending or absent answers undefined.
    }
    try {
      const direct = this.ctx[name]
      if (direct !== undefined && direct !== null) return direct
    } catch {
      // Property reads on an unloaded service may throw; the inject path covers it.
    }
    return undefined
  }

  /**
   * Record one bound service and notify capability listeners once.
   * @param {string} name service key.
   * @param {unknown} service service instance.
   * @returns {void}
   */
  setService(name, service) {
    const had = this.services.get(name) !== undefined
    this.services.set(name, service)
    if (had) return
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        this.log('warn', `[dsh-remote] capability listener failed: ${String(error)}`)
      }
    }
  }

  /**
   * Forget one service when its plugin unloads.
   * @param {string} name service key.
   * @param {unknown} service the instance being unloaded.
   * @returns {void}
   */
  clearService(name, service) {
    if (this.services.get(name) !== service) return
    this.services.delete(name)
  }

  /**
   * Subscribe to capability changes.
   * @param {() => void} listener callback.
   * @returns {() => void} disposer.
   */
  onCapabilities(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Release listeners. @returns {void} */
  dispose() {
    this.disposed = true
    this.listeners.clear()
    this.services.clear()
  }

  /**
   * Require one service or fail a request with `503 unavailable`.
   * @param {string} name service key.
   * @returns {any} the service.
   */
  require(name) {
    const service = this.services.get(name)
    if (service === undefined) {
      throw new GatewayError(503, 'unavailable', `the DSH Host service "${name}" is not available in this profile`)
    }
    return service
  }

  /**
   * Whether one service is bound.
   * @param {string} name service key.
   * @returns {boolean} bound state.
   */
  has(name) {
    return this.services.get(name) !== undefined
  }

  /** Capability flags reported to clients. @returns {Record<string, boolean>} flags. */
  capabilities() {
    const sessions = this.has('sessionController') && this.has('workspaceController')
    const interaction = this.has('approval') || this.has('userQuestions')
    return {
      approvals: interaction && this.has('approval'),
      questions: interaction && this.has('userQuestions'),
      uploads: sessions && this.has('fileUploads'),
      downloads: sessions && this.has('workspaceFiles'),
      deliverables: sessions,
      modelSwitch: sessions,
      createSession: sessions,
      // Context usage reads TokenMeter projections or scans the transcript.
      context: sessions,
      // The composer needs the Host command registry (skills are independent).
      composer: sessions && this.has('commands'),
      search: false,
    }
  }

  /**
   * Host identity used by `/health` and `/server`.
   * @returns {{hostName: string, platform: string}} identity.
   */
  hostIdentity() {
    return { hostName: os.hostname(), platform: process.platform }
  }

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------

  /**
   * Build the wire `SessionAddress` for one stored summary row.
   *
   * Subagent children live in the parent's durable log and must be addressed
   * through the parent; `mode:'unknown'` skips the Host's one-shot/continuable
   * mode validation while still checking `header.origin` and `parentSession`.
   * @param {object | undefined} row stored summary row (`origin`, `parentSessionId`).
   * @param {string} sessionId Session identity.
   * @returns {{kind: string, sessionId?: string, parentSessionId?: string, childSessionId?: string, mode?: string}} wire address.
   */
  sessionAddress(row, sessionId) {
    const parentSessionId = typeof row?.parentSessionId === 'string' && row.parentSessionId !== ''
      ? row.parentSessionId
      : undefined
    // Only a true Host subagent (header.origin==='subagent') needs the subagent
    // address. A seeded/child session that merely carries a parentSession stays
    // an ordinary session address (the Host rejects subagent addresses for it).
    if (row?.origin === 'subagent' && parentSessionId !== undefined) {
      return { kind: 'subagent', parentSessionId, childSessionId: sessionId, mode: 'unknown' }
    }
    return { kind: 'session', sessionId }
  }

  /**
   * Read every visible Session summary (never resumes an Agent).
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<{items: object[]}>} summary rows ordered by activity.
   */
  async listSessions(signal) {
    const controller = this.require('sessionController')
    return await controller.list({}, signal)
  }

  /**
   * Read raw Session metadata records (header + live/persisted availability).
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<object[]>} metadata records.
   */
  async listSessionHeaders(signal) {
    const query = this.require('sessionQuery')
    const records = await query.listSessions(signal)
    return Array.isArray(records) ? records : []
  }

  /**
   * Read one Session's passive live state.
   * @param {string} sessionId Session identity.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<object>} `{cursor, active, running, queue, pendingInput}`.
   */
  async sessionState(sessionId, signal) {
    const controller = this.require('sessionController')
    return await controller.state({ sessionId }, signal)
  }

  /**
   * Read one message-aligned history page.
   *
   * Accepts either a plain Session id (ordinary session address) or a full
   * `SessionAddress` object; subagent children must be addressed with
   * `{kind:'subagent', parentSessionId, childSessionId, mode:'unknown'}` because
   * the Host validates `header.origin==='subagent'` and the durable parent.
   * @param {string | object} sessionIdOrAddress Session id or wire address.
   * @param {{beforeSeq?: number, maxMessages?: number}} window page window.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<{cursor: number, records: object[], hasMore: boolean}>} page.
   */
  async sessionEvents(sessionIdOrAddress, window, signal) {
    const controller = this.require('sessionController')
    const address = typeof sessionIdOrAddress === 'string'
      ? { kind: 'session', sessionId: sessionIdOrAddress }
      : sessionIdOrAddress
    return await controller.events({
      address,
      ...(window.beforeSeq === undefined ? {} : { beforeSeq: window.beforeSeq }),
      ...(window.maxMessages === undefined ? {} : { maxMessages: window.maxMessages }),
    }, signal)
  }

  /**
   * Follow one Session log: opening snapshot, durable increments and assistant-stream frames.
   * @param {string | object} sessionIdOrAddress Session id or wire address.
   * @param {{maxMessages?: number, assistantStream?: boolean, activate?: boolean}} options follow options.
   * @param {AbortSignal} signal cancellation.
   * @returns {AsyncIterable<object>} follow frames.
   */
  sessionFollow(sessionIdOrAddress, options, signal) {
    const controller = this.require('sessionController')
    const address = typeof sessionIdOrAddress === 'string'
      ? { kind: 'session', sessionId: sessionIdOrAddress }
      : sessionIdOrAddress
    return controller.follow({
      address,
      activate: options.activate === true,
      ...(options.assistantStream === true ? { assistantStream: true } : {}),
      ...(options.maxMessages === undefined ? {} : { maxMessages: options.maxMessages }),
    }, signal)
  }

  /**
   * Read exact projection values for one Session.
   * @param {string} sessionId Session identity.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<object | null>} projection snapshot or null.
   */
  async sessionProjections(sessionId, signal) {
    if (!this.has('sessionController')) return null
    const controller = this.services.get('sessionController')
    return await controller.projections({ sessionId }, signal)
  }

  /**
   * Admit one prompt into a Session (resuming a cold Session when needed).
   * @param {{requestId: string, sessionId: string, mode: 'queue'|'steer', content: object[], clientTimeZone?: string}} request prompt request.
   * @param {AbortSignal} [signal] caller cancellation before admission.
   * @returns {Promise<object>} `{accepted: true}`.
   */
  async prompt(request, signal) {
    const controller = this.require('sessionController')
    return await controller.prompt(request, signal)
  }

  /**
   * Cancel the active turn of one session.
   * @param {string} sessionId Session identity.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<object>} `{accepted: true}`.
   */
  async cancel(sessionId, signal) {
    const controller = this.require('sessionController')
    return await controller.cancel({ sessionId }, signal)
  }

  /**
   * Rename one session (resumes a cold Agent first).
   * @param {string} sessionId Session identity.
   * @param {string} title new title.
   * @returns {Promise<{title: string, seq: number}>} accepted title.
   */
  async rename(sessionId, title) {
    const controller = this.require('sessionController')
    return await controller.rename({ sessionId, title })
  }

  /**
   * Select one session-local model.
   * @param {{sessionId: string, provider: string, model: string, reasoningEffort?: string}} request selection.
   * @returns {Promise<{selected: object}>} normalized selection.
   */
  async selectModel(request) {
    const controller = this.require('sessionController')
    return await controller.selectModel(request)
  }

  /**
   * Create one ordinary session.
   * @param {{workspaceId?: string, cwd?: string, agentPreset?: string}} request create request.
   * @returns {Promise<{sessionId: string, agentPreset?: string}>} new identity.
   */
  async createSession(request) {
    const controller = this.require('sessionController')
    return await controller.create(request)
  }

  /**
   * Read the Host model catalog.
   *
   * DSH 0.3 moved the catalog into the `models` Remote namespace: the
   * `ModelController` mounted by `dsh-api-settings-controller` exposes
   * `catalog()` returning `{default, routableProviders, groups, failures}` and
   * `sessionController.modelCatalog()` is gone. Both the new controller(s) and
   * the legacy method are tried so the gateway keeps working across the rename.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<object>} `{default, routableProviders, groups, failures}`.
   */
  async modelCatalog(signal) {
    let lastError
    const candidates = [
      ['modelController', this.services.get('modelController') ?? this.lookup('modelController')],
      ['settingsController', this.services.get('settingsController') ?? this.lookup('settingsController')],
    ]
    for (const [name, service] of candidates) {
      if (service === undefined || service === null || typeof service.catalog !== 'function') continue
      try {
        const catalog = await service.catalog(signal)
        if (catalog !== null && typeof catalog === 'object' && Array.isArray(catalog.groups)) {
          if (Array.isArray(catalog.failures) && catalog.failures.length > 0) {
            this.log('warn', `[dsh-remote] model catalog (${name}) reports ${catalog.failures.length} provider failure(s): ${catalog.failures.map((failure) => String(failure?.id ?? '?')).join(', ')}`)
          }
          return catalog
        }
        lastError = new Error(`${name}.catalog() returned no groups array`)
      } catch (error) {
        lastError = error
        this.log('warn', `[dsh-remote] model catalog via ${name}.catalog() failed: ${String(error)}`)
      }
    }
    const legacy = this.services.get('sessionController') ?? this.lookup('sessionController')
    if (legacy !== undefined && legacy !== null && typeof legacy.modelCatalog === 'function') {
      return await legacy.modelCatalog()
    }
    const detail = lastError === undefined
      ? 'no modelController.catalog(), settingsController.catalog() or sessionController.modelCatalog() is available'
      : String(lastError?.message ?? lastError)
    throw new GatewayError(503, 'unavailable', `model catalog is unavailable: ${detail}`)
  }

  /**
   * Read one durable image attachment through the gateway-authorized path.
   * @param {string} sessionId Session identity.
   * @param {object} attachment durable image reference.
   * @returns {Promise<{attachment: object, data: string}>} reference plus base64 bytes.
   */
  async attachmentImage(sessionId, attachment) {
    const controller = this.require('sessionController')
    return await controller.attachment({ sessionId, attachment })
  }

  /**
   * Resolve a live Agent for one session (cold sessions are resumed).
   * @param {string} sessionId Session identity.
   * @returns {Promise<object>} `{agent}` or `{error}`.
   */
  async resolveAgent(sessionId) {
    const controller = this.require('sessionController')
    if (typeof controller.resolveAgent !== 'function') {
      throw new GatewayError(503, 'unavailable', 'session agent resolution is unavailable')
    }
    return await controller.resolveAgent(sessionId)
  }

  /**
   * Read the deployment default model selection.
   * @returns {object | null} `{provider, model, reasoningEffort?}` or null.
   */
  defaultModel() {
    if (!this.has('agentDefaultModel')) return null
    try {
      const current = this.services.get('agentDefaultModel').currentSelection()
      if (current === null || typeof current !== 'object') return null
      if (typeof current.provider !== 'string' || typeof current.model !== 'string') return null
      return { ...current }
    } catch (error) {
      this.log('warn', `[dsh-remote] default model lookup failed: ${String(error)}`)
      return null
    }
  }

  /**
   * Read title snapshots for a batch of sessions (cold-safe).
   * @param {string[]} sessionIds Session identities.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<Map<string, string>>} titles by id.
   */
  async readTitles(sessionIds, signal) {
    /** @type {Map<string, string>} */
    const titles = new Map()
    const query = this.services.get('sessionQuery')
    if (query === undefined || typeof query.readTitleSnapshots !== 'function' || sessionIds.length === 0) return titles
    try {
      const results = await query.readTitleSnapshots(sessionIds, signal)
      if (!Array.isArray(results)) return titles
      for (const result of results) {
        if (result === null || typeof result !== 'object') continue
        if (result.status !== 'fulfilled') continue
        const title = typeof result.title === 'string'
          ? result.title
          : typeof result.value?.title === 'string'
            ? result.value.title
            : undefined
        if (title !== undefined && title !== '' && typeof result.sessionId === 'string') titles.set(result.sessionId, title)
      }
    } catch (error) {
      this.log('warn', `[dsh-remote] title snapshot read failed: ${String(error)}`)
    }
    return titles
  }

  /**
   * Resolve exact model metadata (context window, max tokens, modalities).
   * @param {string} provider provider route.
   * @param {string} model model id.
   * @returns {Promise<object | null>} resolved info or null.
   */
  async resolveModelInfo(provider, model) {
    if (!this.has('llm')) return null
    try {
      const llm = this.services.get('llm')
      if (typeof llm.resolveModelInfo !== 'function') return null
      return await llm.resolveModelInfo(provider, model)
    } catch {
      return null
    }
  }

  // ---------------------------------------------------------------------------
  // Workspace registry
  // ---------------------------------------------------------------------------

  /**
   * Read the complete workspace baseline without opening a follow stream.
   *
   * `workspaceController` in 0.2.2 has no `baseline()` method, so the registry
   * itself is the authoritative source (durable order + archive/pin sets).
   * @returns {{items: object[], archivedSessionIds: string[], pinnedSessionIds: string[]}} baseline.
   */
  workspaceBaseline() {
    const registry = this.services.get('workspaceRegistry') ?? this.lookup('workspaceRegistry')
    if (registry !== undefined) {
      const list = registry.list()
      const items = (Array.isArray(list) ? list : []).map((workspace) => ({
        workspaceId: String(workspace.id),
        path: typeof workspace.path === 'string' ? workspace.path : '',
        title: typeof workspace.title === 'string' ? workspace.title : '',
        sessionIds: (Array.isArray(workspace.sessionIds) ? workspace.sessionIds : [])
          .map((entry) => (typeof entry === 'string' ? entry : String(entry?.id ?? entry?.sessionId ?? '')))
          .filter((id) => id !== ''),
        createdAt: String(workspace.createdAt ?? ''),
        updatedAt: String(workspace.updatedAt ?? ''),
      }))
      return {
        items,
        archivedSessionIds: [...(registry.archivedSessionIds ?? [])].map(String),
        pinnedSessionIds: [...(registry.pinnedSessionIds ?? [])].map(String),
      }
    }
    const controller = this.require('workspaceController')
    if (typeof controller.baseline === 'function') return controller.baseline()
    throw new GatewayError(503, 'unavailable', 'the workspace registry is not available')
  }

  /**
   * Follow workspace mutations.
   * @param {AbortSignal} signal cancellation.
   * @returns {AsyncIterable<object>} follow frames.
   */
  watchWorkspaces(signal) {
    const controller = this.require('workspaceController')
    return controller.follow(signal)
  }

  /**
   * Pin one session.
   * @param {string} sessionId Session identity.
   * @returns {Promise<{pinnedSessionIds: string[]}>} complete pin set.
   */
  async pinSession(sessionId) {
    const controller = this.require('workspaceController')
    return await controller.pinSession({ sessionId })
  }

  /**
   * Unpin one session.
   * @param {string} sessionId Session identity.
   * @returns {Promise<{pinnedSessionIds: string[]}>} complete pin set.
   */
  async unpinSession(sessionId) {
    const controller = this.require('workspaceController')
    return await controller.unpinSession({ sessionId })
  }

  /**
   * Archive one session (hides it from grouping surfaces).
   * @param {string} sessionId Session identity.
   * @param {{stopActivity?: boolean}} [options] archive options.
   * @returns {Promise<{archivedSessionIds: string[]}>} complete archive set.
   */
  async archiveSession(sessionId, options = {}) {
    const controller = this.require('workspaceController')
    return await controller.archiveSession({ sessionId, ...options })
  }

  /**
   * Unarchive one session.
   * @param {string} sessionId Session identity.
   * @returns {Promise<{archivedSessionIds: string[]}>} complete archive set.
   */
  async unarchiveSession(sessionId) {
    const controller = this.require('workspaceController')
    return await controller.unarchiveSession({ sessionId })
  }

  // ---------------------------------------------------------------------------
  // Attachments / files
  // ---------------------------------------------------------------------------

  /**
   * Upload one streamed file for a session and stage its receipt.
   * @param {{sessionId: string, data: AsyncIterable<Uint8Array>, name?: string, signal?: AbortSignal}} request upload request.
   * @returns {Promise<{receiptId: string, file: object}>} staged upload.
   */
  async uploadFileStream(request) {
    const uploads = this.require('fileUploads')
    return await uploads.uploadStream(request)
  }

  /**
   * Upload one streamed image for a session and stage its receipt.
   * @param {{sessionId: string, data: AsyncIterable<Uint8Array>, mediaType: string, name?: string, signal?: AbortSignal}} request upload request.
   * @returns {Promise<{receiptId: string, image: object}>} staged upload.
   */
  async uploadImageStream(request) {
    const uploads = this.require('fileUploads')
    return await uploads.uploadImageStream(request)
  }

  /**
   * Read a durable attachment file's bytes.
   * @param {object} attachment durable file reference.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<Buffer>} file bytes.
   */
  async readFileAttachment(attachment, signal) {
    const attachments = this.require('attachments')
    if (typeof attachments.readFileStream !== 'function') {
      throw new GatewayError(503, 'unavailable', 'file attachment reads are unavailable')
    }
    const chunks = []
    for await (const chunk of attachments.readFileStream(attachment, signal)) {
      chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }

  /**
   * Read image attachment bytes directly from the attachment store.
   * @param {object} ref durable image reference.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<Buffer>} image bytes.
   */
  async readImageAttachment(ref, signal) {
    const attachments = this.require('attachments')
    const stored = await attachments.readImage(ref, signal)
    return Buffer.from(stored.data)
  }

  /**
   * Read a workspace file's bytes through the Host workspace-files service.
   * @param {{sessionId: string, workspaceRoot: string}} scope workspace scope.
   * @param {string} path absolute or workspace-relative path.
   * @param {{range?: {offset?: number, length?: number}}} [options] read options.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<{absolutePath: string, bytes?: number, offset: number, data: Uint8Array, eof: boolean}>} bytes.
   */
  async readWorkspaceBytes(scope, path, options = {}, signal) {
    const files = this.require('workspaceFiles')
    return await files.readBytes(scope, path, options, signal)
  }

  /**
   * Stat a workspace file through the Host workspace-files service.
   * @param {{sessionId: string, workspaceRoot: string}} scope workspace scope.
   * @param {string} path path to stat.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<{absolutePath: string, bytes?: number} | undefined>} stat result.
   */
  async statWorkspaceFile(scope, path, signal) {
    const files = this.require('workspaceFiles')
    return await files.stat(scope, path, signal)
  }

  /**
   * Read the workspace root a file operation must stay inside.
   * @returns {string | undefined} configured sandbox workspace root.
   */
  sandboxWorkspaceRoot() {
    const policy = this.lookup('sandboxPolicy')
    if (policy === undefined) return undefined
    try {
      const root = policy.workspaceRoot
      return typeof root === 'string' && root !== '' ? root : undefined
    } catch {
      return undefined
    }
  }

  // ---------------------------------------------------------------------------
  // Desktop presence / user questions
  // ---------------------------------------------------------------------------

  /**
   * Whether a live desktop web client exists (used by the interaction takeover policy).
   * @returns {boolean | undefined} presence, or undefined when the probe is unavailable.
   */
  hasLiveClient() {
    const gateway = this.services.get('typertGateway')
    if (gateway === undefined) return undefined
    try {
      if (typeof gateway.hasLiveClient !== 'function') return undefined
      return gateway.hasLiveClient() === true
    } catch {
      return undefined
    }
  }

  /**
   * Answer one continued ask_user question through the Host seam.
   * @param {object} agent live root Agent.
   * @param {string} callId tool call identity.
   * @param {object} answer structured answer batch.
   * @returns {Promise<boolean>} whether the question is still continued.
   */
  async answerQuestion(agent, callId, answer) {
    const questions = this.require('userQuestions')
    return await questions.answer(agent, callId, answer)
  }

  /**
   * Read the live agent for a session without resuming it.
   * @param {string} sessionId Session identity.
   * @returns {object | undefined} live Agent.
   */
  liveAgent(sessionId) {
    if (!this.has('agents')) return undefined
    try {
      return this.services.get('agents').get(sessionId)
    } catch {
      return undefined
    }
  }

  // ---------------------------------------------------------------------------
  // Composer: Host slash commands and the per-session skill catalog
  // ---------------------------------------------------------------------------

  /**
   * List the effective immutable command descriptors for one live agent.
   * @param {object} agent live Agent.
   * @returns {object[]} descriptors (`{definitionId?, name, description, input?}`).
   */
  commandsList(agent) {
    const commands = this.require('commands')
    const list = commands.list(agent)
    return Array.isArray(list) ? list : []
  }

  /**
   * Resolve one effective command definition (containing the handler).
   * @param {object} agent live Agent.
   * @param {string} name command name without the slash.
   * @returns {object | undefined} definition.
   */
  commandFind(agent, name) {
    const commands = this.require('commands')
    return commands.find(agent, name)
  }

  /**
   * Execute one complete slash-command line on behalf of a phone request.
   *
   * The Host appends `command/run` before invoking the handler and
   * `command/done` after settlement, so the gateway never awaits it in the HTTP
   * response (a compaction can take minutes).
   * @param {object} agent live Agent.
   * @param {string} line complete slash-command line.
   * @param {AbortSignal} signal cancellation owned by the caller.
   * @returns {Promise<object | undefined>} settled execution or undefined for an unresolved line.
   */
  async executeCommand(agent, line, signal) {
    const commands = this.require('commands')
    return await commands.execute(agent, line, [], signal)
  }

  /**
   * List the skills available in one session's composition (cold-safe).
   * @param {string} sessionId Session identity.
   * @param {AbortSignal} [signal] cancellation.
   * @returns {Promise<object[]>} skill entries.
   */
  async skillCatalog(sessionId, signal) {
    const catalog = this.require('sessionSkillCatalog')
    const result = await catalog.list({ sessionId }, signal)
    return Array.isArray(result?.skills) ? result.skills : []
  }
}
