/**
 * Session event log → protocol render model (`MessageItem` / `Block`).
 *
 * This module is pure: it takes raw DSH `SessionEvent`s plus a few injected
 * facts (attachment URL builder, live streaming partial) and returns the
 * protocol's §6 structures. Nothing here touches the network or the Host
 * services, so it can be unit-tested with fixtures.
 *
 * DSH rules this fold honors (app.asar dsh-session 0.2.2):
 * - the human transcript projects **append-origin** surface events; a landed
 *   `surfaceOp: {op:'replace'}` copy is model-only and must not be rendered;
 * - `assistant/message.content` carries the ordered blocks, including
 *   `tool-call` blocks whose results arrive as separate `tool/result` events;
 * - live assistant output is not a durable event stream — it arrives as
 *   `assistant-stream` chunks, so an open step is rendered from the caller's
 *   live accumulator (`options.partial`).
 * @module dsh-remote/transcript
 */

/** Cap applied to one tool call's serialized arguments. */
export const TOOL_INPUT_MAX_CHARS = 8 * 1024

/** Cap applied to one tool call's rendered output. */
export const TOOL_OUTPUT_MAX_CHARS = 16 * 1024

/** Cap applied to one user/assistant text block. */
const TEXT_BLOCK_MAX_CHARS = 64 * 1024

/** Cap applied to one plugin context block. */
const CONTEXT_MAX_CHARS = 4096

/** Preview length bound from PROTOCOL §2.1. */
export const PREVIEW_MAX_CHARS = 140

/** Role labels for previews. */
const PREVIEW_ROLES = new Set(['user', 'assistant', 'system'])

/**
 * Truncate one string to a code-point bound.
 * @param {string} text source text.
 * @param {number} max maximum code points.
 * @returns {string} truncated text.
 */
export function truncateText(text, max) {
  if (typeof text !== 'string') return ''
  if (text.length <= max) return text
  let count = 0
  let end = 0
  for (const codePoint of text) {
    if (count === max) break
    count += 1
    end += codePoint.length
  }
  return `${text.slice(0, end)}…`
}

/**
 * Strip common Markdown syntax for a one-line list preview.
 * @param {string} text Markdown-ish text.
 * @returns {string} plain text.
 */
export function stripMarkdown(text) {
  if (typeof text !== 'string' || text === '') return ''
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, ' ')
    .replace(/\|/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/^\s{0,3}\d+[.)]\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/^[-=]{3,}\s*$/gm, ' ')
    .replace(/<[^>]{1,200}>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Build a one-line preview from one message item.
 * @param {object} item protocol message item.
 * @returns {string} preview text.
 */
export function previewOfItem(item) {
  for (const block of item?.blocks ?? []) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
      return truncateText(stripMarkdown(block.text), PREVIEW_MAX_CHARS)
    }
    if (block.type === 'notice' && typeof block.text === 'string' && block.text.trim() !== '') {
      return truncateText(stripMarkdown(block.text), PREVIEW_MAX_CHARS)
    }
    if (block.type === 'image') return '[图片]'
    if (block.type === 'file') return `[文件] ${block.attachment?.name ?? ''}`.trim()
    if (block.type === 'tool') {
      const label = typeof block.summary === 'string' && block.summary !== ''
        ? block.summary
        : typeof block.title === 'string' && block.title !== ''
          ? block.title
          : block.name
      return truncateText(stripMarkdown(String(label ?? 'tool')), PREVIEW_MAX_CHARS)
    }
  }
  return ''
}

/**
 * Deterministic item identity for one assistant step.
 * @param {number} turn turn number.
 * @param {number} step step number.
 * @returns {string} item id.
 */
export function assistantItemId(turn, step) {
  return `a${turn}.${step}`
}

/**
 * Whether one session event entered the human transcript surface.
 *
 * Replacement copies (`surfaceOp.op === 'replace'`) shadow history the reader
 * already saw; PROTOCOL clients must keep the append-origin conversation.
 * @param {object} event raw session event.
 * @returns {boolean} true when the event should be projected.
 */
function isRenderableSurfaceEvent(event) {
  const surfaceOp = event?.surfaceOp
  if (surfaceOp === undefined || surfaceOp === 'append') return true
  return surfaceOp?.op !== 'replace'
}

/**
 * Guess a mime type from a file name.
 * @param {string} name file name.
 * @returns {string} mime type.
 */
export function guessMime(name) {
  const lower = String(name ?? '').toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.json')) return 'application/json'
  if (lower.endsWith('.md')) return 'text/markdown'
  if (lower.endsWith('.txt')) return 'text/plain'
  if (lower.endsWith('.zip')) return 'application/zip'
  if (lower.endsWith('.apk')) return 'application/vnd.android.package-archive'
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  return 'application/octet-stream'
}

/**
 * One single-line summary of a tool call for the collapsed card.
 * @param {string} name tool name.
 * @param {string} argsJson raw argument JSON string.
 * @returns {string} summary line.
 */
export function summarizeToolCall(name, argsJson) {
  let parsed
  try {
    parsed = JSON.parse(argsJson)
  } catch {
    return truncateText(name, 80)
  }
  if (parsed === null || typeof parsed !== 'object') return truncateText(name, 80)
  const candidates = ['command', 'file_path', 'path', 'pattern', 'query', 'url', 'description', 'title', 'prompt']
  for (const key of candidates) {
    const value = Reflect.get(parsed, key)
    if (typeof value === 'string' && value.trim() !== '') {
      return truncateText(`${name}: ${value.replace(/\s+/g, ' ').trim()}`, 160)
    }
  }
  return truncateText(name, 80)
}

/**
 * Extract the plain text of a message's content blocks.
 * @param {object[]} content content blocks.
 * @returns {string} joined text.
 */
export function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Build one protocol attachment reference.
 * @param {object} ref DSH attachment reference.
 * @param {'image'|'file'} kind attachment kind.
 * @param {{attachmentUrl?: (descriptor: object) => string}} options fold options.
 * @param {string} sessionId owning session.
 * @returns {object} protocol `AttachmentRef`.
 */
function attachmentRefOf(ref, kind, options, sessionId) {
  const id = String(ref?.attachmentId ?? '')
  const descriptor = { kind, sessionId, ref, id }
  const url = typeof options.attachmentUrl === 'function' ? options.attachmentUrl(descriptor) : ''
  if (kind === 'image') {
    return {
      id,
      kind: 'image',
      name: typeof ref?.name === 'string' ? ref.name : id,
      mime: typeof ref?.mediaType === 'string' ? ref.mediaType : 'image/png',
      size: Number.isFinite(ref?.bytes) ? ref.bytes : 0,
      width: Number.isFinite(ref?.width) ? ref.width : 0,
      height: Number.isFinite(ref?.height) ? ref.height : 0,
      url,
    }
  }
  return {
    id,
    kind: 'file',
    name: typeof ref?.name === 'string' ? ref.name : id,
    mime: guessMime(ref?.name),
    size: Number.isFinite(ref?.bytes) ? ref.bytes : 0,
    url,
  }
}

/**
 * Map one LLM content block onto protocol blocks.
 * @param {object} block DSH content block.
 * @param {object} context mapping context.
 * @returns {object | null} protocol block or null to skip.
 */
function contentBlockOf(block, context) {
  switch (block?.type) {
    case 'text':
      return { type: 'text', text: truncateText(String(block.text ?? ''), TEXT_BLOCK_MAX_CHARS) }
    case 'reasoning':
      return { type: 'reasoning', text: truncateText(String(block.text ?? ''), TEXT_BLOCK_MAX_CHARS) }
    case 'image':
      return { type: 'image', attachment: attachmentRefOf(block.attachment, 'image', context.options, context.sessionId) }
    case 'file':
      return { type: 'file', attachment: attachmentRefOf(block.attachment, 'file', context.options, context.sessionId) }
    case 'tool-call':
      return context.toolBlockOf(block)
    default:
      return null
  }
}

/**
 * Build one protocol tool block from a call block plus its result.
 * @param {object} block `tool-call` content block.
 * @param {object} context mapping context.
 * @returns {object} protocol tool block.
 */
function makeToolBlock(block, context) {
  const callId = String(block.id ?? '')
  const call = context.calls.get(callId)
  const result = context.results.get(callId)
  const callView = context.viewOf('call', callId)
  const resultView = context.viewOf('result', callId)
  const title = typeof callView?.title === 'string' && callView.title !== ''
    ? callView.title
    : summarizeToolCall(String(block.name ?? ''), String(block.arguments ?? ''))
  const isError = result?.isError === true || result?.error !== undefined
  const missing = result === undefined
  const status = !missing ? (isError ? 'error' : 'ok') : context.turnOpen ? 'running' : 'cancelled'
  const summary = typeof callView?.title === 'string' && callView.title !== ''
    ? truncateText(callView.title, 160)
    : summarizeToolCall(String(block.name ?? ''), String(block.arguments ?? ''))
  const outputText = result === undefined
    ? ''
    : typeof resultView?.output === 'string' && resultView.output !== ''
      ? resultView.output
      : result.text
  const inputJson = (() => {
    if (callView?.rawInput !== undefined) {
      try {
        return JSON.stringify(callView.rawInput)
      } catch {
        return String(block.arguments ?? '')
      }
    }
    return String(block.arguments ?? '')
  })()
  return {
    type: 'tool',
    callId,
    name: String(block.name ?? call?.name ?? 'tool'),
    title: truncateText(title, 160),
    status,
    summary,
    input: truncateText(inputJson, TOOL_INPUT_MAX_CHARS),
    output: truncateText(outputText, TOOL_OUTPUT_MAX_CHARS),
    truncated: inputJson.length > TOOL_INPUT_MAX_CHARS || outputText.length > TOOL_OUTPUT_MAX_CHARS,
    startedAt: Number.isFinite(call?.time) ? call.time : undefined,
    endedAt: Number.isFinite(result?.time) ? result.time : undefined,
  }
}

/**
 * Collect tool call/result facts and presentation views from the event window.
 * @param {object[]} events raw session events.
 * @param {Map<string, object>} views tool event views by `kind:callId`.
 * @returns {{calls: Map<string, object>, results: Map<string, object>, openTurns: Set<number>, lastTurn: number}} facts.
 */
function collectToolFacts(events, views) {
  const calls = new Map()
  const results = new Map()
  const openTurns = new Set()
  let lastTurn = -1
  for (const event of events) {
    switch (event?.type) {
      case 'turn/start': {
        const turn = Number(event.data?.turn)
        if (Number.isFinite(turn)) {
          openTurns.add(turn)
          lastTurn = Math.max(lastTurn, turn)
        }
        break
      }
      case 'turn/end': {
        const turn = Number(event.data?.turn)
        if (Number.isFinite(turn)) openTurns.delete(turn)
        break
      }
      case 'tool/call': {
        const data = event.data ?? {}
        calls.set(String(data.callId), {
          name: String(data.name ?? 'tool'),
          arguments: String(data.arguments ?? ''),
          time: Number(event.time),
          turn: Number(data.turn),
          step: Number(data.step),
        })
        break
      }
      case 'tool/result': {
        const data = event.data ?? {}
        const message = data.message ?? {}
        const isError = message.isError === true || data.error !== undefined
        results.set(String(message.toolCallId ?? message.source?.callId ?? ''), {
          isError,
          text: textOfContent(message.content),
          time: Number(event.time),
          error: data.error,
        })
        break
      }
      default:
        break
    }
    if (event?.type === 'session/event') {
      // DSH never nests session events; this branch only documents the absence.
      continue
    }
  }
  void views
  return { calls, results, openTurns, lastTurn }
}

/**
 * Build the live streaming item for one open assistant step.
 * @param {{turn: number, step: number, blocks: object[], startedAt?: number} | undefined} partial live partial.
 * @returns {object | null} streaming item or null.
 */
function streamingItemOf(partial) {
  if (partial === undefined || partial === null) return null
  const blocks = Array.isArray(partial.blocks) ? partial.blocks : []
  if (blocks.length === 0) return null
  const hasContent = blocks.some((block) => block.type === 'text' && block.text !== '')
    || blocks.some((block) => block.type === 'reasoning')
    || blocks.some((block) => block.type === 'tool')
  if (!hasContent) return null
  return {
    id: assistantItemId(Number(partial.turn), Number(partial.step)),
    seq: Number.isFinite(partial.seq) ? partial.seq : 0,
    role: 'assistant',
    at: Number.isFinite(partial.startedAt) ? partial.startedAt : Date.now(),
    status: 'streaming',
    blocks,
    meta: {},
  }
}

/**
 * Whether one injected `user/message` context row is a real user-facing notice.
 * @param {object} source message source.
 * @returns {boolean} true for notice-form context with a summary.
 */
function isEssentialNotice(source) {
  return source?.form === 'notice' && typeof source?.summary === 'string' && source.summary.trim() !== ''
}

/**
 * Fold one event window into protocol message items.
 * @param {object[]} events raw session events in ascending seq order.
 * @param {object} options fold options.
 * @param {string} options.sessionId owning session id.
 * @param {'essential'|'all'} [options.notices] injected-context policy; `essential` hides
 *   the system prompt, runtime context and skill catalogs the desktop never shows.
 * @param {(descriptor: object) => string} [options.attachmentUrl] attachment URL builder.
 * @param {(kind: 'call'|'result', callId: string) => object | undefined} [options.toolView] presentation view lookup.
 * @param {{turn: number, step: number, blocks: object[], startedAt?: number, seq?: number}} [options.partial] live open-step partial.
 * @returns {{items: object[], deliverables: object[], title: string|undefined, model: object|undefined, preview: string|null, lastRole: string|null}} fold result.
 */
export function foldTranscript(events, options) {
  const list = Array.isArray(events) ? events.filter((event) => event !== null && typeof event === 'object') : []
  const noticeMode = options?.notices === 'all' ? 'all' : 'essential'
  const toolView = typeof options?.toolView === 'function' ? options.toolView : () => undefined
  const facts = collectToolFacts(list, new Map())
  const context = {
    sessionId: String(options?.sessionId ?? ''),
    options,
    calls: facts.calls,
    results: facts.results,
    turnOpen: facts.openTurns.size > 0,
    viewOf: toolView,
    toolBlockOf: (block) => makeToolBlock(block, context),
  }
  /** @type {object[]} */
  const items = []
  /** @type {Map<string, object>} */
  const itemById = new Map()
  /** @type {Map<string, string>} slash-command names by commandId (run → done pairing). */
  const commands = new Map()
  const deliverables = []
  let title
  let model
  let lastTurnEndSeq = -1
  const pushItem = (item) => {
    if (itemById.has(item.id)) {
      const existing = itemById.get(item.id)
      Object.assign(existing, item)
      return existing
    }
    items.push(item)
    itemById.set(item.id, item)
    return item
  }
  for (const event of list) {
    const data = event.data
    switch (event.type) {
      case 'user/message': {
        if (!isRenderableSurfaceEvent(event)) break
        const message = data ?? {}
        const source = message.source ?? {}
        const content = Array.isArray(message.content) ? message.content : []
        if (source.kind === 'user') {
          const blocks = []
          for (const block of content) {
            const mapped = contentBlockOf(block, context)
            if (mapped !== null) blocks.push(mapped)
          }
          pushItem({
            id: `u${event.seq}`,
            seq: event.seq,
            role: 'user',
            at: event.time,
            status: 'complete',
            blocks,
            meta: {},
          })
          break
        }
        const noticeText = source.form === 'notice' && typeof source.summary === 'string'
          ? source.summary
          : truncateText(textOfContent(content) || `[${String(source.kind ?? 'context')}]`, CONTEXT_MAX_CHARS)
        if (noticeMode !== 'all' && !isEssentialNotice(source)) {
          // Injected runtime context, system reminders, skill catalogs and the
          // relayed system prompt are model input, not conversation history.
          break
        }
        pushItem({
          id: `s${event.seq}`,
          seq: event.seq,
          role: 'system',
          at: event.time,
          status: 'complete',
          blocks: [{ type: 'notice', level: 'info', text: noticeText }],
          meta: { source: String(source.kind ?? 'context') },
        })
        break
      }
      case 'system/message': {
        if (!isRenderableSurfaceEvent(event)) break
        if (noticeMode !== 'all') break
        const message = data?.message ?? {}
        const text = truncateText(textOfContent(message.content), CONTEXT_MAX_CHARS)
        if (text === '') break
        pushItem({
          id: `s${event.seq}`,
          seq: event.seq,
          role: 'system',
          at: event.time,
          status: 'complete',
          blocks: [{ type: 'notice', level: 'info', text }],
          meta: {},
        })
        break
      }
      case 'developer/message':
        break
      case 'assistant/message': {
        if (!isRenderableSurfaceEvent(event)) break
        const message = data?.message ?? {}
        const content = Array.isArray(message.content) ? message.content : []
        const blocks = []
        for (const block of content) {
          const mapped = contentBlockOf(block, context)
          if (mapped !== null) blocks.push(mapped)
        }
        if (blocks.length === 0) break
        const turn = Number(data?.turn)
        const step = Number(data?.step)
        const usage = data?.usage
        pushItem({
          id: assistantItemId(turn, step),
          seq: event.seq,
          role: 'assistant',
          at: event.time,
          status: 'complete',
          blocks,
          meta: {
            ...(typeof message.source?.model === 'string' ? { model: message.source.model } : {}),
            ...(typeof message.source?.provider === 'string' ? { provider: message.source.provider } : {}),
            ...(Number.isFinite(usage?.inputTokens) ? { tokensIn: usage.inputTokens } : {}),
            ...(Number.isFinite(usage?.outputTokens) ? { tokensOut: usage.outputTokens } : {}),
          },
        })
        break
      }
      case 'tool/result': {
        if (!isRenderableSurfaceEvent(event)) break
        const message = data?.message ?? {}
        const callId = String(message.toolCallId ?? message.source?.callId ?? '')
        const covered = items.some((item) => item.blocks.some((block) => block.type === 'tool' && block.callId === callId))
        if (covered || callId === '') break
        const turn = Number(data?.turn)
        const step = Number(data?.step)
        const existing = itemById.get(assistantItemId(turn, step))
        const result = facts.results.get(callId)
        const call = facts.calls.get(callId)
        const block = {
          type: 'tool',
          callId,
          name: call?.name ?? 'tool',
          title: summarizeToolCall(call?.name ?? 'tool', call?.arguments ?? ''),
          status: result?.isError === true ? 'error' : 'ok',
          summary: summarizeToolCall(call?.name ?? 'tool', call?.arguments ?? ''),
          input: truncateText(String(call?.arguments ?? ''), TOOL_INPUT_MAX_CHARS),
          output: truncateText(String(result?.text ?? ''), TOOL_OUTPUT_MAX_CHARS),
          truncated: String(result?.text ?? '').length > TOOL_OUTPUT_MAX_CHARS,
          startedAt: call?.time,
          endedAt: event.time,
        }
        if (existing !== undefined) {
          existing.blocks.push(block)
        } else {
          pushItem({
            id: assistantItemId(turn, step),
            seq: event.seq,
            role: 'assistant',
            at: event.time,
            status: 'complete',
            blocks: [block],
            meta: {},
          })
        }
        break
      }
      case 'turn/end': {
        lastTurnEndSeq = event.seq
        const reason = data?.reason ?? {}
        if (reason.kind === 'error') {
          const message = reason.error?.message ?? 'the turn failed'
          pushItem({
            id: `n${event.seq}`,
            seq: event.seq,
            role: 'system',
            at: event.time,
            status: 'error',
            blocks: [{ type: 'notice', level: 'error', text: truncateText(String(message), 800) }],
            meta: {},
          })
        } else if (reason.kind === 'max-tokens') {
          pushItem({
            id: `n${event.seq}`,
            seq: event.seq,
            role: 'system',
            at: event.time,
            status: 'complete',
            blocks: [{ type: 'notice', level: 'warn', text: '输出达到长度上限' }],
            meta: {},
          })
        }
        break
      }
      case 'compaction/summary': {
        const summary = stripMarkdown(textOfContent(data?.summary))
        pushItem({
          id: `c${event.seq}`,
          seq: event.seq,
          role: 'system',
          at: event.time,
          status: 'complete',
          blocks: [{ type: 'notice', level: 'info', text: summary === '' ? '上下文已压缩' : `上下文已压缩：${truncateText(summary, 160)}` }],
          meta: {},
        })
        break
      }
      case 'llm/retry': {
        pushItem({
          id: `n${event.seq}`,
          seq: event.seq,
          role: 'system',
          at: event.time,
          status: 'complete',
          blocks: [{ type: 'notice', level: 'warn', text: '模型请求失败，正在重试' }],
          meta: {},
        })
        break
      }
      case 'command/run': {
        const commandId = String(data?.commandId ?? '')
        if (commandId === '') break
        const name = String(data?.name ?? 'command')
        commands.set(commandId, name)
        pushItem({
          id: `cmd_${commandId}`,
          seq: event.seq,
          role: 'system',
          at: event.time,
          status: 'running',
          blocks: [{ type: 'notice', level: 'info', text: `/${name} 执行中…` }],
          meta: { commandId },
        })
        break
      }
      case 'command/done': {
        const commandId = String(data?.commandId ?? '')
        if (commandId === '') break
        const name = commands.get(commandId) ?? String(data?.name ?? 'command')
        const kind = String(data?.kind ?? 'success')
        const text = truncateText(stripMarkdown(String(data?.text ?? '')).trim(), 400)
        const notice = kind === 'error'
          ? `/${name} 失败：${text === '' ? '执行失败' : text}`
          : text === ''
            ? `/${name} 已完成`
            : `/${name} 已完成：${text}`
        pushItem({
          id: `cmd_${commandId}`,
          role: 'system',
          at: event.time,
          status: kind === 'error' ? 'error' : 'complete',
          blocks: [{ type: 'notice', level: kind === 'error' ? 'error' : 'info', text: notice }],
          meta: { commandId },
        })
        break
      }
      case 'session/title': {
        if (typeof data?.title === 'string' && data.title !== '') title = data.title
        break
      }
      case 'model/selection': {
        if (typeof data?.provider === 'string' && typeof data?.model === 'string') {
          model = {
            provider: data.provider,
            model: data.model,
            ...(typeof data.reasoningEffort === 'string' ? { reasoningEffort: data.reasoningEffort } : {}),
          }
        }
        break
      }
      case 'request/context': {
        if (typeof data?.provider === 'string' && typeof data?.model === 'string') {
          model = { ...(model ?? {}), provider: data.provider, model: data.model }
        }
        break
      }
      case 'deliverables/presented': {
        const files = Array.isArray(data?.files) ? data.files : []
        deliverables.push({
          turn: Number.isFinite(data?.turn) ? data.turn : lastTurnEndSeq,
          callId: String(data?.callId ?? ''),
          at: event.time,
          files: files.filter((file) => typeof file?.path === 'string' && file.path !== ''),
        })
        break
      }
      default:
        break
    }
  }
  const partialItem = streamingItemOf(options?.partial)
  if (partialItem !== null) {
    const existing = itemById.get(partialItem.id)
    if (existing === undefined) {
      items.push(partialItem)
      itemById.set(partialItem.id, partialItem)
    }
  }
  let preview = null
  let lastRole = null
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (PREVIEW_ROLES.has(item.role) === false) continue
    const text = previewOfItem(item)
    if (text !== '') {
      preview = text
      lastRole = item.role
      break
    }
    if (lastRole === null) lastRole = item.role
  }
  return { items, deliverables, title, model, preview, lastRole }
}

/**
 * Accumulate live assistant-stream chunks into protocol blocks.
 */
export class BlockAccumulator {
  constructor() {
    /** @type {Map<number, object>} */
    this.slots = new Map()
    /** @type {Map<number, string>} */
    this.order = new Map()
    this.nextOrder = 0
  }

  /**
   * Read the insertion order of one block index.
   * @param {number} index stream block index.
   * @returns {number} order key.
   */
  orderOf(index) {
    let order = this.order.get(index)
    if (order === undefined) {
      order = this.nextOrder
      this.nextOrder += 1
      this.order.set(index, order)
    }
    return order
  }

  /**
   * One slot for a block index.
   * @param {number} index stream block index.
   * @returns {object} slot.
   */
  slotOf(index) {
    let slot = this.slots.get(index)
    if (slot === undefined) {
      slot = { kind: 'text', text: '', args: '', name: '', callId: '' }
      this.slots.set(index, slot)
      this.orderOf(index)
    }
    return slot
  }

  /**
   * Fold one raw stream chunk.
   * @param {object} chunk DSH `StreamChunk`.
   * @returns {void}
   */
  push(chunk) {
    if (chunk === null || typeof chunk !== 'object') return
    const index = Number.isFinite(chunk.index) ? chunk.index : 0
    switch (chunk.type) {
      case 'block-start': {
        const slot = this.slotOf(index)
        slot.kind = chunk.blockType === 'reasoning' ? 'reasoning' : chunk.blockType === 'tool-call' ? 'tool-call' : 'text'
        break
      }
      case 'text-delta': {
        const slot = this.slotOf(index)
        slot.kind = 'text'
        slot.text += String(chunk.text ?? '')
        break
      }
      case 'reasoning-delta': {
        const slot = this.slotOf(index)
        slot.kind = 'reasoning'
        slot.text += String(chunk.text ?? '')
        break
      }
      case 'tool-call-delta': {
        const slot = this.slotOf(index)
        slot.kind = 'tool-call'
        if (typeof chunk.id === 'string') slot.callId = chunk.id
        if (typeof chunk.name === 'string' && chunk.name !== '') slot.name = chunk.name
        slot.args += String(chunk.argumentsDelta ?? '')
        break
      }
      case 'block-end': {
        const block = chunk.block ?? {}
        const slot = this.slotOf(index)
        if (block.type === 'text') {
          slot.kind = 'text'
          slot.text = String(block.text ?? slot.text)
        } else if (block.type === 'reasoning') {
          slot.kind = 'reasoning'
          slot.text = String(block.text ?? slot.text)
        } else if (block.type === 'tool-call') {
          slot.kind = 'tool-call'
          slot.callId = String(block.id ?? slot.callId)
          slot.name = String(block.name ?? slot.name)
          slot.args = String(block.arguments ?? slot.args)
        }
        break
      }
      default:
        break
    }
  }

  /** Drop every accumulated block. @returns {void} */
  reset() {
    this.slots.clear()
    this.order.clear()
    this.nextOrder = 0
  }

  /**
   * Materialize the ordered protocol blocks (streaming status).
   * @returns {object[]} blocks.
   */
  blocks() {
    const entries = [...this.slots.entries()]
      .sort((left, right) => this.orderOf(left[0]) - this.orderOf(right[0]))
    const blocks = []
    for (const [, slot] of entries) {
      if (slot.kind === 'text' && slot.text !== '') {
        blocks.push({ type: 'text', text: slot.text })
      } else if (slot.kind === 'reasoning' && slot.text !== '') {
        blocks.push({ type: 'reasoning', text: slot.text })
      } else if (slot.kind === 'tool-call' && slot.args !== '') {
        blocks.push({
          type: 'tool',
          callId: slot.callId,
          name: slot.name === '' ? 'tool' : slot.name,
          title: summarizeToolCall(slot.name === '' ? 'tool' : slot.name, slot.args),
          status: 'running',
          summary: summarizeToolCall(slot.name === '' ? 'tool' : slot.name, slot.args),
          input: truncateText(slot.args, TOOL_INPUT_MAX_CHARS),
          output: '',
          truncated: slot.args.length > TOOL_INPUT_MAX_CHARS,
        })
      }
    }
    return blocks
  }
}

/**
 * Fold a committed `assistant/message.stream` record list into protocol blocks.
 * @param {object[]} records DSH `AssistantStreamRecord[]`.
 * @returns {object[]} protocol blocks.
 */
export function blocksFromStreamRecords(records) {
  const accumulator = new BlockAccumulator()
  if (!Array.isArray(records)) return []
  for (const record of records) {
    if (record === null || typeof record !== 'object') continue
    switch (record.type) {
      case 'text-chunks':
      case 'reasoning-chunks': {
        accumulator.push({ type: 'block-start', index: record.index, blockType: record.type === 'text-chunks' ? 'text' : 'reasoning' })
        accumulator.push({
          type: record.type === 'text-chunks' ? 'text-delta' : 'reasoning-delta',
          index: record.index,
          text: Array.isArray(record.texts) ? record.texts.join('') : '',
        })
        break
      }
      case 'tool-call-chunks': {
        accumulator.push({ type: 'block-start', index: record.index, blockType: 'tool-call' })
        accumulator.push({
          type: 'tool-call-delta',
          index: record.index,
          id: record.id,
          name: record.name,
          argumentsDelta: Array.isArray(record.args) ? record.args.join('') : '',
        })
        break
      }
      case 'chunk': {
        accumulator.push(record.chunk)
        break
      }
      default:
        break
    }
  }
  return accumulator.blocks()
}
