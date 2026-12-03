/**
 * Phone answerer for the two Host interaction seams.
 *
 * DSH 0.2.2 exposes approvals and ask_user questions as Cordis waterfalls
 * (`approval/request`, `user-questions/request`). A listener that returns a
 * value short-circuits every later listener — including the desktop UI — so the
 * gateway only takes over according to `config.approvals` and only while a
 * phone stream is actually connected. Delegating with `next()` keeps the
 * desktop behaviour untouched.
 * @module dsh-remote/interactions
 */
import { randomUUID } from 'node:crypto'
import { GatewayError } from './errors.js'

/** Foreground budget advertised to phone clients. */
const INTERACTION_TTL_MS = 120_000

/** Safety timeout after which a taken-over interaction is abandoned. */
const INTERACTION_HARD_TIMEOUT_MS = 180_000

/**
 * Build the error a question answerer rejects with when its request aborts.
 * @returns {Error} aborted question error.
 */
function abortedQuestionError() {
  const error = new Error('ask_user_question was aborted before the user answered')
  error.name = 'UserQuestionError'
  error.code = 'ASK_ABORTED'
  return error
}

/**
 * Pending approval/question registry plus the two waterfall answerers.
 */
export class InteractionService {
  /**
   * @param {object} options wiring.
   * @param {object} options.ctx Cordis plugin context.
   * @param {import('./bridge.js').DshBridge} options.bridge Host bridge.
   * @param {import('./store.js').GatewayStore} options.store gateway state.
   * @param {object} options.config resolved config.
   * @param {() => boolean} options.hasPhone whether a phone SSE stream is connected.
   * @param {(level: string, message: string) => void} options.logger log sink.
   * @param {(type: string, data: unknown) => void} options.publish event sink.
   */
  constructor(options) {
    this.ctx = options.ctx
    this.bridge = options.bridge
    this.store = options.store
    this.config = options.config
    this.hasPhone = options.hasPhone
    this.log = options.logger
    this.publish = options.publish
    /** @type {Map<string, object>} approvals by protocol id. */
    this.approvals = new Map()
    /** @type {Map<string, object>} questions by protocol id. */
    this.questions = new Map()
    this.disposers = []
    this.approvalInstalled = false
    this.questionInstalled = false
  }

  /**
   * Register each waterfall answerer as soon as its Host service exists.
   * Safe to call again after every capability change.
   * @returns {void}
   */
  install() {
    if (!this.approvalInstalled && this.bridge.has('approval')) {
      try {
        this.ctx.on('approval/request', (request, next) => this.onApprovalRequest(request, next))
        this.approvalInstalled = true
      } catch (error) {
        this.log('warn', `[dsh-remote] approval answerer registration failed: ${String(error)}`)
      }
    }
    if (!this.questionInstalled && this.bridge.has('userQuestions')) {
      try {
        this.ctx.on('user-questions/request', (request, next) => this.onQuestionRequest(request, next))
        this.questionInstalled = true
      } catch (error) {
        this.log('warn', `[dsh-remote] question answerer registration failed: ${String(error)}`)
      }
    }
  }

  /** Remove every pending interaction and listener. @returns {void} */
  dispose() {
    for (const entry of [...this.approvals.values()]) this.settleApproval(entry, 'cancelled', 'disposed')
    for (const entry of [...this.questions.values()]) this.settleQuestion(entry, undefined, true)
    for (const dispose of this.disposers) {
      try {
        dispose()
      } catch {
        // Disposal is best effort.
      }
    }
    this.disposers = []
  }

  /**
   * Decide whether the phone should answer instead of the desktop.
   * @returns {boolean} takeover state.
   */
  shouldTakeOver() {
    if (this.config.approvals === 'never') return false
    if (this.config.approvals === 'always') return this.hasPhone()
    // `auto`: only when the phone is connected and no desktop client is live.
    if (!this.hasPhone()) return false
    const liveDesktop = this.bridge.hasLiveClient()
    if (liveDesktop === undefined) {
      this.log('warn', '[dsh-remote] typertGateway.hasLiveClient() is unavailable; assuming no live desktop client for interaction takeover')
      return true
    }
    return liveDesktop === false
  }

  // ---------------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------------

  /**
   * Cordis `approval/request` waterfall listener.
   * @param {object} request approval request (agent, toolName, callId, reason, signal).
   * @param {() => Promise<string>} next downstream answerer.
   * @returns {Promise<string>} one ApprovalOutcome.
   */
  onApprovalRequest(request, next) {
    try {
      if (request?.signal?.aborted === true) return Promise.resolve('cancelled')
      const takeover = this.shouldTakeOver()
      this.log(
        'info',
        `[dsh-remote] approval/request session=${String(request?.agent?.session?.id ?? '?')} tool=${String(request?.toolName ?? '?')} phone=${String(this.hasPhone())} desktopLive=${String(this.bridge.hasLiveClient())} takeover=${String(takeover)}`,
      )
      if (!takeover) return next()
      return this.takeOverApproval(request)
    } catch (error) {
      this.log('warn', `[dsh-remote] approval answerer failed: ${String(error)}`)
      return next()
    }
  }

  /**
   * Register one approval for the phone and wait for its decision.
   * @param {object} request approval request.
   * @returns {Promise<string>} one ApprovalOutcome.
   */
  takeOverApproval(request) {
    const sessionId = String(request?.agent?.session?.id ?? request?.agent?.id ?? '')
    const id = `ap_${randomUUID()}`
    const createdAt = Date.now()
    return new Promise((resolve) => {
      const entry = {
        id,
        sessionId,
        toolName: typeof request.toolName === 'string' ? request.toolName : 'tool',
        callId: typeof request.callId === 'string' ? request.callId : undefined,
        reason: typeof request.displayReason === 'string'
          ? request.displayReason
          : typeof request.reason === 'string'
            ? request.reason
            : undefined,
        createdAt,
        expiresAt: createdAt + INTERACTION_TTL_MS,
        signal: request?.signal,
        resolved: false,
        resolve,
        timer: undefined,
        onAbort: undefined,
      }
      const settle = (outcome, decidedBy) => this.settleApproval(entry, outcome, decidedBy)
      entry.settle = settle
      entry.timer = setTimeout(() => settle('cancelled', 'timeout'), INTERACTION_HARD_TIMEOUT_MS)
      if (typeof entry.timer?.unref === 'function') entry.timer.unref()
      if (request?.signal !== undefined && typeof request.signal.addEventListener === 'function') {
        entry.onAbort = () => settle('cancelled', 'aborted')
        request.signal.addEventListener('abort', entry.onAbort, { once: true })
        this.disposers.push(() => request.signal.removeEventListener?.('abort', entry.onAbort))
      }
      this.approvals.set(id, entry)
      this.store.publish('approval', { approval: this.approvalView(entry) })
      this.store.publish('interaction-changed', { sessionId })
    })
  }

  /**
   * Settle one pending approval exactly once.
   * @param {object} entry pending approval.
   * @param {string} outcome Host `ApprovalOutcome`.
   * @param {'phone'|'timeout'|'aborted'|'disposed'} decidedBy decision source.
   * @returns {void}
   */
  settleApproval(entry, outcome, decidedBy) {
    if (entry.resolved) return
    entry.resolved = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    if (entry.onAbort !== undefined) {
      try {
        entry.signal?.removeEventListener?.('abort', entry.onAbort)
      } catch {
        // The request may already be torn down.
      }
    }
    this.approvals.delete(entry.id)
    try {
      entry.resolve(outcome)
    } catch {
      /* settle races must never surface */
    }
    const decision = outcome === 'allowed-once' ? 'allow' : outcome === 'rejected' ? 'deny' : 'cancelled'
    this.store.publish('approval.resolved', { id: entry.id, decision, decidedBy })
    this.store.publish('interaction-changed', { sessionId: entry.sessionId })
  }

  /**
   * Answer one pending approval from the phone.
   * @param {string} id protocol approval id.
   * @param {'allow'|'deny'} decision phone decision.
   * @returns {{ok: true}} acknowledgement.
   */
  answerApproval(id, decision) {
    const entry = this.approvals.get(String(id))
    if (entry === undefined) throw new GatewayError(409, 'conflict', 'the approval is no longer pending')
    const outcome = decision === 'allow' ? 'allowed-once' : 'rejected'
    this.settleApproval(entry, outcome, 'phone')
    return { ok: true }
  }

  /**
   * Protocol view of one pending approval.
   * @param {object} entry pending approval.
   * @returns {object} ApprovalRequest.
   */
  approvalView(entry) {
    const cache = this.store.transcript(entry.sessionId)
    let args = undefined
    if (entry.callId !== undefined && cache.loaded) {
      const call = cache.events.find((event) => event.type === 'tool/call' && String(event.data?.callId) === entry.callId)
      if (call !== undefined) {
        try {
          args = JSON.parse(String(call.data?.arguments ?? '{}'))
        } catch {
          args = undefined
        }
      }
    }
    return {
      id: entry.id,
      sessionId: entry.sessionId,
      createdAt: entry.createdAt,
      title: `允许执行 ${entry.toolName}？`,
      toolName: entry.toolName,
      ...(entry.reason === undefined ? {} : { description: entry.reason }),
      options: [
        { id: 'allow', label: '允许', kind: 'allow' },
        { id: 'deny', label: '拒绝', kind: 'deny' },
      ],
      ...(args === undefined ? {} : { details: { args } }),
      expiresAt: entry.expiresAt,
    }
  }

  // ---------------------------------------------------------------------------
  // Questions
  // ---------------------------------------------------------------------------

  /**
   * Cordis `user-questions/request` waterfall listener.
   * @param {object} request question request (`questions`, `agent`, `signal`, `wait`).
   * @param {() => Promise<object>} next downstream answerer.
   * @returns {Promise<object>} one AskUserQuestionAnswer.
   */
  onQuestionRequest(request, next) {
    try {
      if (request?.signal?.aborted === true) return Promise.reject(abortedQuestionError())
      const takeover = this.shouldTakeOver()
      this.log(
        'info',
        `[dsh-remote] user-questions/request session=${String(request?.agent?.session?.id ?? '?')} phone=${String(this.hasPhone())} desktopLive=${String(this.bridge.hasLiveClient())} takeover=${String(takeover)}`,
      )
      if (!takeover) return next()
      return this.takeOverQuestion(request)
    } catch (error) {
      this.log('warn', `[dsh-remote] question answerer failed: ${String(error)}`)
      return next()
    }
  }

  /**
   * Register one question batch for the phone and wait for its answer.
   * @param {object} request question request.
   * @returns {Promise<object>} structured answer.
   */
  takeOverQuestion(request) {
    const rawQuestions = Array.isArray(request?.questions) ? request.questions : []
    const sessionId = String(request?.agent?.session?.id ?? request?.agent?.id ?? '')
    const callId = typeof request?.wait?.callId === 'string' ? request.wait.callId : undefined
    const id = callId ?? `q_${randomUUID()}`
    const createdAt = Date.now()
    /** @type {Array<{id: string, question: string, header?: string, options: Array<{id: string, label: string, description?: string}>, multiSelect: boolean}>} */
    const questions = rawQuestions.map((question, index) => ({
      id: String(question.id ?? `q${index}`),
      question: String(question.question ?? ''),
      ...(typeof question.header === 'string' ? { header: question.header } : {}),
      options: (Array.isArray(question.options) ? question.options : []).map((option, optionIndex) => ({
        id: `o${optionIndex}`,
        label: String(option.label ?? ''),
        ...(typeof option.description === 'string' ? { description: option.description } : {}),
      })),
      multiSelect: question.multiSelect === true,
      ...(typeof question.detail === 'string' ? { detail: question.detail } : {}),
    }))
    return new Promise((resolve, reject) => {
      const entry = {
        id,
        callId,
        sessionId,
        createdAt,
        expiresAt: createdAt + INTERACTION_TTL_MS,
        questions,
        rawQuestions,
        signal: request?.signal,
        resolved: false,
        resolve,
        reject,
        timer: undefined,
        onAbort: undefined,
      }
      entry.timer = setTimeout(() => this.settleQuestion(entry, undefined, true), INTERACTION_HARD_TIMEOUT_MS)
      if (typeof entry.timer?.unref === 'function') entry.timer.unref()
      if (request?.signal !== undefined && typeof request.signal.addEventListener === 'function') {
        entry.onAbort = () => this.settleQuestion(entry, undefined, true)
        request.signal.addEventListener('abort', entry.onAbort, { once: true })
      }
      this.questions.set(id, entry)
      this.store.publish('question', { question: this.questionView(entry) })
      this.store.publish('interaction-changed', { sessionId })
    })
  }

  /**
   * Settle one pending question exactly once.
   * @param {object} entry pending question.
   * @param {object} [answer] structured answer.
   * @param {boolean} [cancelled] cancellation state.
   * @returns {void}
   */
  settleQuestion(entry, answer, cancelled = false) {
    if (entry.resolved) return
    entry.resolved = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    if (entry.onAbort !== undefined) {
      try {
        entry.signal?.removeEventListener?.('abort', entry.onAbort)
      } catch {
        // Already gone.
      }
    }
    this.questions.delete(entry.id)
    if (answer === undefined) entry.reject(abortedQuestionError())
    else entry.resolve(answer)
    this.store.publish('question.resolved', { id: entry.id, cancelled })
    this.store.publish('interaction-changed', { sessionId: entry.sessionId })
  }

  /**
   * Answer one pending question from the phone.
   * @param {string} id protocol question id.
   * @param {Array<{questionId: string, selected: string[], custom?: string}>} answers phone answers.
   * @returns {{ok: true}} acknowledgement.
   */
  answerQuestion(id, answers) {
    const entry = this.questions.get(String(id))
    if (entry === undefined) throw new GatewayError(409, 'conflict', 'the question is no longer pending')
    if (!Array.isArray(answers)) throw new GatewayError(400, 'invalid_request', 'answers must be an array')
    const byId = new Map()
    for (const answer of answers) {
      const questionId = String(answer?.questionId ?? answer?.id ?? '')
      if (questionId === '') throw new GatewayError(400, 'invalid_request', 'every answer needs a questionId')
      if (byId.has(questionId)) throw new GatewayError(400, 'invalid_request', `duplicate answer for question "${questionId}"`)
      byId.set(questionId, answer)
    }
    const structured = []
    for (const question of entry.questions) {
      const answer = byId.get(question.id)
      if (answer === undefined) throw new GatewayError(400, 'invalid_request', `question "${question.id}" is not answered`)
      byId.delete(question.id)
      const labels = Array.isArray(answer.selected) ? answer.selected.map(String) : []
      const selectedLabels = labels.map((id) => {
        const option = question.options.find((candidate) => candidate.id === id || candidate.label === id)
        if (option === undefined) throw new GatewayError(400, 'invalid_request', `unknown option "${id}" for question "${question.id}"`)
        return option.label
      })
      const custom = typeof answer.custom === 'string' ? answer.custom.trim() : ''
      if (custom === '' && selectedLabels.length === 0) {
        throw new GatewayError(400, 'invalid_request', `question "${question.id}" needs a selection or custom text`)
      }
      if (question.multiSelect === true) {
        structured.push({
          id: question.id,
          selected: selectedLabels,
          ...(custom === '' ? {} : { custom }),
        })
      } else {
        structured.push({
          id: question.id,
          selected: custom === '' ? selectedLabels.slice(0, 1) : [],
          ...(custom === '' ? {} : { custom }),
        })
      }
    }
    if (byId.size > 0) throw new GatewayError(400, 'invalid_request', 'answers name unknown questions')
    this.settleQuestion(entry, { answers: structured }, false)
    return { ok: true }
  }

  /**
   * Protocol view of one pending question.
   * @param {object} entry pending question.
   * @returns {object} QuestionRequest.
   */
  questionView(entry) {
    return {
      id: entry.id,
      sessionId: entry.sessionId,
      createdAt: entry.createdAt,
      questions: entry.questions.map((question) => ({
        id: question.id,
        ...(question.header === undefined ? {} : { header: question.header }),
        question: question.question,
        ...(question.detail === undefined ? {} : { detail: question.detail }),
        multiSelect: question.multiSelect,
        options: question.options.map((option) => ({
          id: option.id,
          label: option.label,
          ...(option.description === undefined ? {} : { description: option.description }),
        })),
        allowCustom: true,
      })),
      expiresAt: entry.expiresAt,
    }
  }

  /**
   * Pending interactions of one session in protocol view shape.
   * @param {string} sessionId Session identity.
   * @returns {{approvals: object[], questions: object[]}} pending views.
   */
  pendingFor(sessionId) {
    const approvals = [...this.approvals.values()].filter((entry) => entry.sessionId === sessionId)
    const questions = [...this.questions.values()].filter((entry) => entry.sessionId === sessionId)
    return { approvals, questions }
  }
}
