# DSH 局域网手机网关 · Host API 契约笔记

> 调研对象：**正在运行的** DSH NEXT 2.0.22-next（Electron，Web GUI `http://127.0.0.1:58872`）。只写本文件；未安装/卸载插件，未改 profile。

## 0. 事实基线与引用约定（先读，否则行号对不上）

**关键事实：profile 里的包和运行中的包不是同一个版本。**

| 来源 | 版本 | 用途 |
|---|---|---|
| `...\DSH NEXT\resources\app.asar`（进程实际加载） | `dsh-*` **0.2.2-rc.1** | ✅ 本文件权威依据 |
| `~\.dsh\profiles\node_modules\@deepseek-ai\*`（Junction→npm 全局 `@deepseek-ai/dsh`） | **0.1.0-rc.6** | ⚠️ 仅旧版参考；缺 `pinSession`、`follow.assistantStream` 等 |

行号一律指向 **app.asar 内部**。复查：asar = 8 字节 pickle 头 + header JSON + 数据；header 长度读 offset 4，文件绝对偏移 = `8+headerSize+[int64]node.offset`，长度 `node.size`。

- `[A]<pkg>/lib/index.js:123` = `app.asar\node_modules\@deepseek-ai\<pkg>\lib\index.js:123`
- `[A]<pkg>/package.json` = 同上（含 `dsh.client`/`dsh.bundle` 清单）
- `[P]<pkg>/lib/types/*.d.ts` = profile 里 **rc.6** 类型（对照用，可能过时）
- `[R]<file>` = `D:\Programs\dsh-agent-manager\`（dsh-session-messenger 参考实现）

---

## 1. 工作区与会话清单

### 结论先行
1. **侧边栏用 `workspaceController.follow(signal)` 一条流拿全**：首帧 `baseline` 含 `items[]`+`archivedSessionIds`+`pinnedSessionIds`，之后增量帧。
2. **会话元数据用 `sessionController.list({}, signal)`** → `{items: SessionSummary[]}`，已按 `updatedAt` 降序。
3. **标题**：`summary.projections.values.title`（最省）/ `sessionQuery.readTitleSnapshots(ids)`（冷会话批量）/ `sessionProjections.snapshot(session,['title'])`（live 精确）。
4. **`sessionQuery.listSessions()`** 是原始记录（header+live/persisted），无标题无运行态，但唯一能看到"无 cwd 冷会话"。

### 精确契约
`workspaceRegistry`（inject `workspaceRegistry`）：
```ts
create(path,title?): Promise<Workspace>; get(id); list(): Workspace[]   // 权威顺序，同步不读盘
insertBefore(id,beforeId?): Promise<WorkspaceId[]>; delete(id): Promise<boolean>
get archivedSessionIds(): SessionId[]; archiveSession(id,{stopActivity?}): Promise<void>  // 有活动默认抛错
unarchiveSession(id); get pinnedSessionIds(): SessionId[]; pinSession(id); unpinSession(id)  // pin↔archive 互斥
resolveByPath(path)
```
（`[A]dsh-workspace/lib/index.js:408,454,479,526,553,568,578,598,637`）

`Workspace` 实体（**无** pinned/archived 字段，那是注册表级）：`id`/`path`/`title`、`createdAt`/`updatedAt`（**ISO 字符串**）、`sessionIds`（新 attach 在前、`insertSessionBefore` 可重排）、`setTitle/attachSession/insertSessionBefore/detachSession/status`（`[A]dsh-workspace/lib/types/entity.js:39-123`）。

`workspaceController.follow`：
```ts
follow(signal): AsyncIterable<WorkspaceFollowFrame>
// baseline{value:{items,archivedSessionIds,pinnedSessionIds}} | replace | upsert{workspace}
// | remove{workspaceId} | order{workspaceIds} | archived{ids} | pinned{ids}
```
（`[A]dsh-api-workspace-controller/lib/typert.host.js` 内嵌声明；`WorkspaceView{workspaceId,path,title,sessionIds,createdAt,updatedAt}`）

`SessionSummary`（`sessionController.list` 的元素）：
| 字段 | 说明 |
|---|---|
| `sessionId`,`updatedAt`(ms) | `updatedAt=max(header.createdAt,lastPromptAt)` `[A]dsh-api-session-controller/lib/index.js:2919` |
| `running` / `agentAvailable` | live agent 是否正在跑 / 是否存在 live agent |
| `blank` | 从未开 turn |
| `parentSessionId?`/`origin?` | 子代理判定 |
| `cwd?` | **无 cwd 的冷会话不会出现在 list**（`:2763`） |
| `formatStatus?` | `current`/`migration-required` |
| `projections?` | `{kind:'cached'\|'sequenced',asOfSeq,values}`，含 `title`、`modelSelection`、`userQuestions` |

`sessionQuery.listSessions()` → `{header,live,persisted,formatStatus?}[]`；`header={version,id,createdAt,cwd?,parentSession?,isSeeded,origin?,delegationDepth?,agentPreset?}`（`[A]dsh-session-query/lib/index.js:95-118`）。

**判定矩阵**：运行中 = `summary.running` 或 `ctx.agents.get(id)?.status==='running'`；live = `agents.get(id)!==undefined`（根：`agents.roots()`）；子代理 = `header.origin==='subagent' || summary.parentSessionId!==undefined`；归档 = `archivedSessionIds.includes(id)`；置顶 = `pinnedSessionIds.includes(id)`。

**标题**：事件 `session/title {title,messageSeqs,source:{kind:'fallback'|'provider'(+model)|'user'}}`；服务 `sessionTitle.get(session)` / `rename(session,title)` / `refresh(session,signal)`（`[A]dsh-session-title/lib/index.js:287-337`）。生成时机：首个 user prompt 后由 `dsh-session-title-*` provider 异步生成；冷会话直接折叠日志。

```js
export const inject = ['workspaceRegistry','workspaceController','sessionController','sessionQuery','agents']
export function apply(ctx) {
  ctx.inject(['workspaceController'], (c) => c.effect(() => {
    const ac = new AbortController(); const done = (async () => {
      for await (const f of c.workspaceController.follow(ac.signal)) broadcast(f)
    })().catch(e => { if (!ac.signal.aborted) c.logger.warn(String(e)) })
    return () => { ac.abort(); return done }
  }))
}
```

### 坑与风险
- 顺序有两个来源：项目内 = `workspace.sessionIds`（显式排序）；全局列表 = `updatedAt` 倒序。手机做"项目分组"必须用前者。
- `sessionController.list` 丢弃**无 cwd 的冷会话**；只有 `listSessions()` 能看见它们。
- `Workspace.createdAt/updatedAt` 是 ISO 串，`SessionSummary.updatedAt` 是毫秒——别混。
- `archiveSession` 有运行活动会抛 `workspace/session-active`；手机归档要传 `{stopActivity:true}` 或先 cancel。
- `projections.values` 是 hint（可能 `cached` 滞后）；精确值走 `projections()`/`snapshot()`。

---

## 2. 转录（transcript）读取

### 结论先行
**手机聊天页 = `follow` 首帧快照 + 增量帧（与 Web 客户端同一条路）。**
- 打开：`sessionController.follow({address:{kind:'session',sessionId}, activate:false, assistantStream:true}, signal)`
- 翻历史：`sessionController.events({address, beforeSeq, maxMessages})`（`hasMore`）
- 只要"最终一屏"：`sessionQuery.readSurface(id)` 最省（已折叠 replace/shadow）
- **别**用 `readSession()` 做首屏：整段重放校验，大历史很慢

### 精确契约
```ts
type SessionAddress = {kind:'session';sessionId}
  | {kind:'subagent';parentSessionId;childSessionId;mode:'one-shot'|'continuable'|'unknown'}

SessionPageRequest {address; throughSeq?; beforeSeq?; maxMessages?; turnWindow?:{minMessages;minTurns}}
SessionEventsPage  {cursor:number; records:SessionEventEntry[]; hasMore:boolean}
SessionEventEntry  {type:'event'; event:SessionWireEvent}
SessionWireEvent   {type; seq; time; data; ignorable?; sourceEventSeqs?; surfaceOp?}

SessionFollowRequest {address; activate?; assistantStream?:true; maxMessages?; turnWindow?}
SessionFollowFrame = {type:'snapshot'; header; cursor; records; hasMore;
                      projections:{asOfSeq;values}; assistantStream?}
                   | {type:'event'; event:SessionWireEvent}
                   | {type:'assistant-stream'; frame:SessionAssistantStreamFrame}
```
- `throughSeq` 省略=日志末端，`-1`=空页游标；`beforeSeq` 向后翻页；`maxMessages` 默认 50；页内按 **seq 升序**（`[A]dsh-api-session-controller/lib/index.js:1974-2009`）。
- 流式：`SessionAssistantStreamFrame = start{attemptId,revision,startedAfterSeq,turn,step} | chunk{attemptId,revision,index,time,chunk} | end{attemptId,revision,index,outcome:{kind:'committed',eventType,seq}|{kind:'abandoned'}}`；另有 Host 事件 `agent/assistant-stream {agent,frame}` 可进程内直接转发。
- 持久 assistant 消息带压缩时间轴 `stream: AssistantStreamRecord[]`：`{type:'text-chunks'|'reasoning-chunks'|'tool-call-chunks',time0,index,dt[],texts[]/args[]}` 或 `{type:'chunk',time,chunk}`。

### Session 事件总表（`SessionEventMap`，★=手机必须处理）
| type | payload 要点 | ★ |
|---|---|---|
| `turn/start`/`turn/end` | `{turn}` / `{turn,reason}`（reason 含 stop/error/cancelled/blocked） | ★ |
| `step/start`/`step/end` | `{turn,step}` | |
| `user/message` | `UserMessage{content[],source}` | ★ |
| `developer/message` | `{turn,step,message,headerSeq?}` | |
| `system/message` | `{turn,step,message}`（notice/错因常走这里） | ★ |
| `assistant/message` | `{turn,step,message,stream[],usage?,interrupted?}` | ★ |
| `assistant/attempt` | `{turn,step,stream[]}`（失败重试半成品） | 可选 |
| `tool/call` | `{turn,step,callId,name,arguments}` | ★ |
| `tool/result` | `{turn,step,message,error?,meta?}` | ★ |
| `request/header`/`request/context` | 模型请求元数据 | |
| `session/end-seed` | `{inherited?}` | |
| `agent/inbox/spliced` | `{target,start,removedCount?,inserted[],outcome?}` | 队列 |
| `model/selection` | `ModelSelection` | 标签 |
| `sandbox/mode`/`agent-preset/selected`/`permission/preset` | 运行配置 | |
| `job/registered`/`job/settled` | Job 数据 | 可选 |
| `command/run`/`command/done` | 斜杠命令 | 可选 |
| `image/offload` | `{targets:[{seq,imageIndexes}]}` | 图片降级 |
| `session/title` | `{title,messageSeqs,source}` | ★ |
| `todo/write`/`working-directory/change` | `{todos}`/`{cwd}` | 可选 |
| `approval/asked`/`approval/decided` | `{id,toolName,callId?,reason?}`/`{id,outcome}` | ★ |
| `approval/policy` | `{policy,source?}` | |
| `subagent/descriptor`/`subagent/catalog` | 子代理 | 折叠 |
| `compaction/start/summary/end/prune` | 压缩；`summary` 是摘要正文 | ★ 分隔 |
| `tool/ptc-dispatch-start`/`tool/ptc-dispatch` | PTC 子调用 | 工具卡嵌套 |
| `llm/retry`/`llm/retry-started` | 重试 | notice |
| `workspace/changes` | `{turn}` | 文件标记 |
| `deliverables/presented` | `{turn,callId,files:[{path,description?}]}` | ★ 交付物 |
| `feedback/*`,`goal/change`,`plan/mode`,`schedule/change`,`team/*` | 其他 | |

（`[A]dsh-api-session-controller/lib/typert.host.js` 内嵌 `SessionEventMap`/`ContentBlockMap`/`MessageRoleMap`；`deliverables/presented` 由 `[A]dsh-tool-present/lib/index.js:119` 追加，**未出现在**公开 map 声明里，按字符串 type 处理。）

**内容块**：`text`/`reasoning`/`image`/`file`/`tool-call`/`tool-addition`/`tool-removal`。`image={type,attachment:ImageAttachmentRef,offloaded?}`，ref=`{attachmentId,mediaType,bytes,width,height,name?,originalDimensions?}`；`file={type,attachment:{attachmentId,name,bytes}}`。

### 五种读法怎么选
| API | 返回 | 冷会话 | 成本 | 适用 |
|---|---|---|---|---|
| `sessionController.follow` | 快照+增量+流式 | ✅（`activate` 控唤醒） | 低 | **手机主通道** |
| `sessionController.events` | 一页原始事件 | ✅ 不激活 | 低 | 翻页 |
| `sessionQuery.readSurface` | 当前模型表面（已折叠） | ✅ | 中 | 只读一屏 |
| `sessionQuery.readSession` | 全量日志+重放校验 | ✅ | **高** | 导出/调试 |
| `sessionQuery.readEvent`/`listEvents` | 单事件窗口/轻量记录 | ✅ | 中 | 上下文/检索 |

### 坑与风险
- `records` 是**原始日志**，含被 `surfaceOp:{op:'replace',startSeq,endSeq}` 替换的旧事件；不折叠会重复渲染。维护 `seq→event`，遇 replace 丢弃区间。`readSurface` 已帮你折叠。
- `follow.activate` 决定冷会话是否被唤醒成 live Agent；列表浏览用 `false`。**默认值未确认**。
- `assistant-stream` 的 `revision/index` 会因重试回退，按 `attemptId+revision` 丢过期帧，否则文字重复/回跳。
- 子代理转录须用 `address.kind:'subagent'`（带 parentSessionId），直接把 childId 当普通会话会校验失败。
- 历史图片只有 `attachmentId` 不含字节，需 §6 的 `attachment()` 再读。

---

## 3. 发消息 / 队列 / 中断

### 结论先行
- 发送：`sessionController.prompt({requestId,sessionId,mode,content,clientTimeZone?},signal)` → `{accepted:true}`；**冷会话自动 resume**。
- 排队 = `mode:'queue'`（下回合），插话 = `mode:'steer'`（塞进当前回合，不打断）；**"打断"= `cancel()` 后再发**，没有"发送即打断"字段。
- 队列编辑 `updateQueue`；中断 `cancel`。

### 精确契约
```ts
SessionPromptRequest {requestId: SessionRequestId; sessionId; mode:'queue'|'steer';
  content: readonly PromptContentPart[]; clientTimeZone?: string}   // 非法时区 → session/invalid-time-zone
PromptContentPart = {type:'text';text} 
  | {type:'image';mediaType:'image/png'|'image/jpeg'|'image/webp'|'image/gif';data:string/*base64*/;name?}
  | {type:'file';receiptId: FileUploadReceiptId}       // 图片回执也写 file
SessionPromptValue = {accepted:true}

SessionUpdateQueueRequest {sessionId; itemId: MessageId;
  action:{kind:'edit';content:TextBlock[]}|{kind:'remove'}|{kind:'steer'}}
SessionCancelRequest {sessionId} → SessionCancelValue {accepted:true}
SessionAttachmentRequest {sessionId; attachment: ImageAttachmentRef}
SessionAttachmentValue {attachment; data: string /*base64*/}
```
（`[A]dsh-api-session-controller/lib/index.js:4048-4061` 门面、`:831-874` 准入）

- 内容必须含非空白文本或附件，否则 `gateway/bad-request`（`:4050`）。
- **幂等**：同 `requestId` 已入队/已落日志 → 直接 `{accepted:true}`，不重复（`:833`）。
- 图片校验模型 image 输入能力（`:848`），并按 Agent 串行化图片准入（`:873`）。
- `queue`→`agent.followup`；`steer`→`agent.steer`（`:857`）。
- `updateQueue`：先恢复冷 Agent；`edit` 只收纯文本；`steer` 仅当 item 在 `next-turn` 且 agent `running`，否则 `session/steer-unavailable`；找不到 → `session/queue-item-not-found`（`:903-953`）。
- `cancel` 要求 **live** Agent（冷会话 `session/not-found`），保留 inbox（`keepInbox:true`）（`:960-966`）。
- `attachment` 只按引用读图，不校验会话存在（`:886-897`）。

### 手机"排队/打断"映射
| 动作 | 调用 |
|---|---|
| 空闲发送 / 运行中排队 | `prompt(mode:'queue')` |
| 运行中插话 | `prompt(mode:'steer')`（失败→`session/agent-busy`） |
| 看待发 | `state({sessionId})` → `queue[{id,placement:'queued'\|'steering'\|'context',rpcId?,content}]` |
| 改/撤待发 | `updateQueue({action:{kind:'edit'\|'remove'}})` |
| 立即停止 | `cancel({sessionId})`（回合 cancelled，inbox 保留） |
| 停止并重发 | `cancel()` → 等 `state.running===false`/`wait()` → `prompt()` |

### 坑与风险
- `requestId` 必须手机端生成并持久化重试，否则网络重发重复发言。
- `cancel` 对冷会话无效；点"停止"前先看 `summary.running`。
- 文本 prompt 无全局互斥，同 session 多次 `prompt(queue)` 顺序=到达顺序；图片有串行准入。
- `steer` 不是打断：当前模型步完成后才看到插话。

---

## 4. 审批（approval）

### 结论先行
- **第三方 Host 插件可以注册 answerer**：`ctx.on('approval/request', handler)`，waterfall，返回 `'allowed-once'|'rejected'|'cancelled'|'unavailable'` 或 `next()`。
- 桌面 Web 客户端走同一 waterfall：`dsh-api-remotes` 转发事件，`dsh-client-ui-approval` 用 `ctx.remote.$on('approval/request')` 弹卡。
- **推荐：仅当桌面无 live client 时手机接管**（`ctx.typertGateway.hasLiveClient()===false`），否则 `next()`。

### 精确契约
```ts
ctx.approval.request(req: {agent; toolName; callId?; reason?; displayReason?; signal?}): Promise<ApprovalOutcome>
ctx.approval.setPolicy(agent,'ask'|'never'): void
ctx.approval.overrideOf(session): ApprovalPolicy | undefined
type ApprovalOutcome = 'allowed-once'|'rejected'|'cancelled'|'unavailable'
```
（`[A]dsh-user-approval/lib/index.js:123-214`；请求字段取自 `:153-168` 与 `[A]dsh-client-ui-approval/lib/client.js:210-231`。**无** `persist` 字段——"仅此一次"是唯一授权语义。）

```js
ctx.on('approval/request', async (req, next) => {
  if (ctx.typertGateway.hasLiveClient()) return next()      // 桌面在线 → 让给桌面
  if (!gateway.hasDevice(req.agent.id)) return next()       // 手机没连 → 交下游（最终 unavailable）
  return gateway.askApproval({                              // 只返回四个枚举值之一
    sessionId: req.agent.id, toolName: req.toolName, callId: req.callId,
    reason: req.displayReason ?? req.reason, timeoutMs: 60_000, signal: req.signal,
  })
})
```
链路参考：`[A]dsh-api-remotes/lib/index.js:20-28`（allowlist `{event:'approval/request',mode:'waterfall'}`）→ 浏览器 `ctx.remote.$on` → 点按回传。

### 坑与风险
- **waterfall 串行**：listener 返回非 `undefined` 即短路，桌面再也收不到。所以"谁先答算谁"不能靠并列监听，必须先判断谁在线。
- `approval.request()` 只在 turn 内有意义；回合结束后再答会被丢弃。
- `signal` abort 必须尽快返回，否则取消后仍挂着。
- 归档会话的挂起审批可能永远等不到执行（`agent/pre-step` 被 gate）。
- 未确认：桌面卡片在 Host 已结算后是否自动消失（"幽灵卡"风险）。

---

## 5. ask_user 问卷

### 结论先行
- **观察**：投影 `userQuestions` 已在 `SessionSummary.projections.values` 里（不在 summary 排除名单），也可 `sessionController.projections/observeProjections`。
- **回答已超时（continued）的问题**：`ctx.userQuestions.answer(agent, callId, answer)`，`agent` 必须是 **live root**；冷会话先 `await ctx.sessionController.resolveAgent(sessionId)`。
- **回答正在前台等待的问题**：无 Host 侧 API——它挂在 waterfall 上，只有 answerer 能结案；超时转 `continued` 后才可 `answer()`。

### 精确契约
```ts
ctx.userQuestions.ask(request): Promise<AskUserQuestionAnswer>
ctx.userQuestions.askTimed(request & {agent}, callId, timeoutMs): Promise<TimedUserQuestionResult>
ctx.userQuestions.answer(agent: Agent, callId, answer): boolean
ctx.userQuestions.attachWait(agent, callId, signal): AsyncIterable<{remainingMs}>

AskUserQuestionRequestEvent {questions: AskUserQuestionItem[]; agent?; signal?; wait?:{callId;timed?}}
AskUserQuestionItem {id; question; detail?; header?; options?:{label,description?}[]; multiSelect?; intent?}
AskUserQuestionAnswer {answers: {id; selected: string[]; custom?: string}[]}
TimedUserQuestionResult = AskUserQuestionAnswer | {pending:true; callId}
```
（`[A]dsh-user-questions/lib/index.js:560-659`）。投影值 `userQuestions` 含每条 `callId/questions/state:'open'|'continued'/settled`。

规则：每题**恰好一次**（缺/多/重名→`BAD_ANSWER`）；单选 `custom` 覆盖 `selected`（`selected:[]`）；多选 `custom` 作补充；跳过写 `{id,selected:[]}`；同 call 已有排队回复→`REPLY_QUEUED`。

冷会话：`const r = await ctx.sessionController.resolveAgent(id)` → `{agent}|{error}`，再 `answer(r.agent, callId, {answers})`（`[A]dsh-api-session-controller/lib/index.js:3882,967`）。

### 超时行为
- `ask_user_question` 默认前台等待 120s（可配）；超时返回 `{pending:true,callId}`，问题转 `continued`（`[A]dsh-tool-ask-user/lib/index.js:181-195`）。
- 之后的答案被 steer 成 `user-question-reply` 用户消息，模型下回合看到。
- 无客户端认领时到点自动放行，不卡死回合。

### 坑与风险
- `answer()` 只对 `continued` 生效，返回 `false` = 已不待答，别当成功。
- `agent` 必须是 root；子代理会话里问的问题人无法回答（`assertLiveRoot`）。
- 手机在 `open` 阶段答会失败——要么成为 waterfall answerer（§4 同款策略），要么等 `continued`。
- `attachWait` 仅用于客户端倒计时，手机可忽略。

---

## 6. 附件与文件

### 结论先行
- **上传**：`ctx.fileUploads.uploadStream / uploadImageStream` → `receiptId`，再以 `{type:'file',receiptId}` 放进 prompt。
- **小图内联**：`{type:'image',mediaType,data(base64)}`，省一次上传。
- **读回聊天图片**：`sessionController.attachment({sessionId,attachment})` → base64；**附件文件**：`ctx.attachments.readFileStream(ref)`。
- **下载任意路径**：`ctx.workspaceFiles.readBytes(scope,path,{})`，`scope={sessionId, workspaceRoot: session.header.cwd ?? ctx.sandboxPolicy.workspaceRoot}`。
- **交付物**：扫事件 `deliverables/presented`。

### 精确契约
```ts
// ctx.attachments
imageLimits {maxImageBytes; maxImagesPerMessage; maxMessageImageBytes; maxImagePixels; maxImageDimension; mediaTypes[]}
saveImage(input)→ImageAttachmentRef; saveImages(inputs)→ImageAttachmentRef[]
saveFile(input)→FileAttachmentRef; saveFileStream(input)→FileAttachmentRef
readImage(ref,signal?)→{ref,data:Uint8Array}; readFileStream(ref,signal?)→AsyncIterable<Uint8Array>
imageHostPath(ref): string|undefined; fileHostPath(ref): string|undefined

// ctx.fileUploads
uploadStream({sessionId,data:AsyncIterable<Uint8Array>,name?,signal?})→FileUploadValue{receiptId,file}
uploadImageStream({sessionId,data,mediaType,name?,signal?})→ImageUploadValue{receiptId,image}
resolve(agent,receiptId)→StagedAttachment|undefined; bindPrompt(agent,ids,requestId)→PromptFileBinding; retirePrompt(agent,requestId)
```
（`[A]dsh-attachment/lib/index.js:230-353`；`fileUploads` 由 session-controller 注入，实现在 `[A]dsh-client-file-upload`）

```js
const up = await ctx.fileUploads.uploadStream({ sessionId, name: filename, data: request.body, signal })
await ctx.sessionController.prompt({ requestId, sessionId, mode:'queue',
  content:[{type:'text',text}, {type:'file',receiptId: up.receiptId}] }, signal)
// 图片回执同样写 {type:'file',receiptId}：准入时被换成真正的 image 块（[A]dsh-api-session-controller/lib/index.js:834）
```

```ts
WorkspaceFileScope {sessionId; workspaceRoot: string}
read(scope,path,{offset?,limit?},signal)→WorkspaceFileText
readBytes(scope,path,{range?:{offset?,length?},baseFile?},signal)→WorkspaceFileBytes
stat(scope,path,signal)→WorkspaceFileStat; list(scope,path,signal)→WorkspaceDirectoryListing
```
- 文件读（read/readBytes/stat）**不做 workspace 包含性检查**，可读绝对路径与 workspace 外文件；`list`/`changes` 才强制 root 内（`[A]dsh-api-workspace-files/README.md:31-40`）。
- 默认上限：单页/单窗口 2 MiB，整文件 32 MiB，目录 2000 项。拒绝 final symlink。

### 消息里的附件
| 场景 | 事件表示 | 读回 |
|---|---|---|
| 用户发图 | `{type:'image',attachment:ImageAttachmentRef}` | `sessionController.attachment`（base64）或 `attachments.readImage` |
| 模型看图 | 同上（历史图可能 `image/offload`） | 同上 |
| 用户发文件 | `{type:'file',attachment:{attachmentId,name,bytes}}` | `attachments.readFileStream` / `fileHostPath` |
| present 产物 | `deliverables/presented.files[].path`（绝对路径） | `workspaceFiles.readBytes` / `ctx.fs` |

**交付物**：唯一事实来源是事件 `deliverables/presented {turn,callId,files:[{path,description?}]}`（`[A]dsh-tool-present/lib/index.js:119`）；**无 Host 投影服务**，客户端 `ui-deliverables` 自折叠（`[A]dsh-client-ui-deliverables/lib/client.js:1151-1200`）。手机做法：`readSession`/`events` 过滤该 type，按 `turn` 分组，`workspaceFiles.stat` 补大小。

### 坑与风险
- `present` 记的是 Host 绝对路径，手机不能直接打开；必须经我们路由 + 白名单。
- 附件没有"列表 API"，只能从消息拿 ref 逐个读；图片上限约 50 MiB（以 `imageLimits` 为准）。
- `workspaceFiles` 允许绝对路径读取 → 手机下载路由**必须自己做边界**：限定会话根/交付物白名单，拒绝 `..`、UNC、设备路径。
- 上传是单请求流，断了从 0 重传；不要手动 `bindPrompt`，`prompt` 会自动绑定，否则回执泄漏。

---

## 7. 新建会话 / 模型 / 置顶归档重命名

### 结论先行
- 新建：`sessionController.create({workspaceId,agentPreset?})` → `{sessionId}`，自动 attach 工作区。
- 模型：`modelCatalog()` 取目录，`selectModel({sessionId,provider,model,reasoningEffort?})`。
- 置顶/归档/排序是 **workspace 注册表**操作；会话重命名 `sessionController.rename`，工作区重命名 `workspaceController.rename`。

### 精确契约
```ts
SessionCreateRequest {workspaceId?; cwd?; sessionId?; agentPreset?}  // workspaceId 与 cwd 互斥
SessionCreateValue {sessionId; agentPreset?}
SessionSelectModelRequest {sessionId; provider; model; reasoningEffort?} → {selected}
ModelCatalog {default:ModelSelection; routableProviders:string[];
  groups:{id,name,models:{id,name,description?,reasoning?,badge?}[]}[]; failures:{id,name,message}[]}
```
（`[A]dsh-api-session-controller/lib/index.js:666-728`、`:3940-3960`）。默认模型：`ctx.agentDefaultModel.currentSelection()` / `saveSelection(next)`（`[A]dsh-agent-default-model/README.md:44-52`）。

| 动作 | API |
|---|---|
| 置顶/取消 | `workspaceRegistry.pinSession(id)` / `unpinSession(id)`（与归档互斥） |
| 归档/取消 | `workspaceRegistry.archiveSession(id,{stopActivity?})` / `unarchiveSession(id)` |
| 会话排序 | `workspace.insertSessionBefore(id,beforeId?)` 或 `workspaceController.insertSessionBefore({workspaceId,sessionId,beforeSessionId})` |
| 会话重命名 | `sessionController.rename({sessionId,title})` → `{title,seq}` |
| 工作区重命名/排序 | `workspaceController.rename({workspaceId,title})` / `insertBefore({workspaceId,beforeWorkspaceId?})` |

### 坑与风险
- `create` 复用空白会话条件很严（同目录、未归档、非他人写入）；手机"新建"最好不传 `sessionId`。
- `rename` 会唤醒冷 Agent（内部 `resolveAgent`），列表批量改名代价高。
- `selectModel` 校验目录可用性（`session/model-unavailable`），但 prompt 不做该门禁。
- `agentDefaultModel.saveSelection` 改**全局默认**并写 profile patch；手机只该调 `selectModel`。

---

## 8. 存储与配置

### 结论先行
- **Config**：第一方统一用 `@deepseek-ai/schemastery` 的 `z.object({...})`（类的 `static Config` 或模块 `export const Config`）；第三方也可像 dsh-session-messenger 手写校验（`apply(ctx,rawConfig)`）。
- **私有持久状态**（配对令牌、设备表）：首选 `ctx.storageDomain.open(defineDomain(...))`；密钥放 `ctx.credentials.modifyRecord()`；直接 `node:fs` 能写但不推荐。
- **环境信息**：**没有** `ctx.homePaths` 服务；`@deepseek-ai/dsh-home-paths` 是普通库。LAN IP 用 `node:os`。

### Config 骨架
```js
import z from '@deepseek-ai/schemastery'
export const name = 'dsh-remote-gateway'
export const inject = ['webServer','sessionController']
export const Config = z.object({
  port: z.natural().min(1024).max(65535).default(17890).description('手机网关监听端口'),
  bindHost: z.string().default('0.0.0.0'),
  requirePairing: z.boolean().default(true),
})
```
- **`.volatile()`**：本 build 的 schemastery 有 `Schema.prototype.volatile()`（`[A]schemastery/lib/index.mjs:235`），设 `meta.volatile` 后由 `dsh-settings` 变成 GUI 可编辑字段；被标记字段解析出来是 **Volatile 引用**，插件必须 `config.port.get()`（`[A]schemastery/README.md:393`；`[A]dsh-settings/lib/index.js:97-126`）。
- rc.6 profile 副本里搜不到 `.volatile(`（全库 `*.js` 无命中）；运行时装 asar 版，以 `node -e "require('schemastery')"` 实测为准。

### 持久化三选一
**A. storageDomain（推荐）**
```js
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
export const gatewayDomain = defineDomain({
  name:'dsh-remote-gateway', version:1,
  tables:{ devices: domainTable(z.object({ id:z.string(), name:z.string(), tokenHash:z.string(),
                                           pairedAt:z.number(), lastSeenAt:z.number() })) },
  global:{ schema:z.object({ enabled:z.boolean() }), initial:{ enabled:true } },
})
// apply 内：const d = await ctx.storageDomain.open(gatewayDomain)
// d.table('devices').get/put/update/delete/entries；d.global.get()/set()；d.close()
// 变更通知：ctx.on('domain/changed', c => c.domain==='dsh-remote-gateway' && ...)
```
（`[A]dsh-storage-domain/lib/index.js:61-243`；导出 `defineDomain/domainTable`，`:480`）

**B. credentials（令牌/密钥）**
```js
import { credentialKey } from '@deepseek-ai/dsh-credentials'
const key = credentialKey('dsh-remote-gateway','pairing')   // <scope>/<id>
await ctx.credentials.modifyRecord(key, async (cur) => ({
  kind:'grant', payload:{ ...(cur?.payload ?? {}), secret, rotatedAt: Date.now() },
}))
// readRecord(key) → {kind,payload}；listRecords() 只给 {key,kind}，永不回显值
```
（`[A]dsh-credentials/lib/index.js:56`；README `:50-70`）

**C. node:fs 直写**
```js
import { resolveDshHome, dshHomePath } from '@deepseek-ai/dsh-home-paths'
const dir = dshHomePath('dsh-remote-gateway')   // ~/.dsh/dsh-remote-gateway（不会自动建目录）
```
插件是普通 Node 进程、**无沙箱**，能写；但需自己保证原子写（可用 `@deepseek-ai/dsh-atomic-write`）与并发安全。

### 环境信息
```js
import { hostname, networkInterfaces } from 'node:os'
hostname(); Object.entries(networkInterfaces()).filter(([,a])=>a?.some(x=>x.family==='IPv4'&&!x.internal))
ctx.webServer.getOrigin(); ctx.webServer.host; ctx.webServer.port; ctx.webServer.protocol
```
DSH 自身版本无 `ctx` 级服务（未确认）；可读安装目录 exe 的 FileVersion 或 asar 内 `package.json`。

### 坑与风险
- `defineDomain` 的 global schema **不能接受 null**（null 是"未写入"哨兵），否则直接抛错。
- `open()` 是异步的，首帧请求可能早于完成；缓存 Promise，别每次请求 open。
- 直接 fs 写绕过 `domain/changed`，多实例/热重载可能丢更新。
- `credentials` 记录是凭证语义，UI/日志绝不能回显值。

---

## 9. 桌面面板取数（webServer + 客户端插件）

### 结论先行
- Host 加同源 JSON 路由：`ctx.webServer.register({kind:'exact'|'prefix', path, handler(req,res)})`，或用 `resource(request,peer?) => Response`。
- 客户端插件加设置页行：slot **`settings.general.item`**（`dsh-client-ui-permission-presets`、`dsh-client-ui-conversation` 实际在用）。
- 面板与 Host 通信：**同源 `fetch('/dsh-remote/...')` 即可**；不必造 Remote 命名空间（需 typert 生成链）。

### 精确契约
```ts
type WebRoute = {kind:'exact'|'prefix'; path; handler(req:IncomingMessage,res:ServerResponse)}
             | {kind:'exact'|'prefix'; path; resource(request:Request,peer?): Response|Promise<Response>}
register(route): () => void; registerUpgrade(route); registerFallback(handler|{resource})
```
匹配顺序 exact → 最长 prefix → fallback；重复注册抛错（`[A]dsh-host-webserver/lib/index.js:370-383`）。真实用例：`[A]dsh-client-connection/lib/index.js:1043-1066`。

```js
ctx.inject(['webServer'], (c) => c.effect(() => c.webServer.register({
  kind:'prefix', path:'/dsh-remote',
  handler: async (req,res) => {
    if (!(await gateway.authorize(req))) { res.writeHead(401); res.end('unauthorized'); return }
    if (new URL(req.url,'http://x').pathname === '/dsh-remote/status') {
      res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'})
      res.end(JSON.stringify(await gateway.status())); return
    }
    res.writeHead(404); res.end()
  },
}), 'dsh-remote: routes'))
// 或更简：{kind:'exact', path:'/dsh-remote/status', resource: async () => Response.json(await gateway.status())}
```

**客户端清单**（`package.json`）：
```json
{ "name":"dsh-remote-gateway", "type":"module",
  "exports":{".":"./lib/index.js","./client":"./lib/client.js","./package.json":"./package.json"},
  "dsh":{ "bundle":{"patch":"./cordis.patch.yml"},
          "client":{"platform":"web","inject":["@deepseek-ai/dsh-client-ui-settings"]} } }
```
（对照 `[A]dsh-client-ui-settings/package.json`；模板 `...\dsh-agent-preset\skills\cordis-plugin-development\templates\decoration\package.json`）

**`lib/client.js`**：
```js
window.__ModuleLoader__.load({
  id:'dsh-remote-gateway',
  factory(require) {
    const React = require('react'); const h = React.createElement
    function Panel() {
      const [s,setS] = React.useState(null)
      React.useEffect(() => { fetch('/dsh-remote/status').then(r=>r.json()).then(setS).catch(()=>{}) }, [])
      return h('div', null, s ? `已配对 ${s.devices} 台 · ${s.url}` : '手机网关：加载中…')
    }
    return { inject:['slots'], apply(ctx) {
      ctx.slots.inject('settings.general.item', () => ctx.slots.register({
        name:'settings.general.item', id:'dsh-remote-gateway', order:20,
      }, Panel))
    } }
  },
})
```
（模板 `...\templates\decoration\client.js:1-21`；实注册 `[A]dsh-client-ui-permission-presets/lib/client.js:1019-1024`）

**通信正统性**：同源 fetch 最轻且可行（GUI 是 `http://127.0.0.1:58872` 的 HTTP carrier，天然带 cookie）。`ctx.remote.*` 只暴露**已生成**的 Host 服务方法；第三方新增命名空间要 `typert.host.js`+`remote-client` 生成，成本高。若面板实际在 `file://` 下（README 提到 Electron 有这条），相对 fetch 会失效——用 `webserver/index-inject` 注入 `window.__DSH_REMOTE_GATEWAY__={origin}`，fetch 绝对地址并给路由加 CORS。**需实测面板 origin**。

### 坑与风险
- `register` 的路由**默认无任何鉴权**（`/api` 的鉴权是 dsh-client-connection 自己加的）；`/dsh-remote/*` 必须自带配对令牌校验。
- webServer 绑 loopback `127.0.0.1:58872`，手机访问不到 → 网关要**另起监听**（`node:http` 自定义端口）或端口转发。端口未绑时 `getOrigin()` 抛错。
- `Slots.listSubTree` 本次调研两次超时（页面未连 inspect 通道）；`settings.general.item` 来自源码，**设置页导航级 slot 名未确认**。
- 客户端插件改动需 `pnpm run dev:web` 热更或重建产物；普通改动要刷新页面。

---

## 10. 全局感知（推送手机列表更新）

### 结论先行
- **最省的全量源**：`sessionProjections.onChanged((session,key,value,seq)=>{…})` + `onEventChanged((session,changes,seq)=>{…})`。
- **列表专用**：`api-session/added|removed|status|activity|error`（Host 事件，正是 Web 客户端列表用的）。
- **回合级**：`agent/status`、`session/event`（含 `turn/*`、`session/title`、`deliverables/presented`）。

### 事件表
| 事件 | 模式 | payload | 用途 |
|---|---|---|---|
| `session/event` | emit | `(session, event)` | ★ 万能增量（每个事件提交后） |
| `session/created`/`session/disposed` | emit | `(session)` | 列表增删 |
| `api-session/added` | emit | `(summary: SessionSummary)` | ★ 列表 upsert |
| `api-session/removed` | emit | `(sessionId)` | 列表删除 |
| `api-session/status` | emit | `(sessionId, running:boolean)` | ★ 转圈/停止 |
| `api-session/activity` | emit | `(sessionId, updatedAt:number)` | ★ 排序/最新时间 |
| `api-session/error` | emit | `(sessionId, message)` | 错误角标 |
| `agent/status` | emit | `{agent,status:'idle'\|'running'}` | 备选 |
| `agent/created`/`agent/disposed` | emit | `{agent,source}` | 冷热切换 |
| `agent/error` | emit | `{agent,turn,step,error}` | 错误提示 |
| `approval/request` | waterfall | `(req,next)` | ★ 审批（§4） |
| `user-questions/request` | waterfall | `(request,next)` | ★ 问卷（§5） |
| `sessionProjections.onChanged` | 回调 | `(session,key,value,seq)` | ★ 标题/模型/队列 |
| `sessionProjections.onEventChanged` | 回调 | `(session,changes[],seq)` | 批量键更新 |
| `workspace/session-activity` | waterfall | `(request,next)` | 归档校验 |
| `domain/changed` | emit | `{domain,table,key,operation,value}` | 配对表同步 |

（`cordis_inspect_query(host/Event)` 目录；`[A]dsh-session-projection/lib/index.js:574-580`；`[A]dsh-api-session-controller/lib/index.js:3825-3845`）

```js
export const inject = ['sessionProjections']
export function apply(ctx) {
  const offs = [
    ctx.sessionProjections.onChanged((s,k,v,seq) => { if (!isSub(s)) phone.push({type:'projection',sessionId:s.id,key:k,value:v,seq}) }),
    ctx.on('api-session/status', (id, running) => phone.push({type:'status', id, running})),
    ctx.on('api-session/activity', (id, updatedAt) => phone.push({type:'activity', id, updatedAt})),
    ctx.on('session/event', (s, e) => { if (!isSub(s) && (e.type==='turn/start'||e.type==='turn/end')) phone.push({type:'turn',sessionId:s.id,event:e}) }),
  ]
  ctx.effect(() => () => offs.forEach(f => f()))
}
const isSub = (s) => s.header.origin === 'subagent' || s.header.parentSession !== undefined
```

### 坑与风险
- `session/event` 是**全量**流，按 type 白名单转发，别整包推手机。
- `api-session/added` 不含标题（projections 可能是 cached），首屏仍需一次 list+`readTitleSnapshots`。
- 子代理同样发 `api-session/*`，不过滤会出现"幽灵会话"。
- `onChanged` 只在当前进程有效；桌面+headless 多实例不共享，网关按进程各推一份。
- `approval/request`/`user-questions/request` 是 waterfall：只观察就 `return next()`，返回值即抢答。

---

## 11. 「网关操作 → DSH API」映射总表

| 手机端动作 | Host API | 备注 |
|---|---|---|
| 项目/会话列表 | `workspaceController.follow` + `sessionController.list` | baseline + 事件增量 |
| 标题 | `summary.projections.values.title` / `readTitleSnapshots` | 缺失回退 |
| 打开会话 | `sessionController.follow({address,activate:false})` | 首帧 snapshot |
| 翻历史 | `sessionController.events({address,beforeSeq})` | `hasMore` |
| 渲染图片 | `sessionController.attachment({sessionId,attachment})` | base64 |
| 渲染文件 | `attachments.readFileStream(ref)` | 流式 |
| 下载工作区/交付文件 | `workspaceFiles.readBytes(scope,path,{})` | 自加白名单 |
| 交付物列表 | 扫 `deliverables/presented` | 无 Host 投影 |
| 发消息 | `sessionController.prompt({requestId,sessionId,mode:'queue',content})` | 冷会话自动 resume |
| 图片/文件消息 | `fileUploads.uploadImageStream/uploadStream` → `{type:'file',receiptId}` 或内联 image | |
| 插话 | `prompt(mode:'steer')` | 不打断 |
| 停止 | `sessionController.cancel({sessionId})` | 仅 live |
| 队列查看/编辑 | `sessionController.state` / `updateQueue` | |
| 审批 | `ctx.on('approval/request')` 返回 outcome | §4 策略 |
| 问卷 | 投影 `userQuestions` + `userQuestions.answer(agent,callId,answer)` | agent 需 live |
| 新建会话 | `sessionController.create({workspaceId})` | |
| 切换模型 | `modelCatalog` + `selectModel` | |
| 置顶/归档 | `workspaceRegistry.pinSession/archiveSession` | 注册表级 |
| 重命名 | `sessionController.rename` / `workspaceController.rename` | 冷会话会唤醒 |
| 配对/设备表 | `storageDomain` 域表 | §8 |
| 面板二维码 | `webServer.register('/dsh-remote/status')` | 同源 fetch |
| 列表实时刷新 | `sessionProjections.onChanged` + `api-session/*` | 过滤子代理 |

---

## 12. Top 风险（按阻塞程度排序）

1. **版本漂移（P0，阻塞）**：profile 是 0.1.0-rc.6（npm 全局 junction），运行进程是 0.2.2-rc.1（app.asar）。按 profile 类型开发会对不上（rc.6 的 `workspaceRegistry` 无 `pinSession`、`follow` 无 `assistantStream`）。**必须**以 asar 实现为准或把依赖指到运行版本，否则上线即崩。
2. **手机不可达 loopback（P0）**：webServer 只绑 `127.0.0.1:58872`，手机访问不到 → 网关另起 `node:http` 监听 `0.0.0.0:<port>`，且自带鉴权。
3. **鉴权/配对缺口（P0）**：`/dsh-remote/*` 暴露会话内容 = 把整机 agent 控制权交给局域网。必须配对令牌 + 每设备会话 + 限速 + 只读/读写分级。
4. **审批抢答/幽灵卡（P1）**：waterfall 串行，第三方 answerer 会短路桌面；桌面结算后卡片是否消失未验证。建议"桌面在线则 `next()`"。
5. **转录折叠错误（P1）**：原始事件含 replace/shadow，顺序渲染会重复/错序；必须折叠或改用 `readSurface`。
6. **附件字节与路径安全（P1）**：`workspaceFiles` 可读绝对路径、附件 ref 可跨会话读；下载路由必须白名单。
7. **冷会话被误唤醒（P2）**：`follow({activate:true})`/`rename`/`prompt` 都会 resume；列表浏览务必 `activate:false`。
8. **`Slots.listSubTree` 不可用（P2）**：inspect 超时，设置页导航级 slot 名未确认；先用 `settings.general.item`。
9. **`.volatile()` 版本差异（P2）**：rc.6 无此能力；且 volatile 字段读出是引用（`.get()`），用错拿到对象而非值。
10. **Electron `file://` 面板（P2）**：若面板不在 HTTP origin，相对 fetch 失效；需 index 注入绝对 origin + CORS，**需实测**。

---

## 附录 A：明确"未确认/需运行时验证"

- `follow.activate` 默认值，及 `activate:false` 时是否仍会被首帧 `promote` 拉起 Agent。
- `sessionQuery.listSessions` 的 `compareSessions` 精确排序键（代码可见按 header 比较，tie-break 未逐行确认）。
- 桌面审批卡片在 Host 已结算后的退出行为。
- 设置页"导航级"slot 名（`settings.general.item` 已确认；更上层页面注册机制未验证）。
- 面板实际 origin（HTTP vs `file://`）。
- `ctx.typertGateway.hasLiveClient()` 是否等价"有浏览器在线"（名字如此，未逐行读实现）。
- `userQuestions` 投影值的完整内部字段（`UserQuestionProjectionView` 未在 asar 展开）。
- `deliverables/presented` 是否出现在 `follow` 的 records 中（理论上是 session 事件，未逐行验证 paginate 过滤）。

---

## 附录 B：上下文用量 / 指令目录 / 斜杠命令（task-5 实测契约）

以下契约均从运行版 `app.asar`（0.2.2-rc.1）读出，并在真实网关上验证过形状；实现见 `plugin/lib/{sessions,bridge,live,transcript}.js`。

### B.1 上下文用量（§2.9）
- `sessionController.projections({sessionId})` → `null | {asOfSeq, values}`；`values.contextPressure = {pressureTokens?, projectedTokens?, contextWindow?}`，`values.contextBreakdown = {systemTokens, toolsTokens, messageTokens}`，`values.tokenUsage = {uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}`（后者是整条日志累计，不直接当 pressure）。
  - 来源：`node_modules/@deepseek-ai/dsh-api-session-controller/lib/typert.remote-client.js` L156–L165（zod 声明，`contextPressure` 字段语义注释齐全）。
- `usedTokens = projectedTokens ?? pressureTokens`；`percent = min(100, round(usedTokens / contextWindow * 100))`；只报压力不报容量时省略 `percent`/`contextWindow`。
- 冷会话/投影缺失的回退扫描：最后一条 `'request/context'` 事件 `data = {provider, model, contextWindow?, systemPromptUpdate?}`，最后一条 `assistant/message` 的 `data.usage = {inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?}`；`pressureTokens = inputTokens + cacheReadTokens + cacheWriteTokens`。
- 上下文对象同时放进 `buildDetail` 与列表摘要（摘要用内存缓存，随 `session` 帧刷新）；`context: null` 表示新会话还没有任何模型请求。

### B.2 斜杠命令（§2.10/§2.11）
- 服务：`ctx.commands`（`@deepseek-ai/dsh-commands`）。
  - `list(agent)` **同步**返回按 name 排序的 descriptor 数组：`{definitionId?, name, description, input?: {hint, attachments?}}`。
  - `find(agent, name)` **同步**返回 definition（含 `handler`；未知名返回 `undefined`）。
  - `execute(agent, line, submittedAttachments, signal)` **async**：内部 `parseCommand`（`/^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u`）解析，成功先追加 `command/run {commandId, name, args?, source}`,结束后追加 `command/done {commandId, kind:'success'|'error', text?, sourceEventSeq?}`；语法/未知命令返回 `undefined` 且不写事件。源码：`app.asar` 内 `node_modules/@deepseek-ai/dsh-commands/lib/index.js`（`normalizeDefinition` ~L150、`list/find/execute` ~L287–L345）。
  - 手机侧只把 4 个核心第一方命令归 `group:'command'`（compact/goal/plan/feedback，桌面固定顺序）；**其它所有 descriptor**（非核心第一方贡献、第三方插件、以及没有 `definitionId` 的命令）一律归 `group:'plugin'`，`plugin` 取已知中文映射或 definitionId 末段。实测运行实例中 FastFollow 的 `computer-use` descriptor **没有 `definitionId`**（`{name:'computer-use', description:'…', input:{hint:'[off|message]'}}`），因此按**命令名**做本地化映射（title 电脑操作、plugin FastFollow）——若将来它带上 `@deepseek-ai/dsh-computer-use` 定义 id，映射表已同时覆盖该 id。permission/export/model 桌面弹窗命令继续过滤。
  - 执行语义：HTTP 只做“受理”（202），不 await handler（压缩可能持续数分钟）；结果靠 `command/run`/`command/done` 折叠成 `notice` 项推给手机（`transcript.js` 中 id=`cmd_<commandId>`, run→执行中、success→已完成、error→失败）。
- 技能：`ctx.sessionSkillCatalog.list({sessionId}, signal)` → `{skills:[{name, description, whenToUse?, path?, modelInvocable}]}`，冷会话可读、不会唤醒 Agent。
- Agent 解析：`sessionController.resolveAgent(sessionId)` → `{agent}` 或 `{error}`（`app.asar` `.../dsh-api-session-controller/lib/types/agent.js` L139–L160 附近）；冷会话会 resume，所以 composer 目录用 `agents.get(sessionId)`（不唤醒）决定是否走静态回退，只有执行命令时才允许 resolve/resume。
- 只读守卫：`session readOnly`（origin==='subagent'）的会话拒绝 `POST /commands`（409 `subagent_read_only`）与所有写操作一致；远程控制关闭时 403。
