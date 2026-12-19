# 验收清单（VERIFICATION）

> 逐项执行并记录「命令 / 预期 / 实际 / 证据」。测试机与桌面 IP 以当次为准。
> 环境基线见 `DEV-NOTES.md`。当前状态：进行中（M2 起）。

## 0. 环境

- [ ] DSH 正在运行，`http://127.0.0.1:8765/api/v1/health` 返回 `{"ok":true,...}`
- [ ] `plugin_manager` 列表中存在 `dsh-remote` bundle 且 plugin row 为 active
- [ ] 手机与电脑同一 Wi-Fi，手机能访问 `http://<PC-IP>:8765/api/v1/health`
- [ ] 旧「远程控制」(Agents Anywhere) 仍可正常使用（共存不冲突）

## 1. 插件与网关（M1/M2）

- [ ] DSH 启动后网关自动监听 8765（重启 DSH 一次后验证；**注意：本 agent 会话在 DSH 内，重启会中断，需用户在合适时机配合**）
- [ ] 无令牌访问 `/api/v1/server` 返回 401；错误令牌同样 401
- [ ] `/api/v1/server` 的 features/limits/defaults 与真实能力一致
- [ ] 会话列表：工作区分组、排序（置顶/更新时间）、归档过滤、子代理隐藏、running 状态正确
- [ ] 会话详情：标题/cwd/模型/queue/pending/deliverables 字段正确
- [ ] 历史消息分页：`limit`/`before` 正确、`hasMore`/`oldestSeq` 正确、渲染块含 text/reasoning/image/file/tool/notice
- [ ] SSE：连接收到 hello；打开会话后收到 session+transcript；桌面发消息后手机收到 item/turn 事件且顺序正确
- [ ] 流式：assistant 输出时 item 增量更新、结束后 status=complete 且内容一致（无重复/丢失）
- [ ] 发送：文本、图片、文件三种；`clientRequestId` 重发不重复；运行中 queue/interrupt 行为正确
- [ ] 中断：cancel 后会话回到 idle，桌面界面同步停止
- [ ] 会话操作：改名/置顶/归档（运行中归档按策略）、切模型、新建会话均生效且桌面侧同步
- [ ] 文件上传：图片返回尺寸、文件返回 name/size；超限 413
- [ ] 附件读取：`GET /attachments/:id` 返回字节且 MIME 正确
- [ ] 工作区文件下载：`files/resolve` + `files` 正常；越界路径（`..`、UNC、workspace 外绝对路径）被拒绝
- [ ] 交付物：会话 deliverables 与桌面 `present` 结果一致，下载成功
- [ ] 模型目录：providers/models 与桌面一致，切换后下一回合生效
- [ ] 审批：按 approvalMode 设置，手机收到请求并可回答；桌面不出现重复/幽灵卡；桌面回答时手机卡片消失
- [ ] ask_user：手机能收到并回答；超时后消失；桌面侧行为一致
- [ ] 能力降级：故意置 features.*=false 时手机端隐藏对应入口（可代码审查 + 手工构造响应）

## 2. 移动端 Web UI（M3）

- [ ] 手机浏览器打开 `http://<PC-IP>:8765/m/?token=<token>`：种 cookie 后跳转干净 URL，正常进入
- [ ] 首屏：缓存优先、列表渲染 <1s（局域网）
- [ ] 列表：分组、状态点、摘要、未读点、下拉刷新、搜索/归档入口
- [ ] 对话：Markdown 标题/列表/表格/引用/链接、行内与块公式、代码高亮与复制
- [ ] 图片：消息内缩略图、点开大图、保存
- [ ] 文件/交付物：下载卡片可点，浏览器与 App 均能保存
- [ ] 工具调用/思考默认折叠，展开可看输入输出摘要
- [ ] 发送：多行输入、发送成功、运行中弹「排队 / 打断」
- [ ] 审批卡/问答卡：按钮可用、提交后状态更新；只读降级文案正确
- [ ] 会话操作菜单：重命名/置顶/归档/切模型/新建会话
- [ ] 断线：关 Wi-Fi 显示离线；恢复后自动重连并 resync（消息不重复、不丢）
- [ ] 离线：断网时仍可翻看缓存
- [ ] 深浅色跟随系统；安全区/键盘遮挡正常；无横向滚动
- [ ] 文案无 AI 味、按钮为动作词

## 3. Android App（M4）

- [ ] `assembleDebug` 成功，APK 生成；`adb install -r` 安装成功
- [ ] 首启：连接页正常；扫码配对成功并进入主界面
- [ ] WebView：加载 `<base>/m/?token=` 一次，之后正常；返回键走历史；深色模式正常
- [ ] 相册多选照片上传成功并在会话中显示
- [ ] 拍照上传成功
- [ ] 任意文件（PDF/zip/apk）上传成功
- [ ] 下载：DSH 交付 APK/文档保存到系统下载目录，通知栏可点开
- [ ] 通知：App 退到后台，桌面发起回合 → 手机收到「回合完成」；审批/问答通知出现并可点击跳会话
- [ ] 通知权限拒绝时：App 内提示，不崩溃
- [ ] 断开 Wi-Fi/切换网络后自动重连；电脑重启 DSH 后 App 自动恢复（无需重扫）
- [ ] 令牌重新生成后：App 显示配对失效并可重新扫码
- [ ] 杀进程/重启手机后：保留配对并可连接
- [ ] 电量/流量：前台服务无异常耗电告警（观察 30 分钟）

## 4. 桌面面板（M5）

- [ ] DSH 设置中出现「手机访问」页；深浅色/主题令牌正确
- [ ] 显示局域网地址（多网卡）可复制、二维码可被手机扫描
- [ ] 已配对设备列表与移除生效
- [ ] 重新生成令牌：二次确认 → 旧手机失效、新二维码可用
- [ ] 开关：关闭后网关停止（面板显示未启动状态），再开启恢复
- [ ] 面板数据在 file:// 与 http:// origin 下都能取到（双路探测生效）

## 5. 安全与收尾

- [ ] 局域网其他设备无令牌访问被拒（可用手机开热点让另一台设备测试）
- [ ] 日志中不出现完整 token/密码（抽查 `desktop-next.log` 与手机日志）
- [ ] 旧插件仍可用，未破坏原「远程控制」
- [ ] README/README 中的命令与路径全部复核
- [ ] 卸载/回滚：禁用 `dsh-remote` bundle 后 DSH 正常、手机不再连接

## 记录

| 日期 | 项 | 结果 | 证据/备注 |
|---|---|---|---|
| | | | |

## 当前验证结果（自动 + 手动，持续更新）

| 日期 | 项 | 结果 | 证据 |
|---|---|---|---|
| 11-28 | 插件 bundle 安装/激活 | ✅ | plugin_manager install applied；health 即活 |
| 11-28 | 网关监听 0.0.0.0:8765 + 局域网 IP 可达 | ✅ | 127.0.0.1 与 192.168.0.133 均 200 |
| 11-28 | 令牌鉴权（无令牌 401 / 错令牌 401） | ✅ | selftest |
| 11-28 | 会话列表/分组/预览/blank/cwd | ✅ | 13 组、33 会话、预览纯文本；真实截图 docs/preview/real-list2.png |
| 11-28 | 转录渲染（含系统提示词过滤） | ✅ | 长会话首条 role=user；泄漏扫描 0；截图 real-chat2.png |
| 11-28 | 分页 / SSE hello+watch / 流式 item / turn | ✅ | selftest + e2e-probe（真实 prompt "OK" 全链路） |
| 11-28 | 发送 prompt（真实模型回合） | ✅ | e2e-probe 创建会话 → 回复 → 归档 |
| 11-28 | 上传/附件/图片+文件消息/history 回读 | ✅ | host-gateway 附件 E2E（130B PNG + 16B txt，字节一致） |
| 11-28 | 交付物 present + 下载 | ✅ | host-gateway E2E：detail deliverables → downloadUrl 200 |
| 11-28 | 坏图 400 拒绝 / 路径越界 404 | ✅ | selftest |
| 11-28 | rename/model 详情刷新 | ✅ | offline 17/17 authoritative 断言 |
| 11-28 | 移动端渲染（表格/公式/代码/工具卡/图片/吸底/加载更早） | ✅ | mock 截图 docs/preview/mock-render.png、mock2-chat.png |
| 11-28 | 桌面面板数据端点（GET/CORS/OPTIONS/守卫/revealToken/QR 解码） | ✅ | desktop-panel 实测 + 独立解码器 |
| 11-28 | 网关插件热重载（不重启 DSH） | ✅ | 多次 remove+install 验证 |
| 待 | 桌面面板页面肉眼验证（设置→手机访问） | ⏳ | 等用户刷新 GUI |
| 待 | Android 真机安装与 扫码/上传/下载/通知 | ⏳ | 等用户 USB 连接 |
| 待 | 审批/问答端到端（含 hasLiveClient/幽灵卡） | ⏳ | 需用户配合把某会话权限预设切成「询问」 |
| 待 | DSH 重启后网关自动恢复 | ⏳ | 需在用户方便时重启 DSH 验证 |
| 待 | 断网/换网/IP 变化恢复 | ⏳ | 真机+真实网关 |

## 模拟器验收结果（Android 13 / SDK33 x86_64，Android Studio emulator 无头运行）

> 目的：真机到位前尽量验证 App 运行时行为。网关通过 `adb reverse tcp:8765 tcp:8765` 映射到真实网关；mock 网关（8788）用于审批/问答/通知演示。
> 说明：无头模拟器 + WebView 的 GPU 合成导致 `adb screencap` / CDP 截图捕获不到 WebView 画面（原生页面/弹窗可截），因此视觉验收仍需真机；以下为功能/DOM/通知/文件级别的实测。

| 项 | 结果 | 证据 |
|---|---|---|
| APK 安装（终版 2EC7→8C0A 迭代） | ✅ | `adb install -r` Success |
| 配对页渲染/手动地址+令牌/最近电脑空态 | ✅ | 截图（原生 UI 可截） |
| 手动配对真实网关 → 进入 WebView | ✅ | logcat `startup paired=true`、page finish |
| WebView 加载真实 `/m/` 并渲染真实会话 | ✅ | CDP：DOM 有 29+ 会话、「已连接 · Lenovo」，无 JS 异常 |
| `window.DshRemote` 11 个方法 + getEnvironment/getPairing | ✅ | CDP 注入检查，deviceId/baseUrl/paired 正确 |
| 通知权限弹窗（Android 13）→ 授予 | ✅ | 原生弹窗截图 |
| 前台服务 + 常驻通知 + SSE 连接 | ✅ | `foreground started type=1`、`sse connected`、`watch N sessions` |
| 后台「回合完成」系统通知 | ✅ | 真实网关触发 turn → dumpsys 通知 `tag=session-...` |
| 「需要审批」「需要回答」系统通知 | ✅ | mock 演示：T+1.5s / T+12s 出现可点击通知，resolved 后自动消失 |
| 通知点击深链（热启动/冷启动） | ✅ | WebView 跳到 `#/session/<id>` 并渲染该会话 |
| 原生下载（附件→系统下载目录） | ✅ | 70B PNG → `/sdcard/Download/emu-download-test.png`，progress/done 回调、MediaStore uri |
| 原生上传（相册选图→网关） | ✅ | 120x80 PNG → attachment 对象（尺寸/大小正确），回调 picked→upload→done |
| Web UI 发消息 + 流式渲染 | ✅ | CDP 模拟输入点击发送 → 助手回复 MOBILE-OK 渲染、tokens 显示 |
| 断线提示 | ✅ | 断网后 Web UI 显示「实时连接断开·正在重连」+ 重连按钮 |
| 网关重启后自动恢复 | ✅ | 插件 remove+install（网关停/起）→ WebView 自动回到「已连接」、Android 前台服务 `sse connected` 自动重连成功 |
| 相机扫码页 / 拍照 / SAF 任意文件 / 锁屏通知 | ⏳ | 模拟器上未逐项走（相机/权限选择器需真机），真机验收 |
| WebView 画面视觉（深浅色/字体/图片） | ⏳ | 无头模拟器截图限制，真机验收 |

清理：测试会话已归档；上传的测试附件由网关 TTL 清理；模拟器登记的设备已从面板移除。

## 真机验收结果（Xiaomi 25060RK16C / Android 16 / WebView 155.0.8059.43，无线 adb）

> 无线调试：`adb connect 192.168.0.122:5555`（手机 IP 会随 2.4G/5G 切频段变化：.105 → .122；无线调试端口也会轮换，可用 `adb mdns services` 重新发现）。

| 项 | 结果 | 证据 |
|---|---|---|
| APK 安装（终版 EB43B6…，v1.1 连接优化版） | ✅ | 无线 adb `install -r` Success；logcat `startup paired=true base=http://192.168.0.133:8765` |
| 配对（手动/令牌持久化）→ 进入 WebView | ✅ | logcat `startup paired=true ... notifications=true` |
| **黑屏问题（真机独有）定位** | ✅ | 真机 WebView 中 `height:100%`、`100vh`、`100dvh` 全部解析为 `0px`（`innerHeight=759` 正确）→ html/body 0 高 + overflow hidden 把内容全部裁剪，只剩背景色，表现为黑屏/“卡死”；桌面 Chrome 不复现 |
| **黑屏修复** | ✅ | `mobile/index.html` head 内联脚本用 `visualViewport.height || innerHeight` 写 `--app-height` 并显式设置 html/body 内联 px 高度；`app.css` 改用 `height: var(--app-height)`、清除所有 vh/dvh 长度；`app.js` 首帧前应用 + resize/visualViewport 监听 |
| 修复后冷启动/列表/会话/输入法 | ✅ | 冷启动直接进列表；列表分组/状态/未读正常；会话页 28+ 条消息/工具卡/composer 正常；键盘弹出 composer 保持上方 |
| **滑动吸底修复（真机流式实测）** | ✅ | 长会话流式期间上滑：`scrollHeight` 9553→11948 增长，`scrollTop` 保持 7710.77 不跳底、`stickToBottom=false`、「回到底部」可见；点按钮回底并恢复吸底 |
| **同一轮工具调用聚合折叠（真机）** | ✅ | 真机会话 DOM 60 个 `.tool-run` 组，默认收起；标题如「执行了命令，共 1 个工具」「执行了命令、搜索了文件，共 30 个工具」；点开显示原工具卡（30 个 item）；流式期间标题实时更新 |
| 设备注册到面板 | ✅ | 面板 API devices≥1（Xiaomi 25060RK16C / android），activeConnections≥2 |
| 前台服务/通知/SSE | ✅ | FGS specialUse、渠道 connection/remote、`sse connected`、`watch N sessions` |
| **局域网多地址/UDP 发现/重试（客户端）** | ✅ | UDP 8766 真机广播 `targets=255.255.255.255,192.168.0.255` → 1.6s `found=1 Lenovo`；坏候选 2 次尝试后自动切好地址；网关 UDP 探测回复正常 |
| **对话内文件链接「点击跳回主界面」修复** | ✅ | 根因：markdown 链接带 `target=_blank`（WebView 多窗口未开时同 WebView 导航）+ 相对文件链接被渲染成同源 `/m/<path>`，点开触发整页导航 → 网关 SPA fallback → hash 丢失回列表。修复：web 侧锚点点击接管（同源/相对/盘符/file:// 路径 → `POST /api/v1/files/resolve` → `bridge.download`，失败中文 toast，不导航；外链交系统浏览器；去除 `target=_blank`；收紧 autolink）；Android 侧新增 `WebNavPolicy` 兜底（只放行 `/m`、`/m/`、`/m/index.html`；资源路径阻止导航并转原生下载；外链 ACTION_VIEW） |
| 真机点击文件链接验证 | ✅ | 手机注入真实相对链接点击：`defaultPrevented=true`、`location.hash` 不变（仍在会话页）、logcat `download start → download 200 total=14672 → download done uri=content://media/external/downloads/...`；测试下载文件已删除 |
| 桌面无头回归（`--anchor-test`） | ✅ | 无 `a[target=_blank]`；文件锚点点击后 href/hash/navigation 计数/路由不变且恰好 1 次下载；不存在文件弹中文 toast；外链 `window.open` 且本页不动 |
| **应用内文件预览（用户新需求）** | ✅ | 点文件链接/附件文件卡 → 全屏预览覆盖层（不自动下载、不动路由/滚动位置）；顶栏返回+文件名+右上角下载图标，只有点它才 `bridge.download`。类型：Markdown 渲染、文本/代码高亮（>512KB/>5000 行截断提示、>2MB 信息卡）、图片、PDF（原生 `renderPdf` 前 N 页，无桥降级信息卡）、Office/二进制信息卡 +「用其他应用打开」（`openFile`）+ 下载 |
| 预览回归（桌面无头，真实网关） | ✅ | `--anchor-test`：文件链接→`[data-preview]` 打开（markdown:1）、`downloads=0`、href/hash/navCount/route 不变；点下载图标→恰好 1 次下载；外链仍系统浏览器；返回后预览关闭、路由/滚动位置保留 |
| PDF/打开方式原生桥（真机） | ✅ | `renderPdf` 真机返回 dataURL（1600×2070，count=1，异常路径 invalid_request/render_failed）；`openFile` FileProvider chooser 正常、缓存清理正常（android-shell 验证） |
| 扫码配对 / 拍照上传 / 下载 / 锁屏通知 | ⏳ | 下一步真机逐项验证（App 已配对可用，可扫码重新配对） |

## 子代理会话展示（设计agent）

| 项 | 结果 | 证据 |
|---|---|---|
| 现象 | ✅ 已修 | 桌面侧边栏 Thomemoria 下可见「设计agent」，手机列表没有 |
| 根因 | ✅ | 磁盘 header 里 `session-c8b1e7b0…` **没有 `origin` 字段**（只有 `parentSession`），Host 语义上是**普通会话**（桌面平铺、可对话）；旧网关把「有 parentSession」误判为子代理，过滤/折叠成只读 |
| Host 修复（origin-only） | ✅ | 分类唯一依据 `origin==='subagent'`：真子代理 → 只读/折叠/subagent address；仅带 `parentSession` 的 seeded child → 普通会话（可写、普通 address、archived 用 Host 真值）；`parentSessionId` 保留为信息字段；写守卫同步 |
| 移动端修复 | ✅ | `isSubagentSession()` 只看 `subagent===true || origin==='subagent'`；只有 `parentSessionId` 的会话按普通会话平铺、可输入；真子代理仍折叠+只读 |
| 重启后线上验证（API） | ✅ | 网关新 startedAt；`设计agent`：`subagent=false/isSubagent=false/origin="session"/readOnly=false/archived=false`（title=设计agent）；详情 200、messages 200（4+ items）；默认列表 Thomemoria 恰好 **7** 条（与桌面侧边栏一致）；`提炼…(1)` 在 `archived=1` 中 `archived=true`、默认列表不含；真 subagent 计数 **276** |
| 重启后线上验证（移动 Web UI，桌面无头） | ✅ | Thomemoria 7 条全部平铺（`inSub=false`），「设计agent」在列；点击进入：路由 `#/session/session-c8b1e7b0…`、标题「设计agent」、副标题无「子代理」、**composer 存在**、无只读 footer、渲染 10 条历史；页面无 `details.sub-group`（真子代理均位于纯子代理 dir 组，默认隐藏） |
| APK | ✅ | 无改动/无需重装（host 插件 + mobile web 热更新；重启 DSH 后自动加载最新代码） |

> 注：本轮因 DSH 内部 HMR 事务卡死（`HMR transactions cannot be nested`，plugin_manager remove/install 被全局拒绝）需要用户完整重启 DSH 才能加载新 host 代码；重启后插件自动加载 `link:D:\Programs\dsh-remote\plugin` 最新代码，HMR 恢复正常。




清理：测试注入仅存在于 WebView 页面内存；滚动测试会话（scroll-e2e-test）已 cancel+归档；未修改用户会话数据。

## 网关最终自检数字（最新 build）

| 项 | 结果 |
|---|---|
| `node tools/host-selftest.mjs --offline` | **41/41** 全绿（0.2.5 build） |
| `node tools/host-selftest.mjs`（集成非写） | **34/34** 全绿（0.2.5 build，含 §2.9–2.11 三条新路由真实执行） |
| `node tools/host-selftest.mjs --write`（host-gateway 侧） | **40/40** 全绿（0.2.2 build；0.2.3 轮未跑写入路径） |
| SSE 顺序（`tools/sse-trace.mjs`） | `turn started → append:user(rev2) → append:assistant streaming(rev3) → update(rev4) → turn ended`，revision 单调 |
| 设备注册防污染 | 浏览器/无头预览不再登记；仅真机 deviceId 可入表；上限 20 / 30 天 TTL |
| 上传暂存老化 | 7 天 TTL + 上限 500，prune 同步删字节文件 |

## 模拟器/自动化测试方法（可复现）

- 模拟器：`emulator -avd dshremote -no-window -no-boot-anim -gpu host`（AVD 由 `cmdline-tools/legacy` 的 avdmanager 创建，Android 13 SDK33 x86_64）。
- 网关映射：`adb reverse tcp:8765 tcp:8765`（`10.0.2.2` 在该无头模拟器上不通，用 reverse）。
- WebView 调试：`adb forward tcp:9223 localabstract:webview_devtools_remote_<pid>`，配合 `tools/cdp-attach.mjs` 检查 DOM/执行 JS/截图。
- Web UI 页面验证：`tools/cdp-probe.mjs`（桌面 Chrome 390px 无头截图）。
- 顶部注意：无头模拟器对 WebView 截图是空白（GPU 合成限制），但 DOM/事件/通知/文件均可验证；视觉验收留给真机。

---

## 上下文用量 + 指令/技能选择器（0.2.0 / App 1.1，2026-12-03）

### Host 契约（PROTOCOL §2.9–2.11）
| 项 | 结果 | 证据 |
|---|---|---|
| `GET /api/v1/sessions/{id}/context` | ✅ | 真实网关返回 `{usedTokens:14999, pressureTokens:14965, projectedTokens:14999, contextWindow:1000000, percent:1, breakdown:{systemTokens:2103, toolsTokens:10117, messageTokens:2699}}`；未知会话 404 信封 |
| `GET /api/v1/sessions/{id}/composer` | ✅ | 冷会话可读（不唤醒 Agent）：`指令` compact(压缩上下文)/goal(目标)/plan(计划)/feedback(反馈) + `插件` FastFollow·电脑操作(/computer-use) + 12 个技能；顺序与桌面一致 |
| `POST /api/v1/sessions/{id}/commands` | ✅ | `/compact` → 202 `{ok:true,accepted:true}`；转录出现 `cmd_*` 折叠 notice「/compact 已完成：Compacted 19 history items (~2665 tokens).」+「上下文已压缩：…」；context 14999→13274（messageTokens 2699→974），会话回 idle；`/nope`、无斜杠 → 200 `{ok:false,code:"unknown_command"}` |
| `context` 内嵌详情 / SSE `session` 帧 | ✅ | 集成自检实际 watch 到 `session.context` 为 object；投影变化（contextPressure/contextBreakdown/tokenUsage）触发节流 `session` 帧 |
| 隐藏命令过滤 / 只读子代理 | ✅ | permission/export/model 不在目录；`POST /commands` 对 `origin:'subagent'` 返回 409 `subagent_read_only`（离线断言） |
| Host 自检 | ✅ | 离线 35/35、集成 34/34（3 条新路由真实执行）、`--write` 40/40 |

### 手机 Web UI（真实网关，桌面无头 Chrome 390px）
| 项 | 结果 | 证据 |
|---|---|---|
| 顶部上下文圆环 | ✅ | `session-8249f90e…` 顶栏 `1%`；无头截图 `docs/preview/real-context-sheet.png` |
| 上下文面板 | ✅ | 「上下文用量 / 上下文已用 1% / ~13.3k / 1M」+ 三段条 + 系统提示词 ~2.1k / 工具 ~10.1k / 对话 ~974 + 「估算值」 |
| 指令与技能入口 | ✅ | 2×2 网格图标叠在 ＋ 上方；点开 `指令`（压缩上下文 ▶ / 目标 ＋ / 计划 ＋ / 反馈 ＋）→ `插件`（FastFollow · 电脑操作 ＋）→ `技能`（12 项，可滚动）；截图 `docs/preview/real-composer-picker.png` |
| 指令结果展示 | ✅ | 真实 `/compact` 产生的 system notice（`系统 /compact 已完成…`）与「上下文已压缩…」正常渲染于对话流 |
| mock 全流程（执行/实时/降级） | ✅ | `--context-test`（12%→5% 实时刷新）、`--composer-test`（▶/＋ 语义、草稿保留、技能插入 `/office-xlsx `、执行 compact 的 toast+notice+context 更新、console 0 error）、`--composer-degrade-test`（feature off / fetch 500 时入口静默隐藏） |
| 旧功能回归 | ✅ | `--subagent-test`（只读页无圆环/入口）、`--preview-test`、`--anchor-test`、`--touch-scroll` 全过；真实普通会话 LAYOUT/touch/composer 正常 |

### APK
| 项 | 结果 |
|---|---|
| 版本 | `versionCode 2 / versionName 1.1`（applicationId、minSdk 26、targetSdk 36 未变） |
| 构建 | `gradlew assembleDebug` BUILD SUCCESSFUL；`dist/dsh-remote-1.1.0-debug.apk` 13,388,489 B，SHA256 `52D53D4E25E46097FA709915D79C5830252E4BBA73A2031DDDCB864DE36B0C60` |
| 单测 | `gradlew testDebugUnitTest` 35/35 通过 |
| 说明 | 手机 UI 运行时由网关 `/m/` 提供，本次无原生功能改动；旧包 `dist/dsh-remote-1.0.0-debug.apk` 保留回滚 |

### 未验证 / 已知
- 本轮 `adb devices` 为空（手机未连接），未做真机安装与真机视觉验收；真实设备上的 WebView 圆环/弹层建议装机后扫一眼。
- 真实会话的 `POST /commands` 只在 scratch 测试会话（`session-8249f90e…`，dsh-session-messenger E2E peer）上执行过 `/compact`，未触碰用户会话。
- 插件分组当前只有 `computer-use`（FastFollow，无 `definitionId`，运行时注册）；将来其它插件注册命令会自动进入「插件」分组。

---

## 真机反馈修复轮（0.2.1 / App 1.2，2026-12-03 夜间，Xiaomi 25060RK16C / Android 16 / WebView 155）

本轮用户从真机反馈：指令与技能弹层空白、上下文长条应表示总容量、下载无开始/完成提示、每轮回复完成要有声音+震动通知、运行中要有旋转图标、思考默认收起。手机通过无线 adb（192.168.2.17:5555）连接后完成真机验证。

### 1. 「指令与技能」弹层空白（P0）
| 项 | 结果 | 证据 |
|---|---|---|
| 根因 | ✅ | `.tools-sheet-panel .sheet-body { max-height: min(56vh, 480px) }`；真机 WebView 把 `vh` 解析为 0，弹层 body 高度被裁成 0（桌面 Chrome 正常，故无头测试漏掉） |
| 修复 | ✅ | 改用 `min(calc(var(--app-height, 100dvh) * 0.56), 480px)`；app.css 全文裸 `vh/dvh/svh/lvh` = 0（cdp-probe 常驻静态断言 + `--app-height:600px` 下 body 高 336px 断言） |
| 真机验证 | ✅ | 重载后 CDP 实测 `#composer-sheet-body` 高度 **425px**、scrollHeight 1770，含 指令（压缩上下文/目标/计划/反馈）、插件（FastFollow·电脑操作）、技能；截图 `docs/preview/real-phone-composer-sheet.png` |

### 2. 上下文长条改为「总容量」语义
| 项 | 结果 | 证据 |
|---|---|---|
| 语义 | ✅ | 轨道 = `contextWindow`；彩色总宽 = `percent`（`width_i = percent * breakdown_i / breakdownTotal`）；无 breakdown 时单段 = percent；保留 `上限 1M`、三段 legend、估算值 |
| 真机验证 | ✅ | `重构dsh手机远程控制` headline 48%，track 362px，彩色段合计 174px = 48.0%（三段 0.26%/1.25%/46.49%，误差 <0.1px） |
| mock 断言 | ✅ | 故意令 breakdown 总和(20k) ≠ usedTokens(24k) 暴露旧公式回归；段宽和 ≈ trackWidth*percent/100，误差 ≤1.5px（实际 0.018px） |

### 3. 运行中旋转图标 + 思考默认收起
| 项 | 结果 | 证据 |
|---|---|---|
| 运行指示 | ✅ | 消息流末尾 `#running-indicator`：spinner + 「正在处理…」（turn started 立即出现、ended 消失；等待审批/回答显示对应文案）；旧 per-item「生成中」小字已移除 |
| 思考折叠 | ✅ | reasoning 永不自动展开；真机实测 24 个 `details.reasoning`，`open` 数 = 0 |
| 真机验证 | ✅ | CDP: `.running-indicator` text=正在处理…；`.msg-meta.is-streaming`=0；截图 `docs/preview/running-spinner.png`、`reasoning-collapsed.png` |

### 4. 下载提示浮标
| 项 | 结果 | 证据 |
|---|---|---|
| 浮标 | ✅ | z-index 200（高于预览/弹层）：开始下载：name（spinner）→ 下载中：name 45%（进度条）→ 已下载：name（保存到「下载」目录，5s）→ 失败；浏览器降级提示；并发显示「N 个下载」；接入普通下载/预览下载/大图保存 |
| 自动化 | ✅ | cdp-probe `--download-pill-test` 注入 fake native bridge 全状态断言通过；截图 `docs/preview/download-pill-*.png` |
| 未验证 | ⏳ | 真机原生下载事件下的浮标外观（需点一个附件实际下载；cord 逻辑与原生事件此前已验证） |

### 5. 回复完成通知（声音 + 震动）
| 项 | 结果 | 证据 |
|---|---|---|
| 行为 | ✅ | 移除「仅后台通知」门控：每次 turn 结束（含 App 在前台）推送；标题=会话名，正文=lastPreview，BigTextStyle 展开完整摘要；complete/error/cancelled 分别文案；点击打开对应会话 |
| 渠道 | ✅ | 新渠道 `remote_reply`：IMPORTANCE_HIGH、默认通知音、震动 `[0,150,80,150]`、呼吸灯；manifest 增加 `VIBRATE`；连接通知仍静默 |
| 真机验证 | ✅ | `dumpsys notification --noredact` 实测 `remote_reply` importance=4、mSound=system notification_sound、mVibrationEnabled=true、pattern=[0,150,80,150]；实际收到 posted 通知（title=会话名、text=预览、bigText=回复已完成、category=msg、AUTO_CANCEL） |
| 下载完成通知 | ✅ | `downloadDone` 标题「已下载：<name>」+「点击打开文件」；ACTION_VIEW + MIME + URI 读权限 |

### 6. APK 1.2
| 项 | 结果 |
|---|---|
| 版本 | `versionCode 3 / versionName 1.2`（applicationId/minSdk 26/targetSdk 36 不变） |
| 构建/测试 | `gradlew assembleDebug testDebugUnitTest` BUILD SUCCESSFUL；单测 35/35 |
| 产物 | `dist/dsh-remote-1.2.0-debug.apk` 13,391,041 B，SHA256 `5F93D0D4D70BD21BFFA20FB32EFF3441A4D1BC2A51821D66A0E852B696E37206`（1.0/1.1 保留回滚） |
| 真机安装 | ✅ `adb -s 192.168.2.17:5555 install -r` Success；启动无崩溃（paired=true、SSE connected、WebView 正常、watch 3 sessions）；VIBRATE/POST_NOTIFICATIONS 均 granted |

### 7. 本轮未验证 / 已知
- 真机原生下载事件下的下载浮标外观（自动化用 fake bridge 覆盖；真实下载链路此前已验证保存到「下载」目录 + 通知）。
- 等待审批/等待回答时的新提示行、`prefers-reduced-motion` 停动画仅 mock/CSS 验证。
- 真实 Host `GET /composer` 失败降级仍为 mock 500 模拟。
- 验证期间对手机 App 执行过 force-stop/重新启动与 APK 覆盖安装；配对信息与登录状态保留。

## 真机黑屏修复轮（0.2.2 / App 1.3，2026-12-06，Xiaomi 25060RK16C / Android 16 / WebView Chrome 158）

用户再次反馈「手机 App 里什么也没有、刷不出来」，并要求根治（此前多次出现）。本轮定位为**保存的电脑地址过期 + 连不上时没有任何兜底 UI**，修复放在 Android 原生外壳（连接门 + 自动重新发现 + 黑屏看门狗）。

### 1. 根因

| 项 | 结论 | 证据 |
|---|---|---|
| 现象 | 打开 App 后状态栏以下整片黑，无内容、无提示 | 用户截图；本轮在真机复现 |
| 直接原因 | 配对时保存的是旧地址 `http://192.168.2.20:8765`（当时电脑在 192.168.2.x 网段）；现在电脑 WLAN 已变为 `192.168.0.133`、手机 `192.168.0.122`（192.168.0.x） | `adb logcat`：`DshRemote: startup paired=true base=http://192.168.2.20:8765` → `DshRemoteWeb: load http://192.168.2.20:8765/m/` → 62ms 后 `page finish`，**没有 page error 回调** |
| WebView 状态 | WebView 停在错误页（标题「网页无法打开」，URL 仍是旧地址），Compose 外壳没有覆盖层，所以看上去是一整块黑 | `adb forward tcp:9333 localabstract:webview_devtools_remote_<pid>` + `GET /json/list`：title=网页无法打开，url=http://192.168.2.20:8765/m/ |
| 为什么发现不了 | 旧版只在配对页「搜索局域网」里用 UDP 发现；主界面直接拿保存地址加载 WebView，地址失效后不会重新发现 | 旧版 `WebScreen.kt`：`LaunchedEffect(config.baseUrl)` 直接 `loadUrl(buildLoadUrl(config))` |
| 网络本身正常 | 电脑本机 `GET /api/v1/health` 200；向 `255.255.255.255:8766` 发 `DSH-REMOTE-DISCOVER/1` 收到 `{"urls":["http://192.168.0.133:8765"],"version":"0.2.2"}` | 本轮命令记录 |

### 2. 修复内容

| 层 | 改动 | 文件 |
|---|---|---|
| 地址解析 | 新增 `GatewayResolver`：先按 `baseUrl + candidateUrls` 逐个探测（`/api/v1/health` 可达 + `/api/v1/server` 校验令牌），全部失败后走 `LanDiscovery` UDP 发现，再校验令牌；成功后返回修正后的 `PairingConfig` | `Android/.../data/GatewayResolver.kt` |
| 连接门 | WebView **只在网关确认可达后才创建**。检查中整页显示「正在连接电脑… / 正在查找电脑… / 正在连接 <地址>…」；失败显示「连不上电脑」+ 原因 + 每 4 秒自动重试 + 手动重试 / 重新配对 | `Android/.../ui/web/WebScreen.kt`、`ui/web/GateScreen.kt` |
| 地址写回 | 自动发现到新地址后写回 DataStore、更新 `MainActivity.config`、重启后台通知监听，并 toast「已自动连接到 192.168.0.133:8765」 | `MainActivity.kt`（`resolveGateway` / `adoptGateway`） |
| 在线健康检查 | 已连上后每 20 秒 `GET /api/v1/health`；断线（电脑换地址 / DSH 重启）自动重新解析，换了地址就用新地址重载页面；期间页面顶部显示「网络已断开，正在重新连接…」条，不打断输入 | `WebScreen.kt` |
| 黑屏看门狗 | `onPageFinished` 后轮询页面是否真的渲染出内容（`__dshRemoteReady` 或 `#app` 已有子节点且无启动占位），15 秒未渲染 → 整页提示 + 重试；`onRenderProcessGone` 返回 true 并恢复 WebView | `WebScreen.kt` |
| 启动诊断 | boot 结束置 `window.__dshRemoteReady=true`、`window.__dshRemoteBoot={startedAt,phase}`；启动失败时置 `phase=failed` 并显示可重试错误页 | `plugin/mobile/app.js` |

### 3. 自动化验证

| 项 | 结果 | 证据 |
|---|---|---|
| Android 单测 | ✅ 43/43（新增 `GatewayResolverTest` 8 个场景：保存地址可用不广播、旧地址失效自动发现、找不到电脑、令牌失效、协议不兼容、候选去重、阶段顺序、地址展示） | `gradlew testDebugUnitTest` BUILD SUCCESSFUL |
| 页面启动断言 | ✅ | `cdp-probe` 新增常驻断言：`BOOT: {"ready":true,"phase":"ready","bootEl":false}` |
| 移动端回归 | ✅ | mock 网关：默认布局（html/body/#app 高度非 0、无横向滚动）、`--context-test`、`--composer-test`、`--spinner-test`、`--download-pill-test`、`--composer-degrade-test` 全部通过，console error 0 |
| 网关自检 | ⚠️ 33/34（集成非写） | 失败项 `sessions list preview is plain text`：当前 DSH 实时会话的 `lastPreview` 已含 Markdown（`##`、表格行、`**`），与本轮改动无关（见「已知」） |
| 真机 UDP 发现（设备端 instrumented test） | ✅ | 新增 `discoversGatewayOnCurrentLan`，在手机 App 进程内跑 `LanDiscovery.discover`：`am instrument` → `OK (5 tests)`；发现 `http://192.168.0.133:8765`（3s 内） |
| 真机网络连通性 | ✅ | `adb shell` 里执行 `printf DSH-REMOTE-DISCOVER/1 \| nc -u 192.168.0.133 8766`（手机侧）收到 `{"version":"0.2.2","urls":["http://192.168.0.133:8765"]}` |
| 插件重载 | ✅ | 版本 0.2.1 → **0.2.2** 重载成功；`/api/v1/health` version=0.2.2，UDP 发现回复 version=0.2.2 |

### 4. APK 1.3

| 项 | 结果 |
|---|---|
| 版本 | `versionCode 4 / versionName 1.3`（applicationId / minSdk 26 / targetSdk 36 不变） |
| 构建 | `gradlew assembleDebug testDebugUnitTest` BUILD SUCCESSFUL |
| 产物 | `dist/dsh-remote-1.3.0-debug.apk` 13,574,241 B，SHA256 `3060425DA9D196D0EF75D154D2E14A0B8383B189075566A05C2986F389A4DFE2`（1.0/1.1/1.2 保留回滚） |
| 真机安装 | ✅ `adb -s 192.168.0.122:5555 install -r` Success；versionCode 4 / 1.3 已确认 |

### 5. 真机启动验证（待用户自测）

- 安装后用户正在手机上游戏，选择「玩完再测」，因此本轮**没有把 App 切到前台**，避免打断。
- 真机已先行验证了最关键的一环：`am instrument` 在 App 进程内做 UDP 发现成功（5/5），并且设备没有切出游戏。
- 预期（打开 App 时）：
  1. 先显示「DSH 远程 / 正在连接电脑…」，随后「正在查找电脑…」（保存地址 192.168.2.20 连不上，自动 UDP 发现）；
  2. 找到 `http://192.168.0.133:8765` 并校验令牌；
  3. 自动进入会话列表，底部 toast「已自动连接到 192.168.0.133:8765」；
  4. 若电脑/网关确实不可达，则显示「连不上电脑」+ 每 4 秒自动重试，不再黑屏。
- 待确认项：以上 1–4 的真机表现；相同逻辑已由桌面无头 Chrome 与单元测试覆盖。

### 6. 已知 / 未验证

- `host-selftest` 集成非写 33/34：`sessions list` 的 preview 断言被实时 DSH 会话的 Markdown 预览触发（`##` / 表格 / `**` 已出现在 `lastPreview`），不是本轮代码回归；下一轮可在 host 侧把 preview 纯文本化。
- 真实手机上的连接页 / 重连条外观仅由 Compose 代码与自动化逻辑测试保障，待用户下次打开 App 时目视确认。
- 排障时对真机安装过调试版；解析地址用的 UDP 广播与 HTTP 探测和配对页使用同一套网络权限。

## 地址无关连接：局域网直接搜索配对过的电脑（App 1.4，2026-12-06）

上一轮已经做到「保存地址连不上时 UDP 重新发现」；本轮把「配对过的电脑」当作身份，不再依赖保存的 IP：

| 改动 | 说明 | 文件 |
|---|---|---|
| 多配对身份核对 | 发现的网关逐个用配对令牌校验：先试**当前配对**，不匹配再试**最近配对过的其它电脑**的令牌；命中即连上（多台电脑场景不会再卡在旧 PC 上） | `GatewayResolver.kt`（`knownPairings` / `tokenPairings`） |
| 快速发现 | `LanDiscovery.discover` 增加 `graceAfterFirstReplyMs`：收到第一台电脑回复后再给 600ms 宽限就返回，电脑换 IP 后不用干等满 1.6–2.2s | `LanDiscovery.kt` |
| 网络切换即重连 | 注册 `ConnectivityManager` 默认网络回调（3s 去抖），Wi-Fi 切换/重连后 Web 页立即重新确认地址，不等 20s 健康检查 | `MainActivity.kt`、`WebScreen.kt` |
| 连接提示 | 自动连到另一台配对过的电脑时提示「已连接到 <电脑名>（<地址>）」，同机换地址仍是「已自动连接到 <地址>」 | `MainActivity.kt`、`strings.xml` |

### 真机验证（Xiaomi 25060RK16C，无线 adb 192.168.0.122:5555）

设备上 App 的保存地址仍是旧网段 `http://192.168.2.20:8765`（电脑实际 `192.168.0.133`），用设备端 instrumented test 跑真实解析（不需要把 App 切到前台）：

```text
I System.out: resolve saved=http://192.168.2.20:8765
  result=Ready(config=PairingConfig(baseUrl=http://192.168.0.133:8765, token=5d4b…
  hostName=Lenovo, candidateUrls=[http://192.168.2.20:8765]), changed=true,
  discoveryUsed=true) elapsed=2259ms
OK (1 test)
```

- 旧地址探测失败后自动 UDP 发现新地址，令牌核对通过，`changed=true`（地址已更新），2.26s 完成。
- `LanDiscoveryInstrumentedTest`：`OK (5 tests)`（同网段发现网关）。
- 单元测试：新增 3 个多配对场景（最近配对过的电脑换 IP / 优先当前配对 / 都没有配对记录时报令牌失效），全量 **46/46** 通过。
- 本轮未把 App 切到前台（用户正在手机游戏），UI 表现待下次打开确认；核心地址解析链路已在真机进程内验证。

### APK 1.4

| 项 | 结果 |
|---|---|
| 版本 | `versionCode 5 / versionName 1.4` |
| 产物 | `dist/dsh-remote-1.4.0-debug.apk` 13,577,147 B，SHA256 `8FCB8DD7248233EF3B8F78A126782DD9FC3D6549589EC37A097375ED9B877935`（1.0–1.3 保留回滚） |
| 真机安装 | ✅ 无线 adb `install -r` Success，versionCode 5 / 1.4 已确认 |

### 说明

- 电脑 IP 只是「加速缓存」：能连就直连，连不上就按配对身份在局域网里找，因此 DHCP 换网段、路由器重启、Wi-Fi 换频段都不再需要重新配对。
- 若局域网里有从未配对过的 DSH 电脑，会显示「找到了电脑，但配对已失效」并提示重新扫码，不会误连到别的电脑上。

## 空会话判定修复：agent 新开的会话被手机隐藏（0.2.3，2026-12-12）

用户反馈：新开的「代码审查 agent」在电脑侧边栏可见，手机会话列表却读不出来（ThomeMoria 组显示 7 个，桌面是 8 个）。

### 根因

| 项 | 结论 |
|---|---|
| 直接原因 | 该会话的 Host 列表元数据 `blank:true`（DSH 定义：折叠前缀里没有 turn），而手机默认隐藏空白会话 → 整行不渲染 |
| 为什么 agent 会话是 blank | agent 创建/接管的会话没有人类 prompt（只有 agent 之间的消息），或 Host 的 `sessionListMetadata.blank` 尚未随活动更新；DSH 桌面客户端会在活动/运行时把 blank 位清掉，网关只透传持久化值，没有做同样的对账 |
| 另一个问题 | Host 的 `lastPreview` 会带 Markdown（`**`、表格、`##`），与协议「纯文本摘要」不符，手机列表会显示原始标记（host-selftest 的 preview 断言也因此长期 33/34） |

### 修复

| 层 | 改动 | 文件 |
|---|---|---|
| blank 对账 | `store.setActivity`（updatedAt 前进）、`setRunning(true)`、`turn/start`、`setPreview`（有内容）都会清掉 blank；新增 `markEngaged` | `plugin/lib/store.js`、`plugin/lib/live.js` |
| 列表/详情兜底 | `blank = Host blank && 无预览内容`：即使历史行没等到活动事件，只要有 `lastPreview` 就按「非空白」返回，手机立即显示 | `plugin/lib/sessions.js` |
| 预览纯文本化 | 实时 `user/message`、`assistant/message` 的预览走 `stripMarkdown`（折叠路径原本已是纯文本） | `plugin/lib/live.js` |

### 验证

| 项 | 结果 |
|---|---|
| 线上 API | `代码审查 agent` → `blank:false`，预览无 Markdown；全量 311 会话中 Markdown 预览 **0** 条；真正空白的「新会话」仍有 2 个 `blank:true`（继续隐藏） |
| 真实网关页面（同源无头 Chrome，与手机同一套 Web 资源） | `LIVE-PAGE: {ready:true, rows:33, hasTargetRow:true, thomeGroup:"8"}` → 「代码审查 agent」已渲染，ThomeMoria 组计数 8 |
| host-selftest | 离线 **35/35**（新增 2 条 blank 对账用例）；集成非写 **34/34 全绿**（预览纯文本断言恢复通过；写路径本轮未跑） |
| 手机端 | 页面每 15s 拉一次列表、SSE 也会推 `sessions`，重新打开 App 或等一次刷新即会显示；本轮无线 adb 端口变化未能现场截屏复核 |
| 稳定性 | host-selftest 原先把 ThomeMoria 会话数写死为 7，改为 `>= 7` + 组内 id 都存在，避免真实数据增长导致的假失败 |

### 版本

- 插件 **0.2.3**（已热重载，`/api/v1/health` version=0.2.3）；**App 无需重装**（界面/列表由网关实时提供，APK 仍是 1.4）。

## 模型显示修复：所有会话都变成 GLM（0.2.4，2026-12-13）

用户反馈：手机聊天页/模型选择器里所有会话都显示 GLM-5.3，但桌面各会话模型不同（例如「主agent」是 DeepSeek V4.1 Flash）。

### 根因

| 项 | 结论 |
|---|---|
| 现象 | 网关列表里 306/311 个会话的 `model` 都是 `opencode-go/glm-5.3`（部署默认模型），只有少数被实时监听过的会话是正确的 |
| 直接原因 | DSH 的 `modelSelection` 投影 **wire 形状是 `{lastUsed, next}`**（见 `@deepseek-ai/dsh-agent` 的 `modelSelectionProjectionDefinition`：`next = pending ?? lastUsed`），而网关的 `projectionModel()` 只认扁平的 `{provider, model}` → 永远解析失败 → `modelOf()` 回退 `bridge.defaultModel()`，于是全部显示 GLM |
| 证据（真实会话日志） | 「主agent」最后 `model/selection` 与 `request/context` 都是 `opencode-go/deepseek-v4.1-flash`；「代码审查 agent」是 `opencode-go/glm-5.3`。网关对两者都返回 GLM |

### 修复

| 层 | 改动 | 文件 |
|---|---|---|
| 投影解析 | `projectionModel()` 支持两种形状：扁平 `{provider, model}` 与 `{lastUsed, next}`（取 `next ?? lastUsed`），并导出给实时层复用 | `plugin/lib/sessions.js` |
| 模型解析顺序 | `modelOf`：实时 `model/selection` 缓存 → 精确投影值（context/detail 读取缓存）→ 列表行投影 → 部署默认 | `plugin/lib/sessions.js` |
| 详情兜底 | `buildDetail` 若仍无模型，从 transcript 里最后一条 `request/context`（或 `model/selection`）取实际使用的模型 | `plugin/lib/sessions.js` |
| 实时事件 | `model/selection` 事件与 `modelSelection` 投影变更统一走 `projectionModel()` | `plugin/lib/live.js` |

### 验证

| 项 | 结果 |
|---|---|
| 单元测试 | offline host-selftest **36/36**（新增 per-session model 检查：next 优先、lastUsed 兜底、扁平事件、精确/缓存投影、实时切换优先级） |
| 真实会话日志 | 解压 3 个真实会话日志并 fold：主agent=deepseek-v4.1-flash、设计agent=deepseek-v4.1-flash、代码审查=glm-5.3 —— 与桌面一致 |
| 线上生效 | ⏳ **插件热重载被 DSH 的 HMR bug 卡住**：日志 `session-controller: model selection changed for the Session but the default was not saved: Error: HMR transactions cannot be nested`（用户切换模型时触发），随后 `remove_bundle` 持续报 `HMR transactions cannot be nested`。需要重启 DSH 后 0.2.4 才会加载（profile 已指向 0.2.4，重启即生效）；本轮无法在不重启的情况下验证线上 detail model |
| 手机端 | App 无需更新；DSH 重启后重新打开会话，聊天页模型标签与模型选择器的「当前」标记应显示各会话自己的模型 |

### 备注

- 列表接口的 `model` 对冷会话仍可能回退默认值（列表不展示模型，只作为详情加载前的占位）；详情/SSE session 帧会给出正确模型。
- HMR 卡住与本轮修复无关（DSH 自身在模型选择保存路径上的嵌套事务 bug），同一台机器上之前也偶发；重启后恢复正常。

## DSH 0.3 升级兼容与全量审计（插件 0.2.5 / App 1.5，2026-12-19）

DSH 在 12-17 升级并改名 **DeepSeek Harness 0.3.0-rc.4**（旧 DSH NEXT 0.2.2-rc.1 已被替换；新安装目录 `C:\Users\Jerry\AppData\Local\Programs\DeepSeek Harness\resources\app.asar`，host 包在 `dsh/node_modules/@deepseek-ai/…`，client bundle 为 UTF-16LE）。12-19 13:48 旧 Host 退出（`0x40010004`），14:48 新应用启动；插件 0.2.4 自动随新宿主加载。用户随后反馈「又出现会断联的问题」以及手机列表里「两个新建文件夹」。本轮对 Host 网关、移动端 Web UI、Android 壳、桌面面板做了一轮全量审计并修复。

### 1. 确认并修复的问题

| # | 问题 | 根因 | 修复 | 验证 |
|---|---|---|---|---|
| 1 | 手机列表出现两个同名「新建文件夹」（同现 dsh-remote、study、Thomemoria 等 7 组重复） | DSH 0.3 的 `workspace.sessionIds` 只含 accounted 会话（当时 43/337），其余 294 条被旧 cwd 兜底逻辑分进 `dir:<cwd>` 虚拟组，与注册工作区同名同路径；桌面 0.3 `groupByWorkspace` 是「注册工作区 + 一个未分组」 | Host：有注册工作区时不再生成 dir 组，未被计入的可见会话全部进唯一 `{id:null,title:'未分组'}`；registry 为空时才保留 cwd 兜底；`origin:'side'` 按桌面隐藏。Web：新增 `views.sessionGroups()` 统一列表/子代理展开，合并重名同路径组/重复 null 组/未列出的 null 会话，会话去重，子代理展开复用同一分组 | API：337 会话、**15 组=14 注册+1 未分组(294)**，0 dir、0 重名、0 重复 id；真实无头页：无重复组、console error 0；`--workspace-groups-test`（mock 7 组/展开 22=覆盖 22/纯函数边界）通过；手机上只读核对：新建文件夹唯一、未分组展开 293 行=293 unique |
| 2 | 模型选择器打不开/报错（`GET /models` 500 `controller.modelCatalog is not a function`） | DSH 0.3 把模型目录迁到 `models` Remote namespace：新的 `modelController.catalog()`（dsh-api-settings-controller 的 ModelController 暴露），`sessionController.modelCatalog` 被删除 | `bridge.modelCatalog()` 依次尝试 `modelController.catalog()` → `settingsController.catalog()` → 旧 `sessionController.modelCatalog()`（兼容 0.2.x）→ 503 明确错误；`sessions.models()` 兼容 0.3 groups 字段（reasoning.efforts/defaultEffort 等）；手机 UI 的 `normalizedModelProviders()` 同时兼容 `providers` 与 `groups` 形状 | 真实 `/models` → **200，5 providers / 10 models**（deepseek-official、deepseek-account、opencode-go、opencode、musegpt），default `musegpt/gpt-6-luna/xhigh`；真实网关模型选择器：10 个模型、5 个 provider 名、当前标记恰 1 个；`--model-test`（groups-only + 切换后 header/模型/effort）通过 |
| 3 | 频繁断联（App 断线、需要手动重开/等很久） | 多因叠加：① 旧 Host 13:48 退出、14:48 新应用启动，以及网络变化（手机曾 192.168.2.36 → 192.168.0.105，电脑 192.168.0.133）；② Host 旧 `server.setTimeout(60_000)` + timeout→destroy 会作用到 SSE：事件循环卡顿 >60s 后补发 timeout 会杀掉健康 SSE，空闲 keep-alive 也刷 `client timeout type=socket-timeout` 日志；③ Android 只有 45s socket 读超时、无「无数据」看门狗/网络回调，正常断开也会重置退避（1s 级重连循环），后台不重新发现新 IP；④ Web 端看门狗在 connecting 状态不生效、onopen 重置退避、可见时不检查 stale | Host：删除 socket 超时+timeout→destroy；改为 `requestTimeout=30min / headersTimeout=60s / keepAliveTimeout=65s / socket timeout=0`，SSE attach 再 `socket.setTimeout(0)+setNoDelay+setKeepAlive`，15s 心跳保持。Web：45s 无事件（含 ping）看门狗、connecting 也自愈、退避 500ms→8s 仅 hello 重置、旧 EventSource 事件隔离、online/visible/offline 处理、401 不再自动撞墙。Android 1.5：SSE 40s 空闲看门狗（45s 读超时兜底）、1→2→4→8s 退避+0–250ms 抖动、连接稳定 ≥10s 才清零、网络回调立刻重连、后台连续失败≥3 次用 GatewayResolver/LanDiscovery 重新发现并写回新地址（20s 节流）、resync 触发重连等 | 真实 SSE 200s 观察（修复前，活跃事件下不掉线；证明 timeout 只在卡顿/空闲 keep-alive 时触发）；修复后 `host-selftest.mjs --soak-sse 160` → **PASS alive 160.1s, pings=11, otherEvents=91, maxPingGap=15014ms**；离线短超时 SSE 单测（150ms socket timeout 下存活+pings）；`--sse-reconnect-test`（掐断→离线条→重连一次→resync 重新拉取/watch 恢复；online 不重复连接）；`--sse-watchdog-test`（停 ping → 1.5s 注入看门狗重连，恢复 ping 后稳定）均通过；Android 单测 53/53（含 ReconnectPolicyTest 7 例：SSE 退避/看门狗/连接门退避/通知预览过滤） |
| 4 | 回复完成通知内容可能是上一轮/用户自己的消息 | 宿主 `turn ended` 立即广播，但带新 `lastPreview` 的 `sessions` 快照约 500ms 后才推；`session` 详情帧不含 lastPreview；旧实现立即用缓存预览 | Android：turn 结束后等 600ms 让 SSE 快照刷新，未刷新则 GET /sessions 补拉；只采纳 `lastRole=assistant`（缺省兼容旧网关）的预览；同会话新 turn 替换旧任务（TurnNoticePolicy） | 单元测试覆盖 lastRole 过滤/截断；真机通知本轮未实测（见下） |
| 5 | 同地址换令牌后重新扫码仍 401；`adoptGateway` 重启通知服务竞态 | WebScreen 只比较 baseUrl 不比较 token；旧 cookie 使新页面不再带 `?token=`；adoptGateway stop()+start() 的 onDestroy 可能取消新 watchLoop | WebScreen 比较 baseUrl+token、token 变化时清 WebView cookies 并由新 token 重新种；`NotificationWatchService.reconnect()` 单 intent 重连；applyPairing/startWatch 清 401 封锁；onResume 自愈被系统清掉的通知服务 | 代码审查 + 单元测试/构建；真机重启配对未实测 |
| 6 | DSH 0.3 下面板同源 `/dsh-remote/panel.json` 401 | 0.3 webserver 路由默认 auth=required；旧面板同源取数用 `credentials:'omit'` 不带 Host cookie | client.js：同源请求改 `credentials:'same-origin'`（绝对网关回退仍 omit）；核对 settings.section/icon/general.item slot、locale、React 19、主题 token、bundle manifest 与 0.3 一致 | 新客户端 boot manifest 含 dsh-remote/client.js；settings slot 仍存在；实时快照/二维码独立解码逐字符一致；22 项静态核对 PASS |
| 7 | README 写「在面板把审批接管设为总是」但面板无此控件 | 文档与实现不一致（审批策略是插件配置 `approvals`，面板无 approvalMode 字段） | README 改为：把 dsh-remote 配置的 `approvals` 设为 `always`（auto/always/never） | 文档修正 |

另外：DSH 0.3 官方升级指南（v0.2.2-rc.1 → v0.3.0-rc.4）逐条对照了我们的接口：`sessionProjections.onChanged` 回调仍为 `(session,key,value,seq)`（第4参 seq 忽略、初始帧幂等）；projections 快照多 `meta/error` 不影响（只取 values）；`compaction/summary` 事件 data 仍含 `summary`，fold 无需改；subagent 初始任务改 `agent-message` 不会被当用户消息（已加断言）；`follow` snapshot、`api-session/*` 事件、`workspaceController.follow` 帧、`commands`/`sessionSkillCatalog`/`approval`/`userQuestions`/`agentDefaultModel` 名称与签名均兼容。所有 Host 扫描/构建数据都指向新 asar；`origin:'side'` 真实数据 0 条（仅防御性过滤）。

### 2. 工具与测试

| 项 | 结果 |
|---|---|
| Host 自检 | `--offline` **41/41**（新增：分组未分组唯一/不重不漏/无 dir、side 过滤、SSE 150ms 短超时存活、timeout 策略、subagent agent-message 不当用户）；集成非写 **34/34 全绿**；`--soak-sse 160` PASS |
| 移动端无头回归 | 默认、`--workspace-groups-test`、`--sse-reconnect-test`、`--sse-watchdog-test`、`--model-test`（s_3）、`--context-test`、`--composer-test`、`--spinner-test`、`--download-pill-test`、`--composer-degrade-test`、`--subagent-test`、`--preview-test`、`--anchor-test`、`--touch-scroll` 全通过；专项 console error 0；CSS 裸视口单位 0 |
| Android | `testDebugUnitTest assembleDebug` BUILD SUCCESSFUL；单测 **53/53**（新增 ReconnectPolicyTest 7 例）；APK 1.5（versionCode 6） |
| 工具 | `tools/asar-read.mjs` / `scan-asar.mjs` / `asar-extract.mjs` 自动识别新安装路径、`dsh/` 前缀布局，并自动解码 UTF-16LE client bundle |
| 插件热重载 | 新版 DSH plugin_manager 正常：两次 `remove_bundle/install_bundle` 成功（0.2.4→0.2.5，并刷新 client 面板）；`/health` version=0.2.5 |

### 3. APK 1.5

| 项 | 结果 |
|---|---|
| 版本 | `versionCode 6 / versionName "1.5"`（applicationId/minSdk 26/targetSdk 36 不变） |
| 产物 | `dist/dsh-remote-1.5.0-debug.apk` 13,602,178 B，SHA256 `5F27313B96B6B0B49B4F4DDB7BF1232CBC49036E5D794C9CE520A532BAD4F1B9`（1.0–1.4 保留回滚） |
| 安装 | ⏳ 未安装：`adb devices` 为空、手机无线调试未开（192.168.0.105:5555 拒绝、mDNS 无 adb 服务）。需要用户手动装 APK 1.5；届时手机端断线自愈/通知预览等原生改动才会生效（Web/Host 修复已在当前网关生效，无需重装即可看到分组与模型修复） |

### 4. 未验证 / 已知风险

- 本轮无真机操作：APK 1.5 未安装；Android 看门狗/网络回调/后台重发现/渲染崩溃自愈/通知预览等只做了编译、纯 JVM 单测与代码审查；物理断网、切 Wi-Fi、后台回前台、真实审批/问答在 0.3 下的表现待真机确认。
- `host-selftest.mjs --write` 未跑（避免在用户正在使用的 DSH 里新建/发送会话）：0.3 下创建/发送/取消/改名/归档等写路径仅做了源码级与旧版回归核对。
- 断联的「Host 卡顿/退出」本身属 DSH 宿主层（旧宿主 0x40010004 退出原因日志缺失）；我们能做的是让网关不在卡顿后误杀 SSE、让手机端快速自愈。
- 新 DSH 的日志目录尚未找到（旧 `~/.dsh/logs/desktop-next.log` 停在 13:48 不再更新），因此无法直接 grep 新日志；结论来自活体探测/soak/自检。
- 未分组组有 294 条（其中 292 条是子代理，折叠显示）；这是与 0.3 桌面一致的语义（真正计入工作区的只有 43 条可见会话）。
- `requestTimeout=30min` 是整请求接收预算，极慢上传超过会被 408（可调大）。

## 重连加载圈渲染 + 真机 UDP 发现失效导致「又连不上」（App 1.7，2026-12-20）

用户反馈：① 手机上重连提示里的加载圆圈渲染错乱（截图：胶囊内一个约 40dp 的大圆弧被裁切，压在标题栏和「…」按钮上，胶囊显示 `正在连接 192.168.2.37:8765…`，页面仍是缓存内容）；② 手机又连不上了，要求修好后直接用无线调试安装。本轮用无线 adb（`192.168.0.122:44777`）接上真机，拉取了 logcat、DataStore 与截图做定位，并完成真机回归。

### 1. 根因

| # | 问题 | 证据 / 根因 |
|---|---|---|
| 1 | 加载圆圈巨大且被裁切 | `Android/app/src/main/java/com/myprogram/dsh_remote/ui/web/GateScreen.kt` 的 `GatewayReconnectBanner` 写的是 `CircularProgressIndicator(modifier = Modifier.height(14.dp), strokeWidth = 2.dp)`。Material3 的 `CircularProgressIndicator` 默认直径 40dp（内部 `size(40.dp)`），只加 `height(14.dp)` 只压扁了布局槽，圆仍按 40dp 绘制并溢出/被裁切；截图里圆弧横跨约 130px（520dpi≈40dp）与之吻合。同文件整页连接页用的 `.size(24.dp)` 则渲染正常。 |
| 2 | 重连时逐个探测旧热点 IP，提示停在旧地址 | 真机 DataStore（`active_pairing`）确认保存的 `baseUrl=http://192.168.0.133:8765`，但 `candidateUrls` 仍是以前手机热点时期的 `192.168.2.37 / .2.27 / .2.20`。`GatewayResolver` 对所有候选不区分网段、按顺序逐个探测（每个 connect 1.5s 超时）；截图时刻电脑地址 `.133` 不可达（电脑暂时掉线/换网），于是第 2 个候选 `.2.37` 被显示在重连胶囊上；哪怕电脑随后回来，也要先耗完旧网段候选才进入发现，叠加失败退避（4→8→16→30s），体感就是「一直连不上」。 |
| 3 | **关键：手机上的 UDP 广播发现根本收不到回包** | 在 1.6 上把 DataStore 的 `baseUrl` 临时改成同网段不可达的 `192.168.0.254`（保留旧候选）复现「保存地址失效」：`LanDiscovery: discover start targets=255.255.255.255,192.168.0.255` → `discover sent=2 packets` → `discover done found=0`；WebView 连接门 16s 未恢复，`NotificationWatchService` 也一直重试 `.254`（后台重新发现同样 `found=0`）。同一部手机 TCP 到电脑 `192.168.0.133:8765` 正常（App 日常 API/SSE 均走 TCP）。说明该 Wi-Fi/小米 HyperOS 环境下 App 发出的 UDP 广播（或回包）不可用；此前所有「换 IP 自动恢复」都依赖这条失效路径，这是「手机又连不上」的直接原因。 |
| 4 | 伪网络变化触发无意义重解析 | `MainActivity` 的 `NetworkCallback.onLinkPropertiesChanged` 把 DHCP 续租 / IPv6 RA / 路由变化也当成换网；启动日志显示 `network callback baseline (available)` 后 1.5s 就 `network event link-properties (debounced)` → `network changed -> epoch=1`，随后刚连上的连接门又被重置；`NotificationWatchService` 同样会因 link-properties 断开健康 SSE。 |

### 2. 修复

| 文件 | 改动 |
|---|---|
| `Android/.../ui/web/GateScreen.kt` | `GatewayReconnectBanner` 的 `CircularProgressIndicator` 改为 `Modifier.size(14.dp)`，与整页连接页的 `.size(24.dp)` 一致；不再用 `height` 约束圆。 |
| `Android/.../data/NetAddress.kt` | 新增纯 JVM 工具：`Ipv4Subnet`、`urlHost()`、`inSubnet()`、`isInAnySubnet()`（子网列表为空时不过滤，保持兼容）。 |
| `Android/.../data/LanDiscovery.kt` | 新增 `localIpv4Subnets()`（全部 IPv4 接口，用于过滤候选）、`localLanIpv4Subnets()`（排除蜂窝，用于局域网扫描）、`ipv4Signature(LinkProperties)`（排序后的 `IPv4/前缀` 签名，用于识别真正的 IP 变化）。 |
| `Android/.../data/GatewayResolver.kt` | `resolve()` 新增 `acceptUrl` 回调（默认全部接受）：`tryProbe` 跳过不在当前手机子网的保存/发现地址；`Ready` 写回候选时当前子网候选优先保留，旧网段地址仍保留给以后回到那个网络时使用（最多 4 个）。旧地址不会再出现在「正在连接」提示里，也不会浪费 1.5s/个的探测。 |
| `Android/.../data/LanSweep.kt`（新增） | **TCP 兜底发现**：`discoverGateways()` 并行执行原 UDP 广播发现与同网段扫描。`scan()` 枚举本机每个局域网 IPv4 所在 /24 的 1..254（跳过本机，去重，上限 512 个），48 线程并发请求 `GET http://<ip>:8765/api/v1/health`（connect 300ms / read 500ms / 总上限 2.8s），只有 `name=="dsh-remote"` 且 `protocol==1` 才算命中；不携带令牌、不做写入。命中结果与 UDP 结果合并后交给 `GatewayResolver` 用配对令牌核对 `/server`。 |
| `Android/.../MainActivity.kt` | 连接门解析改为 `LanSweep.discoverGateways(...)` 并传入 `acceptUrl = { NetAddress.isInAnySubnet(it, localSubnets) }`；网络回调记录 `lastNetworkSignature`，`onLinkPropertiesChanged` 的 IPv4 签名未变时直接忽略；新增 `gateway resolved ...` / `gateway resolve failed ...` 诊断日志。 |
| `Android/.../service/NotificationWatchService.kt` | 网络回调同样按 IPv4 签名忽略伪 link-properties；后台重新发现改用 `LanSweep.discoverGateways(...)` 并传 `acceptUrl`，不再只依赖失效的 UDP。 |
| `Android/.../ui/web/GateRetryPolicy.kt` | 重试上限 `30_000ms → 15_000ms`（4s → 8s → 15s）；电脑 Wi-Fi 恢复/重上线不一定会触发手机网络回调，需靠这轮重试发现，30s 体感太久。 |
| 测试 | `GatewayResolverTest` +3（跳过跨网段候选直接用当前网段候选；全部旧地址跨网段时直接进入发现；不探测发现的跨网段地址）；`NetAddressTest` +3；新增 `LanSweepTest` 3（/24 枚举跳过本机、去重与 512 上限、无局域网接口返回空）；`ReconnectPolicyTest` 更新退避断言。 |

### 3. 真机复现与回归（无线 adb，`192.168.0.122:44777`）

| 项 | 结果 |
|---|---|
| 设备/版本 | Xiaomi 25060RK16C（`dali`），Android 16；安装前为 1.5（versionCode 6，12-19 17:07 安装）。 |
| 1.6 复现（修复前逻辑 + 新子网过滤，未含 TCP 扫描） | 将保存的 `baseUrl` 从 `.133` 改为同网段不可达 `.254` 后冷启动：`.254` 探测超时 → `LanDiscovery discover start targets=255.255.255.255,192.168.0.255`，`sent=2 packets` → `discover done found=0`；16s 内 DataStore 仍为 `.254`，未恢复；通知服务持续重试 `.254`。同时复现了启动 1.5s 后 `network changed -> epoch=1` 的伪网络变化。 |
| 1.7 真机 stale 测试 | 同样把 `baseUrl` 改为 `.254`、保留旧候选 `.2.37/.2.27/.2.20` 后冷启动：`network event link-properties ignored (ipv4 unchanged: 192.168.0.122/24)`（不再 epoch 抖动）；探测 `.254` 超时后进入并行发现，日志 `LanSweep: sweep done subnets=192.168.0.122/24 hosts=253 found=1 elapsed=1816ms urls=http://192.168.0.133:8765`；**启动后 +4.33s 自动写回 `baseUrl=http://192.168.0.133:8765`**（脚本在 DataStore 写回时即判定成功，随后 Gate.Ready 重建 WebView；旧地址 `.2.37/.2.27/.2.20` 再未被探测）。测试后已恢复原始配对数据（base `.133` + 原始候选），并清理 `/data/local/tmp` 测试文件。 |
| 1.7 正常启动（恢复原始数据后） | `00:20:21.095` 注册回调 → `baseline (available)` → `link-properties ignored`；`gateway resolved base=http://192.168.0.133:8765 discovery=false changed=false`（约 0.2s）；`page start` → `page finish` 约 0.4s；通知服务 `sse connected` 并 `watch 1 sessions`；网关 `state.json` 中设备 `lastSeenAt` 正常刷新。 |
| 渲染核对 | 真机截图（1.7 整页连接页）：`DSH 远程 / 正在查找电脑…` 中央 24dp 圆环渲染正确，无溢出（同一 `CircularProgressIndicator` 组件，`.size(24.dp)`）。重连胶囊的 14dp 修复为同类 `.size(14.dp)`，已编译进 1.7；未额外制造「已加载页面后断网」来截胶囊图（需临时启用 Windows 防火墙/中断用户正在用的 DSH，未做）。 |
| 单测 | `gradlew testDebugUnitTest assembleDebug` BUILD SUCCESSFUL；**62/62** 通过（DataUrl 5、Example 1、GatewayResolver 14、LanSweep 3、NetAddress 7、PairingParser 11、PreviewPolicy 5、ReconnectPolicy 7、WebNavPolicy 9）。 |
| Host 回归（未改 Host 代码） | `host-selftest.mjs --offline` **41/41**；集成非写 **34/34**；线上 `/api/v1/health` version=0.2.5（Unchanged）。`--write` 仍未跑（避免打扰当前会话）。 |
| 安装 | 真机通过无线调试 `adb -s 192.168.0.122:44777 install -r dist/dsh-remote-1.7.0-debug.apk` → **Success**；`dumpsys package` 核对 `versionCode=8 / versionName=1.7`，`lastUpdateTime=2026-12-20 00:19:01`。应用数据保留（DataStore 恢复为原始 `.133` 后启动正常）。 |

### 4. APK 1.7

| 项 | 结果 |
|---|---|
| 版本 | `versionCode 8 / versionName "1.7"`（applicationId / minSdk 26 / targetSdk 36 不变） |
| 产物 | `dist/dsh-remote-1.7.0-debug.apk` **13,480,633 B**，SHA256 `A53122CEBB723558518E2EF84C8F8415A27280BE5F1675877D921611EA7832B0`（1.5/1.4/1.3/1.2/1.1/1.0 保留回滚；1.6 为真机诊断用临时构建，未保留） |
| 状态 | **已通过无线调试安装到用户手机**（1.7 已在手机上运行） |

### 5. 未验证 / 已知风险

- 手机上的 UDP 广播发现何时/为何被丢包未在系统层定位（可能是路由器对定向广播的处理或 HyperOS 网络策略）：实测 `LanDiscovery.discover` 发 2 包、`found=0`，而 TCP 正常。1.7 不再依赖 UDP，改为 UDP + TCP 并行；UDP 路径保留。
- TCP 扫描只覆盖手机所在 IPv4 接口的 **/24**（每接口 254 个地址，最多 512 个）；若路由器使用 /23 及更大子网且电脑与手机不在同一 /24，扫描可能漏掉，需要 UDP 或手动输入地址（常见家庭 Wi-Fi/手机热点均为 /24）。
- 真机 stale 测试是把保存地址改成不可达来模拟换 IP，没有实际切换路由器/手机热点；后台 `NotificationWatchService` 的重新发现与前台共用同一 `LanSweep.discoverGateways` 逻辑，但未单独等 3 次失败后验证后台路径；物理断网、电脑休眠再唤醒、切换 Wi-Fi/热点、跨 /24 场景待后续实测。
- 重连胶囊的 14dp 圆圈未在真机上截到实际显示状态（见渲染核对）；建议用户下次看到「正在连接」胶囊时确认是否正常，如仍有异样请发截图。
- 本次用户手机上被中断的会话草稿在重装/重启后仍在输入框（1.7 截图核对），未发送任何消息。
- 已安装的 1.7 是 debug 包；`versionCode 8` 大于 1.5 的 6，可直接覆盖升级，回滚 1.5 需先卸载（会清配对数据，需重新扫码）。
