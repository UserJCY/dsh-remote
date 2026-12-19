# DSH 远程 — 线协议 v1（权威契约）

> 手机 App / 移动端 Web UI ⇄ DSH 插件网关之间的唯一契约。Host 实现、Web UI、Android 原生桥都以此为准；要改协议必须先改本文档。
> 协议版本：`1`。Breaking change 必须升主版本，并在 `/api/v1/health` 的 `protocol` 字段体现。

## 0. 约定

- Base URL：`http://<电脑局域网IP>:<端口>`，默认端口 `8765`，路径前缀 `/api/v1`。
- 编码：JSON（UTF-8），时间戳一律 **epoch 毫秒整数**；二进制走独立接口。
- ID：字符串。会话 ID、附件 ID、审批 ID、问题 ID 均由服务器生成；客户端不解析格式。
- 鉴权：
  - 所有 `/api/v1/*` 接口（除 `health`）要求令牌：`Authorization: Bearer <token>`。
  - 允许 `?token=<token>` 查询参数（供 SSE、`<img>`、`<a download>` 等无法设置请求头的场景）。
  - 配对后的 App 保存 `{baseUrl, token, deviceId}`；桌面面板可轮换令牌（旧令牌立刻失效）。
  - 写请求建议带设备头：`X-Dsh-Device-Id: <uuid>`、`X-Dsh-Device-Name: <urlencoded 名称>`，用于面板展示在线设备。
- 错误响应：HTTP 4xx/5xx + JSON：
  ```json
  { "error": { "code": "unauthorized", "message": "invalid token", "details": null } }
  ```
  码表：`unauthorized`(401) / `not_found`(404) / `invalid_request`(400) / `conflict`(409) / `unsupported`(426) / `unavailable`(503) / `internal`(500)。
- 写操作成功一般返回 `{ "ok": true, ... }`；批量/实体返回资源对象。
- `GET /api/v1/health` 不需要令牌，用于连通性自检：
  ```json
  { "ok": true, "name": "dsh-remote", "version": "1.0.0", "protocol": 1,
    "requiresToken": true, "hostName": "JERRY-PC", "startedAt": 1764331200000,
    "hints": { "lanIsolationHint": "电脑只有一个局域网地址…" } }
  ```
  - `hints` 为**可选**诊断字段，只在网关判断出可能连不上时出现；可能包含 `loopbackOnlyHint`（网关只绑了 127.0.0.1）、`noLanAddressHint`（没有局域网地址）、`lanIsolationHint`（电脑只有一个可用地址，可能双频/AP 隔离）、`subnetMismatchHint`（本次连接两端不在同一子网）。客户端可原样展示在“连接失败”提示里；不含令牌。 

## 1. 配对

### 1.1 配对二维码内容
App 扫码得到的是一段 URL scheme 文本（UTF-8，整体进 QR）：

```
dshremote://pair?v=1&u=http%3A%2F%2F192.168.1.5%3A8765&urls=http%3A%2F%2F192.168.1.5%3A8765%2Chttp%3A%2F%2F10.0.0.5%3A8765&t=<token>&n=<电脑名>
```

- `u`：首选 Base URL（= `urls[0]`；面板/网关按“真实网卡 + 私网 IPv4”排序后的第一个）
- `urls`：**可选，向后兼容**。网关所有可用局域网地址 URL 的逗号分隔列表（整体再做一次 URL 编码；客户端 `URLSearchParams` 解码一次后按 `,` 分割）。顺序即建议的重试顺序，`u` 一定在列表内。列表已排除 127.0.0.1、VMware/Hyper-V/WSL/VPN 等虚拟网卡和 169.254 link-local 地址；只有一个地址时列表也只有一项。旧客户端不认识该参数时忽略即可。
- `t`：令牌（256-bit，hex 或 base64url）
- `n`：电脑显示名（可空）
- App 解析后写入本地，随后 `GET /api/v1/server` 校验，再 `POST /api/v1/devices` 登记设备名。**连接失败时应按 `urls` 顺序逐个重试**；全部失败可再用 §1.3 的 UDP 发现刷新候选。

### 1.2 已配对信息
`GET /api/v1/server` （鉴权）
```json
{
  "name": "DSH 远程", "version": "1.0.0", "protocol": 1,
  "hostName": "JERRY-PC", "platform": "win32",
  "startedAt": 1764331200000,
  "features": { "approvals": true, "questions": true, "uploads": true, "downloads": true,
                "deliverables": true, "modelSwitch": true, "createSession": true, "search": false,
                "context": true, "composer": true },
  "approvalMode": "auto",
  "limits": { "maxUploadBytes": 67108864, "maxMessageChars": 100000 },
  "defaults": { "provider": "opencode-go", "model": "deepseek-v4.1-flash", "reasoningEffort": "max" }
}
```
- `features.approvals=false` 表示手机端无法直接回答审批（只展示请求内容与「请在电脑上处理」）；`features.questions` 同理。
- `features.context`：Host 能提供上下文用量（§2.9），手机端才显示上下文小图标；`features.composer`：Host 能提供指令/技能目录（§2.10）与指令执行（§2.11），手机端才显示输入框上方的选择按钮。
- `approvalMode`：`auto`（桌面不在线时手机接管）| `always`（手机接管）| `never`（只读）。手机端按此决定审批卡是否可出现按钮。

`POST /api/v1/devices`  `{ "name": "Pixel 9", "platform": "android" }` → `{ "ok": true }`（记入面板设备列表）

### 1.3 局域网发现（UDP 8766）
手机不知道电脑当前地址时（跨频段、多网卡、IP 变化、Wi-Fi 重连），向 **UDP 8766** 发送探测包：

```
请求（ASCII，无 token）：DSH-REMOTE-DISCOVER/1
回复（JSON）：
{ "protocol": 1, "name": "dsh-remote", "version": "1.0.0",
  "hostName": "JERRY-PC",
  "urls": ["http://192.168.1.5:8765", "http://10.0.0.5:8765"] }
```

- 端口固定 **8766（UDP）**；网关只绑 `0.0.0.0`，不需要令牌，**回复不含任何敏感信息**（无 token）。
- 网关只对完全匹配的探测包回复（容忍结尾 `\r\n`/`\0`），其他内容静默忽略；接受包长上限 64KB。
- `urls` 与 §1.1 配对载荷的 `urls` 同源、同序（真实局域网地址，排除 loopback/虚拟网卡/link-local）。
- 广播/组播地址由 App 决定（常用 `255.255.255.255` 或子网广播）；网关**不主动广播**，也不回复非 8766 来源端口以外的问题。
- 网关禁用发现或 8766 被占用时无回复：App 应回退到“手动输入地址/重新扫码”，不要当作服务器不存在。
- 安全边界：同一局域网内任意主机都能收到该回复（类似 mDNS），但回复不含令牌，实际连接仍需配对令牌。

## 2. 工作区与会话

### 2.1 会话列表快照
`GET /api/v1/sessions?archived=0`
```json
{
  "rev": 12,
  "workspaces": [
    { "id": "ws_1", "title": "dsh-remote", "path": "D:\\Programs\\dsh-remote", "sessionIds": ["s_1", "s_2"] }
  ],
  "sessions": [
    {
      "id": "s_1",
      "title": "手机远程控制开发",
      "workspaceId": "ws_1",
      "status": "running",
      "createdAt": 1764300000000,
      "updatedAt": 1764330000000,
      "pinned": false,
      "archived": false,
      "model": { "provider": "opencode-go", "model": "deepseek-v4.1-flash", "reasoningEffort": "max" },
      "lastPreview": "现在把网关的 SSE 心跳加上…",
      "lastRole": "assistant",
      "isSubagent": false, "subagent": false, "origin": "session", "readOnly": false
    },
    {
      "id": "s_sub", "title": "设计agent", "workspaceId": "dir:D:\\Programs\\Thomemoria",
      "status": "running", "createdAt": 1764300000000, "updatedAt": 1764330000000,
      "pinned": false, "archived": false, "model": null,
      "lastPreview": "正在分析配色…", "lastRole": "assistant",
      "isSubagent": true, "subagent": true, "origin": "subagent", "readOnly": true,
      "parentSessionId": "s_parent"
    }
  ]
}
```
- `status`：`idle` | `running` | `waiting_approval` | `waiting_question` | `error`
- 排序：`workspaces[].sessionIds` 的顺序即桌面侧边栏顺序（置顶在前，其余按更新时间）。**分组与 DSH 0.3 桌面 `groupByWorkspace` 对齐**：先是注册工作区（`id` 为 workspaceId，成员 = `workspace.sessionIds` 中可见的会话）；所有未被任何注册工作区计入的可见会话，合并为末尾**唯一一个**未分组组 `{id:null,title:'未分组',path:null}`（`workspaceId` 为 null）。注册工作区存在时不再按 cwd 生成 `dir:<cwd>` 组（否则会与同名注册工作区重复，如两个「新建文件夹」）；仅当注册表为空（冷启动/旧 Host）时才退回按 cwd 的 `dir:<cwd>` 兜底组（`kind:'directory'`）。
- **side 会话**（Host `origin:'side'`）与桌面一致，不出现在会话列表里（子代理 `origin:'subagent'` 仍按上一条列出并只读折叠）；`blank:true` 的空白会话默认不显示（手机端「显示空白会话」可临时显示），`archived:true` 默认不显示（`archived=1` 才含）。
- **子代理会话**：以 Host 的 `origin==='subagent'` 为**唯一**判定。只有这类会话是 `subagent:true / readOnly:true`，出现在列表但恒 `pinned:false`、`archived:false`（归档语义跳过），`parentSessionId` 为直接父会话，客户端显示「子代理」标识并折叠、隐藏发送/停止/改名/置顶/归档/换模型等写入口。
- **seeded/child 会话**（只有 `parentSession` 元数据、`origin` 不是 `subagent`）：按**普通会话**返回（`subagent:false / origin:"session" / readOnly:false`），照常平铺、可发送/改名/归档，`archived` 为 Host 真实值；`parentSessionId` 仅作为信息字段返回（供调试/父会话链接），不影响分类。
- `lastPreview`：最近一条消息的纯文本摘要（去掉 Markdown 标记，≤140 字），没有则 null。
- `model`：该会话自己的模型选择。网关从 Host 的 `modelSelection` 投影读取（wire 形状 `{lastUsed, next}`，取 `next ?? lastUsed`；即用户待切换/最近一次请求实际使用的模型），必要时回退到会话日志里最后一条 `request/context`，都取不到才回退部署默认模型。所以不同会话可以显示不同模型（例如 DeepSeek V4.1 Flash / GLM-5.3）。
- `blank`：Host 的「空白会话」位。网关会把它规范成「没有任何内容」——只要该会话有 `lastPreview`、收到过活动（`api-session/activity`）、开始过回合或仍在运行，就不再是 `blank`（agent 创建/接管的会话没有人类回合，但已有消息，必须显示）。手机端默认隐藏 `blank:true` 的会话，可在「⋯」菜单里临时显示。
- `rev`：列表快照版本，单调递增；客户端只用它丢弃过期响应，不做增量。
- 客户端默认每 15s 拉一次兜底；SSE 的 `sessions` 事件会即时推送。

### 2.2 会话详情
`GET /api/v1/sessions/{id}`
```json
{
  "session": {
    "id": "s_1", "title": "手机远程控制开发", "workspaceId": "ws_1",
    "cwd": "D:\\Programs\\dsh-remote", "status": "running",
    "createdAt": 1764300000000, "updatedAt": 1764330000000,
    "pinned": false, "archived": false,
    "model": { "provider": "opencode-go", "model": "deepseek-v4.1-flash", "reasoningEffort": "max" },
    "context": {
      "usedTokens": 123456, "pressureTokens": 120000, "projectedTokens": 123456,
      "contextWindow": 1000000, "percent": 12,
      "breakdown": { "systemTokens": 8000, "toolsTokens": 12000, "messageTokens": 103456 }
    },
    "turnStartedAt": 1764329990000,
    "queue": [ { "id": "q_1", "text": "下一条待处理的消息…" } ],
    "pending": {
      "approvals": [ /* ApprovalRequest，见 3.4 */ ],
      "questions": [ /* QuestionRequest，见 3.5 */ ]
    },
    "deliverables": [
      { "id": "d_1", "name": "dsh-remote-debug.apk", "path": "Android\\app\\build\\outputs\\apk\\debug\\app-debug.apk",
        "size": 8123456, "mime": "application/vnd.android.package-archive",
        "downloadUrl": "/api/v1/files?sessionId=s_1&path=...&token=...", "createdAt": 1764330000000 }
    ],
    "isSubagent": false, "subagent": false, "origin": "session", "readOnly": false
  }
}
```
- **子代理会话**（`origin:'subagent'`）的详情返回 `readOnly:true`、`subagent:true`、`parentSessionId`；`queue` 恒为 `[]`、`pending` 恒为空（Host 不向子代理路由提供 state/queue），`workspaceId` 在未注册 workspace 时用 `dir:<cwd>`。客户端对 `readOnly:true` 的会话只展示历史与元信息。只有 `parentSession` 元数据的 seeded 会话走普通详情（有 queue/pending、可写）。
- `context`：上下文用量（§2.9），没有可用的占用数据时为 `null`。该字段随 `session` SSE 帧一起更新，客户端无需额外轮询。

### 2.3 历史消息（倒序分页）
`GET /api/v1/sessions/{id}/messages?limit=30&before=<seq>`
```json
{
  "sessionId": "s_1",
  "items": [ /* MessageItem[]，按 seq 升序 */ ],
  "hasMore": true,
  "oldestSeq": 128,
  "revision": 42
}
```
- 不带 `before`：返回最新 `limit` 条；`before`：返回 seq < before 的最近 `limit` 条。
- `hasMore` 表示还有更早的；向上滚动加载。
- 子代理会话的历史同样通过本接口返回（网关内部用 subagent address 读取，客户端无感知）；其标题/模型来自投影或转录。

### 2.4 发送消息
`POST /api/v1/sessions/{id}/messages`
```json
{ "text": "帮我看下这个报错", "attachmentIds": ["att_1"], "mode": "queue", "clientRequestId": "uuid-1" }
```
- `mode`：`queue`（当前回合结束后处理）| `interrupt`（打断当前回合再发）。会话空闲时忽略。
- `clientRequestId`（可选，建议必传）：客户端生成的 UUID，用于网络重试幂等；同一 id 重发不会重复发言。服务端内部把它映射为 DSH 的 requestId。
- 返回 `202 { "ok": true, "messageId": "m_...", "mode": "queue" }`
- 附件先经 §4 上传拿 `attachmentIds`；图片和文件可混发。
- 会话冷（未加载）时网关负责唤醒/恢复；失败返回 `503 unavailable`。
- `interrupt` 的 Host 语义 = 先中断当前回合，再把消息按 `queue` 投递；客户端只需发一次请求。

### 2.5 中断
`POST /api/v1/sessions/{id}/cancel` → `{ "ok": true }`

### 2.6 会话操作
| 接口 | 请求体 | 返回 |
|---|---|---|
| `POST /api/v1/sessions/{id}/title` | `{"title":"新标题"}` | `{"ok":true,"title":"新标题"}` |
| `POST /api/v1/sessions/{id}/pinned` | `{"pinned":true}` | `{"ok":true}` |
| `POST /api/v1/sessions/{id}/archived` | `{"archived":true}` | `{"ok":true}` |
| `POST /api/v1/sessions/{id}/model` | `{"provider":"opencode-go","model":"deepseek-v4.1-flash","reasoningEffort":"max"}` | `{"ok":true}` |

- **只读会话守卫**：上述写操作（以及 §2.4 发送、§2.5 中断）对**真正的子代理会话**（`origin==='subagent'`）一律返回 `409 { "error": { "code": "subagent_read_only", "message": "子代理会话只能查看" } }`；只有 `parentSession` 元数据的 seeded 会话按普通会话处理，不触发该守卫。客户端对 `readOnly:true` 的会话不要发起这些请求。附件与工作区文件下载不受影响。

### 2.7 新建会话
`POST /api/v1/sessions`
```json
{ "workspaceId": "ws_1", "title": null, "provider": "opencode-go", "model": "deepseek-v4.1-flash", "reasoningEffort": "max" }
```
→ `{ "session": { ...SessionSummary } }`（新建出来是 `idle`，随后可直接发消息）

### 2.8 模型目录
`GET /api/v1/models`
```json
{
  "providers": [
    { "id": "opencode-go", "name": "opencode-go",
      "models": [
        { "id": "deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash",
          "contextWindow": 1000000, "maxTokens": 384000, "input": ["text","image"],
          "reasoningEfforts": [ {"id":"off","name":"off"}, {"id":"max","name":"max"} ] }
      ] }
  ],
  "default": { "provider": "opencode-go", "model": "deepseek-v4.1-flash", "reasoningEffort": "max" }
}
```

### 2.9 上下文用量
`GET /api/v1/sessions/{id}/context`（是否可用见 `features.context`）
```json
{
  "context": {
    "usedTokens": 123456,
    "pressureTokens": 120000,
    "projectedTokens": 123456,
    "contextWindow": 1000000,
    "percent": 12,
    "breakdown": { "systemTokens": 8000, "toolsTokens": 12000, "messageTokens": 103456 },
    "model": { "provider": "opencode-go", "model": "deepseek-v4.1-flash" }
  }
}
```
- 取值与桌面端输入框下方的小圆环一致：`usedTokens = projectedTokens ?? pressureTokens`，`percent = min(100, round(usedTokens / contextWindow * 100))`。
- `pressureTokens`：最近一次模型请求的提示词规模（未缓存输入 + 缓存读/写）；`projectedTokens`：下一次请求预计规模；`contextWindow`：当前模型路由的上下文容量。
- `breakdown` 是启发式构成（系统提示词 / 工具 / 对话），只用于展示大致构成，**不是**计费数据；Host 未提供时省略。
- 三者的可用性独立：Host 只报出压力但没报容量时依然返回，`percent` 与 `contextWindow` 省略（客户端应隐藏圆环或显示为不可用）。
- 会话从未发生模型请求（新会话）时返回 `{ "context": null }`。
- 该对象同时内嵌在 §2.2 会话详情与会话列表项的 `context` 字段中；SSE 的 `session` 帧会随压力变化推送更新（节流），客户端不要高频轮询本接口。

### 2.10 指令与技能目录
`GET /api/v1/sessions/{id}/composer`（是否可用见 `features.composer`）
```json
{
  "sessionId": "s_1",
  "commands": [
    { "name": "compact", "title": "压缩上下文", "description": "压缩较早的对话，释放上下文空间",
      "hint": null, "needsInput": false, "attachments": false, "group": "command", "plugin": null },
    { "name": "goal", "title": "目标", "description": "设置或查看长期任务的目标",
      "hint": "<目标描述>", "needsInput": true, "attachments": false, "group": "command", "plugin": null },
    { "name": "deploy", "title": "deploy", "description": "Run deployment",
      "hint": "<env>", "needsInput": true, "attachments": false, "group": "plugin", "plugin": "部署插件" }
  ],
  "skills": [
    { "name": "office-xlsx", "title": "office-xlsx", "description": "创建/读取 Excel 表格", "modelInvocable": true }
  ]
}
```
- `commands`：Host 的命令目录（已按“指令组在前、插件组在后”排序）。`group:"command"` 是**核心**第一方指令（压缩上下文 / 目标 / 计划 / 反馈，`title`/`description` 已本地化成中文，顺序固定）；`group:"plugin"` 是插件或其他扩展注册的指令（含 `FastFollow` 的 `computer-use` 这类运行时注册、没有 `definitionId` 的命令），`plugin` 给出插件显示名（无法判定时用命令名）；插件组内再按插件名、标题排序。
- 需要桌面交互弹窗的指令（权限 / 导出日志 / 模型选择）不在手机目录中，手机用已有的模型/权限入口。
- `needsInput:true`（或 `hint` 非空）表示该指令需要参数：客户端把 `/name ` 插入输入框让用户继续编辑；`needsInput:false` 的指令点击后可直接执行（见 §2.11）。
- `skills`：当前会话组合下用户可调用的技能。技能没有 Host 执行接口，客户端选择后把 `/name ` 作为普通文本插入输入框，由 Host 在下一步自动加载技能正文。
- 冷会话（未加载 Agent）也能取到核心指令与技能；此时可能缺少插件指令。
- 会话不存在返回 404；Host 的指令或技能服务不可用时 `features.composer=false`，客户端不显示入口。

### 2.11 执行指令
`POST /api/v1/sessions/{id}/commands`
```json
{ "line": "/compact" }
```
- `line`：完整斜杠命令行（含 `/`；可带参数，如 `/goal 完成 1.0`）。首字节必须是 `/`。
- 返回 `202 { "ok": true, "accepted": true }`：指令已受理并在 Host 上异步执行，结果通过会话事件进入转录（见 §6 `notice`），客户端不要阻塞等待。
- 返回 `200 { "ok": false, "code": "unknown_command" }`：Host 没有该指令或语法不合法（`line` 不以 `/` 开头同样返回该码）。
- 只读子代理会话返回 `409 subagent_read_only`；网关关闭远程控制时返回 `403 unauthorized`；会话无法唤醒时返回 `503 unavailable`。
- 执行失败（例如回合运行中无法压缩）不会体现在本响应里，而是作为一条 `notice` 项进入转录（`/$name 失败：…`）。

## 3. 实时流（SSE）

### 3.1 建连
`GET /api/v1/events?token=<token>&archived=0`
响应：`200 text/event-stream`，`Cache-Control: no-cache`，`Connection: keep-alive`。
每个 SSE 事件格式：
```
id: 123
event: <type>
data: <一行 JSON>

```
- 服务器每 15s 发 `ping`；客户端 40s 收不到任何事件即视为断线并重连。
- 客户端断线重连后必须执行 **resync**：`GET /sessions` →（若在对话页）`GET /sessions/{id}/messages` → `POST /watch`。服务器不做事件重放。
- 同一客户端可以有多个 SSE 连接，互不影响。

### 3.2 事件类型

**`hello`**（建连后第一条）
```json
{ "protocol": 1, "server": { "name": "DSH 远程", "hostName": "JERRY-PC", "version": "1.0.0" },
  "rev": 12, "startedAt": 1764331200000 }
```

**`sessions`**（列表快照，变化时推送，节流 ≥500ms）
```json
{ "rev": 13, "workspaces": [ ... ], "sessions": [ ... ] }
```
结构与 §2.1 相同。

**`session`**（单个会话详情变化：标题/状态/模型/队列/审批/问答/交付物/上下文用量）
```json
{ "rev": 14, "session": { /* §2.2 session 对象，含 context */ } }
```

**`transcript`**（watch 后的初始历史，或 resync 后要求重发）
```json
{ "sessionId": "s_1", "items": [ /* MessageItem[] */ ], "revision": 42, "hasMore": true, "oldestSeq": 128 }
```

**`item`**（增量：追加/更新/删除消息项）
```json
{ "sessionId": "s_1", "revision": 43, "op": "append", "item": { /* MessageItem */ } }
{ "sessionId": "s_1", "revision": 44, "op": "update", "id": "m_12", "patch": { "status": "complete", "blocks": [ /* 新 blocks */ ] } }
{ "sessionId": "s_1", "revision": 45, "op": "remove", "id": "m_12" }
```
- `revision` 每个会话单调递增；客户端丢弃 `revision <= 已知值` 的事件。
- 流式文本：`op:"update"` 节流 ≤10 次/秒，`item.status="streaming"`，完成时最后再推一次 `status:"complete"`。

**`turn`**（回合开始/结束，用于通知与状态）
```json
{ "sessionId": "s_1", "state": "started", "at": 1764330000000 }
{ "sessionId": "s_1", "state": "ended", "at": 1764330030000, "reason": "complete" }
```
`reason`：`complete` | `cancelled` | `error`。

**`approval`** / **`approval.resolved`**
```json
{ "approval": { /* ApprovalRequest */ } }
{ "id": "ap_1", "decision": "allow", "decidedBy": "desktop" }
```

**`question`** / **`question.resolved`**
```json
{ "question": { /* QuestionRequest */ } }
{ "id": "q_2", "cancelled": false }
```

**`resync`**（服务器认为客户端状态可能过期，例如事件积压/内部重连）
```json
{ "reason": "overflow" }
```

**`notice`**（服务器级提示，如令牌将被轮换）
```json
{ "level": "warn", "text": "桌面端已重新生成配对令牌，请重新扫码" }
```

**`ping`**
```json
{ "at": 1764330000000 }
```

### 3.3 订阅（watch）
`POST /api/v1/watch`  
```json
{ "sessionIds": ["s_1", "s_2"] }
```
→ `{ "ok": true, "watching": ["s_1","s_2"] }`
- 服务器随后对该连接发送被 watch 会话的 `session` + `transcript` 事件；取消：再发一次不含该 id 的列表。
- 不在 watch 列表里的会话只推 `sessions` 列表变化，不推 `item`。
- 连接断开后 watch 集合自动清空。
- 子代理会话同样可被 watch：`transcript`/`item`/`session` 事件照常推送（网关内部使用 subagent address 跟随）。

### 3.4 审批请求（ApprovalRequest）
```json
{
  "id": "ap_1", "sessionId": "s_1", "createdAt": 1764330000000,
  "title": "允许执行命令？", "toolName": "pwsh",
  "description": "Get-ChildItem -Recurse | Measure-Object",
  "options": [
    { "id": "allow", "label": "允许", "kind": "allow" },
    { "id": "allow_always", "label": "本次会话总是允许", "kind": "allow", "remember": true },
    { "id": "deny", "label": "拒绝", "kind": "deny" }
  ],
  "details": { "args": { /* 工具参数摘要，可能被截断 */ } },
  "expiresAt": 1764330300000
}
```
回答：`POST /api/v1/approvals/{id}` `{ "decision": "allow" }` → `{ "ok": true }`（402/409：已过期或被桌面端回答）
> 选项集合由 Host 映射生成；若 Host 侧无法为第三方插件提供回答通路（API_NOTES 待确认），`features.approvals=false`，手机端只展示提示与“去电脑处理”。

### 3.5 问答请求（QuestionRequest，对应 ask_user）
```json
{
  "id": "call_xxx", "sessionId": "s_1", "createdAt": 1764330000000,
  "questions": [
    { "id": "q1", "header": "范围", "question": "第一版做到什么程度？",
      "multiSelect": false,
      "options": [ {"id":"o1","label":"一次做齐"}, {"id":"o2","label":"先最小可用"} ],
      "allowCustom": true }
  ],
  "expiresAt": 1764330600000
}
```
回答：`POST /api/v1/questions/{id}`
```json
{ "answers": [ { "questionId": "q1", "selected": ["o1"], "custom": "" } ] }
```
→ `{ "ok": true }`

## 4. 附件与文件

### 4.1 上传
`POST /api/v1/uploads?name=<urlencoded 文件名>&kind=image|file&mediaType=<mime>`
- Body：原始字节（`Content-Type: application/octet-stream`），不用 multipart。
- 返回：
```json
{ "attachment": { "id": "att_1", "kind": "image", "name": "photo.jpg",
  "mime": "image/jpeg", "size": 348921, "width": 3024, "height": 4032,
  "url": "/api/v1/attachments/att_1?token=..." } }
```
- 限制：图片单张 ≤ 20MB，文件 ≤ `limits.maxUploadBytes`；超限 413。

### 4.2 读取附件
`GET /api/v1/attachments/{id}?token=...` → 原始字节，`Content-Disposition: inline; filename*=UTF-8''...`。
图片用于 `<img>` 直接展示；文件用于下载。

### 4.3 下载 DSH 产物（工作区文件）
先解析再下载（避免客户端拼路径）：
`POST /api/v1/files/resolve` `{ "sessionId": "s_1", "path": "Android\\app\\build\\...\\app-debug.apk" }`
→ `{ "file": { "name": "app-debug.apk", "path": "...", "size": 8123456, "mime": "application/octet-stream",
               "downloadUrl": "/api/v1/files?sessionId=s_1&path=...&token=..." } }`
- `path` 支持绝对路径或相对会话 cwd；服务器做工作区/沙箱校验，越界或不存在返回 404/403。
- 下载：`GET /api/v1/files?sessionId=...&path=...&token=...` → 字节流，`Content-Disposition: attachment`。
- 交付物列表见 §2.2 `deliverables`，`downloadUrl` 已带令牌，App 直接用系统下载器/WebView 下载监听保存。

## 5. 桌面面板接口（给 client.js 用）

> DSH 桌面是 Electron，面板文档可能是 `file://` origin；面板必须能用「绝对网关地址 + CORS」取数，也兼容同源相对路径。两种入口返回同一份快照。

### 5.1 网关入口（主路径，仅 loopback）
- `GET http://127.0.0.1:8765/api/v1/desktop/panel`
- `POST http://127.0.0.1:8765/api/v1/desktop/panel`（必须带 `X-Dsh-Panel: 1`）
- 仅接受 loopback 来源；若带 `Origin`，只允许 `null`、`http://127.0.0.1`、`http://localhost`（任意端口），以及 DSH 桌面壳的自定义协议来源 `dsh-app://app`（Electron 渲染进程 origin）。
- CORS：允许时回显 Origin（或 `*`），`Vary: Origin`，允许方法 `GET,POST,OPTIONS`，允许头 `content-type,x-dsh-panel,x-requested-with`，预检带 `Access-Control-Allow-Private-Network: true`；`OPTIONS` 返回 204。
- 动作：`{action:"regenerateToken"}` → `{ok, qrPayload, tokenShort}`；`{action:"removeDevice", deviceId}`；`{action:"setEnabled", enabled}` → `{ok, restartRequired}`；`{action:"revealToken"}` → `{token}`。

### 5.2 同源入口（备用：当 GUI 是 HTTP origin 时）
- `GET/POST /dsh-remote/panel.json`（DSH webServer 注册的 loopback 前缀路由，逻辑与 5.1 相同；将来 GUI 若是 HTTP origin 则相对 fetch 可直接用）。

### 5.3 快照结构
```json
{ "enabled": true, "port": 8765,
  "urls": ["http://192.168.0.133:8765", "http://10.0.0.5:8765"],
  "preferredUrl": "http://192.168.0.133:8765",
  "tokenShort": "ab12",
  "qrPayload": "dshremote://pair?v=1&u=...&t=...&n=...",
  "devices": [ { "id":"dev_1", "name":"Pixel 9", "platform":"android",
                 "lastSeenAt":1764330000000, "address":"192.168.1.8" } ],
  "activeConnections": 1, "version": "1.0.0", "protocol": 1,
  "hostName": "Lenovo", "startedAt": 1764331200000,
  "discoveryEnabled": true, "discoveryPort": 8766 }
```
- `urls`：本机所有可用局域网地址 URL（已排除 loopback/虚拟网卡/link-local），`preferredUrl = urls[0]`；`qrPayload` 里同样带完整 `urls` 列表。
- `discoveryEnabled`/`discoveryPort`：UDP 发现服务状态与端口（§1.3），面板可据此提示“局域网自动发现已启用/端口被占用”。
- 快照**不返回完整 token**；面板用 `qrPayload` 画二维码，需要复制令牌时调 `revealToken`。
- `regenerateToken` 会让所有已配对手机失效，并在 SSE 广播 `notice`。

## 6. 渲染模型（MessageItem / Block）

一条会话消息 = 一个 `MessageItem`；流式期间同一 item 通过 `update` 变化。

```json
{
  "id": "m_42",
  "seq": 421,                    // 会话内单调递增，用于排序/分页
  "role": "user",                // user | assistant | system
  "at": 1764329900000,
  "status": "complete",          // complete | streaming | error | cancelled
  "blocks": [ /* Block[] */ ],
  "meta": { "model": "deepseek-v4.1-flash", "durationMs": 8421, "tokensIn": 1234, "tokensOut": 567 }
}
```

Block 类型：

```json
{ "type": "text", "text": "Markdown 文本，可含 $行内公式$ 与 $$块公式$$" }
{ "type": "reasoning", "text": "思考过程…", "durationMs": 3200 }
{ "type": "image", "attachment": { /* AttachmentRef，见 4.1 */ } }
{ "type": "file",  "attachment": { /* AttachmentRef */ } }
{ "type": "tool", "callId": "call_1", "name": "pwsh", "title": "运行命令",
  "status": "ok",              // running | ok | error | denied | cancelled
  "summary": "Get-ChildItem -Recurse",    // 单行摘要，折叠状态展示
  "input": "…（JSON 字符串，≤8KB，超出截断）",
  "output": "…（≤16KB，超出截断）",
  "truncated": false, "startedAt": 1764329900000, "endedAt": 1764329905000 }
{ "type": "notice", "level": "info", "text": "上下文已压缩" }
```

规则：
- `user` 消息的 blocks 一般是 1 个 text + 若干 image/file。
- `assistant` 消息 blocks 顺序即生成顺序：reasoning → text → tool → …；**流式时** blocks 可以只有一个 streaming 的 text/reasoning，完成后补齐为最终 blocks。
- 工具调用的 `input/output` 全量数据由客户端按需请求（v1 可只给截断文本；折叠展开只显示这里给的内容）。
- 附件 URL 字段由服务器生成，已带 `token` 查询参数，客户端拼上 base URL 即可。
- `notice` 用于渲染 DSH 的压缩、错误、系统提示等非对话内容。
- 斜杠指令（§2.11，含桌面端执行的指令）折叠成 `role:"system"` 的 notice 项：执行中 `/$name 执行中…`，成功 `/$name 已完成`（Host 返回文本时追加在冒号后，≤400 字），失败 `/$name 失败：…`（`level:"error"`）。同一指令的 run/done 合并为一条 item（id 由 commandId 派生）。
- 单条 item 的 JSON 建议 ≤64KB（工具输出截断），分页每页默认 30 条。

## 7. 客户端行为要求

1. **对账**：任何 4xx 后不要死循环重试；`401` → 显示“配对失效，请重新扫码”。
2. **重连**：断线后指数退避（0.5s→1s→2s→4s，上限 8s，持续重试），恢复后按 §3.1 resync。
3. **发送**：先本地乐观插入 `pending` 状态的消息项（客户端临时 id，服务器 `item append` 到达后用服务端 item 替换），并携带 `clientRequestId`；失败则标记红色可重试（重试复用同一个 `clientRequestId`）。
4. **排队/打断**：会话 `status != idle` 时，发送前弹层让用户选择“排队”或“打断”，按选择填 `mode`。
5. **滚动**：默认吸底；用户手动上翻后不强制回底，出现“回到底部”浮标；流式更新时保持当前阅读位置。
6. **离线缓存**：IndexedDB 缓存最近列表与每会话最近 50 条消息，断线/启动时先展示缓存，再静默刷新。
7. **通知**：App 前台时由 Web 端处理；后台由 Android 前台服务监听 SSE 的 `turn/approval/question` 事件发系统通知（点击打开对应会话）。
8. **多地址与发现**：连接失败时按配对载荷 `urls` 顺序重试（每个地址 2–3s 超时）；全部失败后向 UDP 8766 发送 §1.3 探测包刷新候选再重试；仍失败时把 `GET /api/v1/health` 的 `hints` 展示给用户（提示同频段/手机热点/检查双频隔离）。
9. **子代理会话**：以 `subagent:true`（= Host `origin:'subagent'`）识别，显示「子代理」徽标/折叠组并隐藏发送框、停止、改名、置顶、归档、换模型等写操作；可正常浏览历史与下载附件/文件。只有 `parentSession` 元数据、没有 `subagent` 标记的会话是普通会话，照常可写。
10. **上下文用量**：`features.context=true` 时在对话页顶部显示小圆环与百分比；`context` 为 `null` 或缺少 `percent` 时不显示。点击展开面板：`~已用 / 容量` 与 `breakdown` 构成行。数据只随 `session` 帧更新，不做高频轮询；`breakdown` 标注为估算。
11. **指令/技能入口**：`features.composer=true` 时在输入区显示入口（放在附件按钮上方）。选择需要参数的指令或技能时把 `/name ` 插入输入框（光标置尾）；点击不需要参数的指令直接 `POST /commands`，随后靠转录中的 notice 项反馈结果。目录拉取失败时静默隐藏入口，不打扰用户。

## 8. 兼容与演进

- `protocol` 主版本不同：客户端应提示并拒绝连接（除 health 外）。
- 新增可选字段不升版本；客户端必须忽略未知字段、未知 block 类型（按 `notice` 降级显示或跳过）。
- 服务端可以停用某能力（`features.*=false`），客户端隐藏对应入口。
- 旧版 App 依赖的字段如果必须删除，先保留一个版本的兼容输出。
