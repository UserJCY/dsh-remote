# DSH 远程 — 架构设计

> 目标：手机与电脑同一个局域网内直连 DSH，无需云端中转、无需账号，实时查看/操作所有会话，支持富文本渲染、图片与文件双向传输、审批与问答，断线自动恢复。
> 本文档定整体结构与分工；线协议以 `docs/PROTOCOL.md` 为准；DSH Host API 细节见 `docs/API_NOTES.md`。

## 1. 总体拓扑

```
┌────────────────────────────── 电脑（Windows） ──────────────────────────────┐
│  DSH NEXT（Electron / Node 主进程）                                          │
│  ┌──────────────┐   in-process    ┌──────────────────────────────────────┐  │
│  │ DSH Host 服务 │◄───────────────►│ dsh-remote 插件（本仓库 plugin/）      │  │
│  │ sessions/... │                 │  ├─ 网关 HTTP 服务 0.0.0.0:8765       │  │
│  └──────────────┘                 │  │   ├─ /api/v1/*  （REST + SSE）      │  │
│                                   │  │   ├─ /m/*       （移动端 Web UI）  │  │
│                                   │  │   └─ /pair      （配对页）          │  │
│                                   │  ├─ 令牌/设备注册（持久化）            │  │
│                                   │  ├─ 会话→渲染模型组装 + 事件推送        │  │
│                                   │  └─ 桌面面板同源路由 /dsh-remote/*      │  │
│                                   └──────────────────────────────────────┘  │
│  桌面 DSH Web GUI（127.0.0.1:58872）── 设置页「手机访问」面板（client.js）     │
└─────────────────────────────────────────────────────────────────────────────┘
                     ▲  局域网 HTTP + SSE（Bearer 令牌）
                     │
┌────────────────────┴──────────────────── Android 手机 ──────────────────────┐
│  DSH 远程 App（Android/，Kotlin + Compose 外壳）                             │
│   ├─ 配对：扫桌面面板二维码 → 保存 {url, token, deviceId}                     │
│   ├─ WebView：加载 http://<pc>:8765/m/  （移动端 Web UI，HTML/JS/CSS）        │
│   │    └─ Markdown / KaTeX / 代码高亮渲染、会话列表、对话、审批、问答          │
│   ├─ 原生桥：扫码、相册/拍照/文件选择、下载到系统下载目录、分享打开            │
│   └─ 前台服务：常驻 SSE 通知通道 → 回合完成/审批/提问 系统通知                │
└─────────────────────────────────────────────────────────────────────────────┘
```

要点：
- **直连**：手机直接访问电脑的局域网地址，数据不经过任何第三方服务器；旧的 Agents Anywhere 桥（云端 + Python connector）不再使用，但保留安装共存（用户口径）。
- **插件即服务**：网关随 DSH 启动而启动，DSH 退出即消失；每台电脑一个插件实例，端口默认 8765。
- **双端分离**：手机界面的“页面”由插件在 `/m/` 提供（HTML/JS 单页应用），App 外壳负责系统能力（扫码/文件/下载/通知/保活）。这样渲染质量与 UI 迭代速度都最好，APK 仍是一个完整原生应用。
- **断线恢复**：SSE 断线重连后做一次 `resync`（重拉列表 + 当前会话最近消息 + 重新 watch），不依赖事件序号重放，简单可靠。
- **状态持久化**：配对令牌、已配对设备、端口在插件状态目录（`~/.dsh/dsh-remote/state.json`，实现前按 API_NOTES 选官方存储方式），DSH 重启后手机免重新配对。

## 2. 仓库结构

```
D:\Programs\dsh-remote\
  docs\
    ARCHITECTURE.md        本文件
    PROTOCOL.md            线协议（权威契约，前后端都以它为准）
    API_NOTES.md           DSH Host API 调研结论（Host 实现依据）
    VERIFICATION.md        验收记录（后补）
  plugin\                  DSH 插件 = bundle（安装进 desktop profile）
    package.json           dsh.bundle.patch + dsh.client（桌面面板）
    cordis.patch.yml       插入 host 行 + client 行
    index.js               Host 半：apply(ctx, config) → 网关
    client.js              桌面「手机访问」设置面板（Client 半）
    lib\                   Host 实现（零运行时依赖）
      config.js            配置归一化
      gateway.js           装配：HTTP 服务 + SSE + 状态 + 服务桥
      http.js              node:http 路由/请求体/静态文件
      sse.js               SSE 连接管理与事件分发
      auth.js              令牌、设备、鉴权
      state.js             持久化状态
      pairing.js           QR payload、局域网地址枚举
      sessions.js          工作区/会话/模型 → 摘要
      transcript.js        DSH 事件 → 渲染模型（MessageItem/Block）
      live.js              订阅、全局变化节流推送
      prompt.js            发消息/排队/打断
      approvals.js         审批请求与回答
      questions.js         ask_user 问答
      files.js             上传/下载/工作区文件/交付物
      static.js            /m 静态资源
    mobile\                移动端 Web UI（由 /m/ 提供）
      index.html  app.js  app.css  vendor\（markdown-it/katex/highlight.js）
    locale\en.json  zh.json
    icon.svg
  tools\
    mock-gateway.mjs       协议 mock 服务（移动 UI / Android 早期开发用）
    protocol-fixtures.json 渲染模型样例
  Android\                 Android Studio 工程（模板已存在）
    app\src\main\java\com\myprogram\dsh_remote\...
  README.md                使用说明（安装/配对/更新/排障）
```

## 3. 组件职责

### 3.1 Host 插件（plugin/）
- 启动时（apply）：读配置 → 加载/生成令牌与设备表 → 起 HTTP 服务（0.0.0.0:port）→ 注册 DSH 内部监听（会话事件、审批、问答、投影变化）→ 注册桌面面板同源路由。
- 不注册任何面向模型的 Tool，不改系统提示，不影响会话内容；纯客户端/传输层。
- 对外 API 见 PROTOCOL.md；内部把 DSH 服务映射成稳定的渲染模型，**DSH 内部结构变化只影响 lib/，不改手机端**。
- 所有写操作（发消息、中断、审批、问答、改名、置顶、归档、新建、切模型）走 DSH 既有服务；不直接改会话日志。
- 安全：Bearer 令牌（256-bit）+ 只读/写全开；默认只对局域网开放；面板可一键重新生成令牌（踢掉所有手机）。
- 桌面面板同源路由（`ctx.webServer.register`，仅 127.0.0.1 可访问）给 client.js 提供配对二维码/设备列表/开关。

### 3.2 移动端 Web UI（plugin/mobile/）
- 单页应用：原生 JS（无构建步骤，便于插件热更新与排障），三类页面：
  1) 会话列表（按工作区分组，运行状态、最近消息摘要、未读点）；
  2) 对话页（极简文档流：无气泡，角色小标签 + 正文；Markdown/KaTeX/表格/代码高亮；图片缩略图点开大图；文件/交付物下载卡片；工具调用与思考默认折叠；审批/问答以底部卡片弹出）；
  3) 连接/配对页（扫码由 App 桥提供，Web 端也支持手动粘贴配对链接；显示连接状态、服务器信息）。
- 状态：内存 + IndexedDB 缓存最近会话/消息（断线可翻，重启快速首屏）。
- 连接：`EventSource` 到 `/api/v1/events`；断线指数退避重连，重连后 resync；顶部细条显示“连接中/离线”。
- 渲染：markdown-it（GFM 表格/任务列表/删除线）+ KaTeX（行内 `$...$`、块 `$$...$$`、`\(...\)`、`\[...\]`）+ highlight.js；代码块带语言标签与复制；流式期间纯文本增量渲染，完成后做 Markdown/公式渲染（防闪烁/防公式半截）。
- 交互口径：会话运行中发送 → 弹层选择「排队 / 打断」；工具卡与思考折叠；审批/问答卡片置底；不写 AI 味文案，按钮就是动作词（发送/停止/重试/下载）。

### 3.3 Android App（Android/）
- Kotlin + Compose 外壳（模板工程）：连接页（扫码/手动/最近服务器）、主界面（WebView 全屏 + 原生顶栏返回/刷新状态）。
- 原生能力：ZXing 扫码、系统文件选择器（SAF）、拍照（FileProvider + 相机权限）、WebView 下载监听 → MediaStore Downloads / 分享、照片上传到 `/api/v1/uploads`（Web 端 JS 直接用 fetch 上传，选择由原生桥返回 URI）。
- 前台服务：常驻 SSE（HttpURLConnection 流式解析）只收通知类事件（turn/approval/question）→ 本地通知；App 在前台时由 Web 内 SSE 负责，服务可降低频率但保持进程。
- 安全：`usesCleartextTraffic` 仅对局域网 IP 放行（network-security-config 允许明文）；Token 存 EncryptedSharedPreferences/DataStore。
- 打包：Gradle 构建 debug APK（本地 JDK 21 = `F:\Program Files\Android Studio\jbr`），adb 安装到真机验证。

### 3.4 桌面面板（plugin/client.js）
- DSH 设置页新增「手机访问」：开关、局域网地址、二维码（QR 由内置纯 JS 编码器生成）、已配对设备（名称/最近活跃/移除）、重新生成令牌、复制配对链接。
- 取数走同源 `GET /dsh-remote/panel.json`，操作 `POST /dsh-remote/panel.json`；只用 `--dsw-alias-*` 主题令牌，跟随深浅色，英文文案用 sentence case（DSH 规范）。

## 4. 里程碑与验收

| 里程碑 | 内容 | 验收 |
|---|---|---|
| M1 骨架 | bundle 可安装、网关起在 8765、手机浏览器能开 `/m/` 健康页 | DSH 重启后自动可用；install_bundle applied |
| M2 Host API | 会话列表/历史/发消息/中断/SSE 推送（真实 DSH 数据） | 用 curl/pwsh 脚本 + 浏览器验证 |
| M3 移动 UI | 列表/对话/渲染/上传下载/审批问答/缓存/重连 | 手机浏览器可用；桌面缩放模拟 |
| M4 Android | 扫码配对、WebView、原生文件/下载/通知、保活 | 真机 adb 安装，断网/锁屏/重启电脑恢复测试 |
| M5 面板与交付 | 桌面设置面板、README、验收记录 | 面板二维码被 App 扫到即连 |

## 5. 团队分工（写作用域，避免重叠）

| 角色 | 写作用域 | 依赖 |
|---|---|---|
| Lead | `docs/`、`plugin/package.json`、`plugin/cordis.patch.yml`、`tools/mock-gateway.mjs`、安装/构建/验收脚本、最终 diff 审查 | — |
| api-researcher | `docs/API_NOTES.md` | — |
| host-gateway | `plugin/index.js`、`plugin/lib/**` | API_NOTES、PROTOCOL |
| mobile-ui | `plugin/mobile/**` | PROTOCOL |
| android-shell | `Android/**` | PROTOCOL |
| desktop-panel | `plugin/client.js`（及面板所需资源） | PROTOCOL 的 pairing/面板约定、Slots 调研 |

规则：只有 Lead 执行 `plugin_manager` 安装/卸载与 profile 改动；Host 插件被改动后由 Lead 统一“重装/重启生效”；所有人改完自测并写清验证方式。

## 6. 风险与对策

0. **版本漂移（P0，已确认）**：profile 里的 `@deepseek-ai/*` 是 0.1.0-rc.6（npm 全局 junction），运行中的 DSH NEXT 2.0.22-next 实际加载 app.asar 内的 0.2.2-rc.1。所有 Host 代码/类型必须以 asar 为准（`tools/asar-extract.mjs` 可读）；API 契约笔记 `docs/API_NOTES.md` 已按运行版整理。插件启动时做能力探测，缺失能力只降级不崩溃。
1. **审批/问答的回答通路（P1，机制已确认）**：Host 侧是 waterfall（`approval/request`、`user-questions/request`），第三方插件可注册 answerer，但返回非 undefined 会短路桌面。策略：配置 `approvals: auto|always|never`，auto 先用 `typertGateway.hasLiveClient()` 判断桌面是否在线；运行时实测“幽灵卡”与 hasLiveClient 真实含义后再定默认。手机端按 `/server` 的 `features.approvals` / `approvalMode` 渲染可点或只读。
2. **转录折叠与流式（P1）**：原始会话事件带 `surfaceOp: replace` 折叠语义，且流式走 `assistant-stream` 帧（含重试回退，按 attemptId+revision 去重）。Host 网关在服务端归一化成 PROTOCOL §6 的稳定模型，手机端只消费归一化结果。
3. **文件边界（P1）**：`workspaceFiles.readBytes` 不做 workspace 包含性检查，附件 ref 可跨会话读。下载路由必须自建白名单（会话 cwd/交付物白名单、拒绝 `..`/UNC/设备路径/symlink 逃逸），上传限制大小与 MIME。
4. **Windows 防火墙**：本机 Private/Public 防火墙配置已关闭，入站不拦；README 仍写明若用户环境开启防火墙需放行 8765。
5. **局域网 IP 变化**：面板展示多网卡地址；App 保存多个候选地址并支持手动改；重连容忍 IP 变化。
6. **安全**：默认令牌 + 仅局域网 + 面板重新生成令牌；不开放任意文件读写；`/dsh-remote/*` 面板路由仅 loopback。
7. **Android 编译工具链**：本地 JDK 21 在 `F:\Program Files\Android Studio\jbr`，Gradle wrapper 9.4.1 已缓存；真机由用户 USB 连接后 adb 安装验证。
8. **列表实时性与子代理**：全局事件 `api-session/*` 也会推子代理，必须过滤（`origin==='subagent'` / `parentSessionId`），否则手机列表出现幽灵会话。

