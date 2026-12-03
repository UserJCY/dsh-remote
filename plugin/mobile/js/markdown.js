/**
 * Markdown / KaTeX / 代码高亮渲染。
 * markdown-it、KaTeX、highlight.js 都是 vendored 的浏览器发行文件（全局变量），
 * 由 index.html 在模块之前加载。任何库缺失时都降级成纯文本，保证不白屏。
 * @module dsh-remote-mobile/markdown
 */
import { esc } from './util.js'

const hasMarkdownIt = typeof window.markdownit === 'function'
const hasKatex = typeof window.katex !== 'undefined' && typeof window.katex.renderToString === 'function'
const hasHljs = typeof window.hljs !== 'undefined' && typeof window.hljs.highlight === 'function'

/**
 * 渲染一条公式。
 * @param {string} content TeX 源码
 * @param {boolean} displayMode 是否块级
 * @returns {string} HTML
 */
function renderMath(content, displayMode) {
  if (!hasKatex) return `<code class="math-fallback">${esc(content)}</code>`
  try {
    return window.katex.renderToString(content, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      output: 'html',
      trust: false,
    })
  } catch {
    return `<code class="math-fallback">${esc(content)}</code>`
  }
}

/**
 * 块级公式：$$ ... $$ 或 \[ ... \]
 * @param {any} state markdown-it 状态
 * @param {number} startLine 起始行
 * @param {number} endLine 结束行
 * @param {boolean} silent 静默
 * @returns {boolean} 是否命中
 */
function mathBlockRule(state, startLine, endLine, silent) {
  const start = state.bMarks[startLine] + state.tShift[startLine]
  const max = state.eMarks[startLine]
  const markup = state.src.slice(start, start + 2)
  let closeMarkup
  if (markup === '$$') closeMarkup = '$$'
  else if (markup === '\\[') closeMarkup = '\\]'
  else return false
  if (silent) return true

  const firstLineRest = state.src.slice(start + 2, max)
  const closeIndex = firstLineRest.indexOf(closeMarkup)
  let content = ''
  let nextLine = startLine
  let found = false
  if (closeIndex >= 0) {
    content = firstLineRest.slice(0, closeIndex)
    found = true
  } else {
    content = firstLineRest
    for (nextLine = startLine + 1; nextLine < endLine; nextLine += 1) {
      const lineText = state.src.slice(state.bMarks[nextLine], state.eMarks[nextLine])
      const index = lineText.indexOf(closeMarkup)
      if (index >= 0) {
        content += `\n${lineText.slice(0, index)}`
        found = true
        break
      }
      content += `\n${lineText}`
    }
  }
  if (!found) return false

  const token = state.push('math_block', 'math', 0)
  token.block = true
  token.content = content.trim()
  token.markup = markup
  token.map = [startLine, nextLine + 1]
  state.line = nextLine + 1
  return true
}

/**
 * 行内公式：$...$
 * @param {any} state markdown-it 状态
 * @param {boolean} silent 静默
 * @returns {boolean} 是否命中
 */
function mathInlineDollar(state, silent) {
  const start = state.pos
  if (state.src[start] !== '$') return false
  if (start > 0 && state.src[start - 1] === '\\') return false
  if (state.src[start + 1] === '$') return false
  let pos = start + 1
  let found = false
  while (pos < state.posMax) {
    const character = state.src[pos]
    if (character === '\n') break
    if (character === '\\') {
      pos += 2
      continue
    }
    if (character === '$') {
      found = true
      break
    }
    pos += 1
  }
  if (!found) return false
  const content = state.src.slice(start + 1, pos)
  if (content.trim() === '' || content[0] === ' ' || content[content.length - 1] === ' ') return false
  if (!silent) {
    const token = state.push('math_inline', 'math', 0)
    token.content = content
    token.markup = '$'
  }
  state.pos = pos + 1
  return true
}

/**
 * 行内公式：\( ... \)
 * @param {any} state markdown-it 状态
 * @param {boolean} silent 静默
 * @returns {boolean} 是否命中
 */
function mathInlineParen(state, silent) {
  const start = state.pos
  if (state.src.slice(start, start + 2) !== '\\(') return false
  let pos = start + 2
  let found = false
  while (pos < state.posMax - 1) {
    if (state.src[pos] === '\\' && state.src[pos + 1] === ')') {
      found = true
      break
    }
    if (state.src[pos] === '\n') break
    pos += 1
  }
  if (!found) return false
  const content = state.src.slice(start + 2, pos).trim()
  if (content === '') return false
  if (!silent) {
    const token = state.push('math_inline', 'math', 0)
    token.content = content
    token.markup = '\\('
  }
  state.pos = pos + 2
  return true
}

/** @param {any} instance markdown-it 实例 @returns {void} */
function mathPlugin(instance) {
  instance.block.ruler.after('blockquote', 'math_block', mathBlockRule, {
    alt: ['paragraph', 'reference', 'blockquote', 'list'],
  })
  instance.inline.ruler.before('escape', 'math_inline_dollar', mathInlineDollar)
  instance.inline.ruler.before('escape', 'math_inline_paren', mathInlineParen)
  instance.renderer.rules.math_inline = (tokens, idx) => renderMath(tokens[idx].content, false)
  instance.renderer.rules.math_block = (tokens, idx) => `<div class="math-block">${renderMath(tokens[idx].content, true)}</div>\n`
}

/** @param {any} instance markdown-it 实例 @returns {void} */
function taskListPlugin(instance) {
  instance.core.ruler.after('inline', 'task-lists', (state) => {
    const tokens = state.tokens
    for (let index = 0; index < tokens.length; index += 1) {
      const inline = tokens[index]
      if (inline.type !== 'inline' || !Array.isArray(inline.children)) continue
      const paragraph = tokens[index - 1]
      const listItem = tokens[index - 2]
      if (paragraph === undefined || paragraph.type !== 'paragraph_open') continue
      if (listItem === undefined || listItem.type !== 'list_item_open') continue
      const first = inline.children[0]
      if (first === undefined || first.type !== 'text') continue
      const match = /^\[([ xX])\]\s+/.exec(first.content)
      if (match === null) continue
      const checked = match[1].toLowerCase() === 'x'
      first.content = first.content.slice(match[0].length)
      listItem.attrJoin('class', 'task-item')
      const checkbox = new state.Token('html_inline', '', 0)
      checkbox.content = `<span class="task-check${checked ? ' is-checked' : ''}" aria-hidden="true"></span>`
      inline.children.unshift(checkbox)
    }
  })
}

/**
 * 把一段纯文本里的显式 `https?://` URL 拆成 link tokens。
 * 只处理 text token：行内代码、已有链接内部文本都不会被误伤。
 * @param {any} state markdown-it core 状态
 * @param {any} token text token
 * @returns {any[]} 替换后的 token 列表
 */
function splitAutolinks(state, token) {
  const content = typeof token.content === 'string' ? token.content : ''
  /** @type {any[]} */
  const parts = []
  const pattern = /https?:\/\/[^\s<>"'`]+/gi
  let lastIndex = 0
  let match
  while ((match = pattern.exec(content)) !== null) {
    // 去掉粘在 URL 末尾的中英文标点。
    const raw = match[0].replace(/[.,;:!?)\]}>。，；：！？、）】》」』]+$/u, '')
    if (raw.length <= 8) continue
    let url
    try {
      url = new URL(raw)
    } catch {
      continue
    }
    if (url.hostname.includes('.') === false) continue
    // 带令牌的地址不自动变成可点外链（避免把残片/令牌当外链）。
    if (/[?&]token=/i.test(url.search)) continue
    if (match.index > lastIndex) {
      const text = new state.Token('text', '', 0)
      text.content = content.slice(lastIndex, match.index)
      parts.push(text)
    }
    const linkOpen = new state.Token('link_open', 'a', 1)
    linkOpen.attrs = [['href', url.href], ['rel', 'noopener noreferrer']]
    parts.push(linkOpen)
    const label = new state.Token('text', '', 0)
    label.content = raw
    parts.push(label)
    parts.push(new state.Token('link_close', 'a', -1))
    lastIndex = match.index + raw.length
  }
  if (parts.length === 0) return [token]
  if (lastIndex < content.length) {
    const rest = new state.Token('text', '', 0)
    rest.content = content.slice(lastIndex)
    parts.push(rest)
  }
  return parts
}

/**
 * 只把显式 `https?://` 的裸 URL 变成链接。
 * 不用 markdown-it 自带 linkify：它会把 `state.route.id` 这种代码标识符、
 * `http://...?token=` 这类残片也当成外链；行内代码是 code_inline token，永远不会被这里命中。
 * @param {any} md markdown-it 实例
 * @returns {void}
 */
function autolinkCorePlugin(md) {
  md.core.ruler.push('url_autolink', (state) => {
    for (const token of state.tokens) {
      if (token.type !== 'inline' || Array.isArray(token.children) === false) continue
      /** @type {any[]} */
      const children = []
      let linkDepth = 0
      for (const child of token.children) {
        if (child.type === 'link_open') {
          linkDepth += 1
          children.push(child)
          continue
        }
        if (child.type === 'link_close') {
          linkDepth = Math.max(0, linkDepth - 1)
          children.push(child)
          continue
        }
        if (child.type !== 'text' || linkDepth > 0) {
          children.push(child)
          continue
        }
        children.push(...splitAutolinks(state, child))
      }
      token.children = children
    }
  })
}

/** @type {any} */
let md = null
if (hasMarkdownIt) {
  md = window.markdownit({
    html: false,
    // 关闭自带 linkify：避免 state.route.id / 裸域名被误识别成外链。
    linkify: false,
    breaks: true,
    typographer: false,
  })
  mathPlugin(md)
  taskListPlugin(md)
  autolinkCorePlugin(md)

  // 代码块：语言标签 + 复制按钮
  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx]
    const info = typeof token.info === 'string' ? token.info.trim() : ''
    const lang = info.split(/\s+/)[0] ?? ''
    const code = token.content
    let highlighted
    if (hasHljs && lang !== '' && typeof window.hljs.getLanguage === 'function' && window.hljs.getLanguage(lang)) {
      try {
        highlighted = window.hljs.highlight(code, { language: lang, ignoreIllegals: true }).value
      } catch {
        highlighted = esc(code)
      }
    } else if (hasHljs && lang !== '') {
      try {
        highlighted = window.hljs.highlightAuto(code).value
      } catch {
        highlighted = esc(code)
      }
    } else {
      highlighted = esc(code)
    }
    return [
      '<div class="code-block">',
      `<div class="code-head"><span class="code-lang">${esc(lang === '' ? 'text' : lang)}</span>`,
      '<button class="code-copy" type="button" data-action="copy-code">复制</button></div>',
      `<pre class="code-pre"><code class="hljs">${highlighted}</code></pre>`,
      '</div>',
    ].join('')
  }

  // 表格：小屏横向滚动容器
  const defaultTableOpen = md.renderer.rules.table_open ?? ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options))
  const defaultTableClose = md.renderer.rules.table_close ?? ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options))
  md.renderer.rules.table_open = (tokens, idx, options, env, self) => `<div class="table-wrap">${defaultTableOpen(tokens, idx, options, env, self)}`
  md.renderer.rules.table_close = (tokens, idx, options, env, self) => `${defaultTableClose(tokens, idx, options, env, self)}</div>`

  // 链接：统一由 app.js 的全局点击接管，**不设置 target="_blank"**
  // （Android WebView 未实现 onCreateWindow，target=_blank 会导致同 WebView 整页导航）。
  const defaultLinkOpen = md.renderer.rules.link_open ?? ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options))
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx]
    token.attrSet('rel', 'noopener noreferrer')
    return defaultLinkOpen(tokens, idx, options, env, self)
  }

  // Markdown 图片：懒加载 + 可点开大图
  md.renderer.rules.image = (tokens, idx) => {
    const token = tokens[idx]
    const src = token.attrGet('src') ?? ''
    const title = token.attrGet('title')
    return `<img class="md-image" src="${esc(src)}" alt="${esc(token.content)}"${title === null ? '' : ` title="${esc(title)}"`} loading="lazy" decoding="async" data-action="open-image" data-url="${esc(src)}">`
  }
}

/**
 * 完整 Markdown 渲染。
 * @param {string} text Markdown 源文本
 * @returns {string} HTML
 */
export function renderMarkdown(text) {
  const source = String(text ?? '')
  if (source === '') return ''
  if (md === null) return `<div class="plain-text">${esc(source)}</div>`
  try {
    return md.render(source)
  } catch (error) {
    console.error('[markdown] render failed', error)
    return `<div class="plain-text">${esc(source)}</div>`
  }
}

/**
 * 流式阶段：纯文本 + 光标，避免半截 Markdown / 公式闪烁。
 * @param {string} text 纯文本
 * @returns {string} HTML
 */
export function renderStreamingText(text) {
  return `<div class="streaming-text">${esc(text)}<span class="stream-caret" aria-hidden="true"></span></div>`
}

/**
 * 纯文本渲染（保留换行）。
 * @param {string} text 文本
 * @returns {string} HTML
 */
export function renderPlainText(text) {
  return `<div class="plain-text">${esc(text)}</div>`
}

/**
 * 渲染公式（外部直接调用）。
 * @param {string} content TeX
 * @param {boolean} displayMode 是否块级
 * @returns {string} HTML
 */
export function renderMathHtml(content, displayMode = false) {
  return renderMath(content, displayMode)
}

/** @returns {{ markdownIt: boolean, katex: boolean, hljs: boolean }} 库加载状态 */
export function libraryStatus() {
  return { markdownIt: hasMarkdownIt, katex: hasKatex, hljs: hasHljs }
}
