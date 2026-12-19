# 开发环境与迭代手册（内部）

> 给本项目所有 agent 开发者看的事实清单与操作手册。产品文档见 README.md，协议见 PROTOCOL.md。

## 1. 运行环境事实

| 项 | 值 |
|---|---|
| 工作目录 | `D:\Programs\dsh-remote` |
| DSH 形态 | DSH NEXT 2.0.22-next 桌面版（Electron），正在运行，**不要重启/关闭** |
| DSH Web GUI | `http://127.0.0.1:58872`（HTTP origin，浏览器页面；connection trust 会拒绝非页面上下文的直连请求） |
| 插件所在 profile | `desktop`，`C:\Users\Jerry\.dsh\profiles\desktop`，本插件以 `link:D:/Programs/dsh-remote/plugin` 装为其一个 bundle |
| 插件网关 | `0.0.0.0:8765`（本机 `127.0.0.1:8765`，局域网 `http://192.168.0.133:8765`），Windows 防火墙 Private/Public 配置已关闭，入站不被拦 |
| 令牌与状态 | `C:\Users\Jerry\.dsh\dsh-remote\state.json`（`token` 字段；原子写） |
| Host 实际加载的 DSH 包 | `C:\Users\Jerry\AppData\Local\Programs\DSH NEXT\resources\app.asar` 内的 **0.2.2-rc.1**（权威） |
| profile 里的 DSH 包 | `C:\Users\Jerry\.dsh\profiles\node_modules\@deepseek-ai\*` 是 **0.1.0-rc.6**（旧，仅参考，别按它开发） |
| 参考实现 | `D:\Programs\dsh-agent-manager`（dsh-session-messenger，同为 link 安装的第三方 Host 插件） |
| Android SDK | `F:\Android\SDK`；JDK 21 = `F:\Program Files\Android Studio\jbr`；Gradle 9.4.1 已缓存 |
| 真机 | 当前无（`adb devices` 为空），需要用户插 USB |

## 1b. 2026-12-19 起：DSH 0.3 / DeepSeek Harness 0.3.0-rc.4（与旧版环境差异）

- 安装位置改为 `C:\Users\Jerry\AppData\Local\Programs\DeepSeek Harness\resources\app.asar`（旧 `DSH NEXT` 目录已不存在）；asar 内 host 包在 `dsh/node_modules/@deepseek-ai/…`（顶层还有 Electron 自己的 `node_modules`，同名包可能不是运行版）；client bundle（`…/lib/client.js`）是 **UTF-16LE**，host 的 `lib/index.js` 仍是 UTF-8。`tools/asar-read.mjs`、`scan-asar.mjs`、`asar-extract.mjs` 已自动识别新旧路径/布局并解码 UTF-16。用新的 `dsh/node_modules/@deepseek-ai/dsh-session-controller` 等确认，不要把旧 0.2.x 的包当运行时。
- 新 DSH 的日志目录尚未找到：旧 `~/.dsh/logs/desktop-next.log` 停在 12-19 13:48 不再更新；排障优先用活体接口/SSE/自检脚本。官方升级指南在 asar 内 `dsh/node_modules/@deepseek-ai/dsh/docs/upgrade-guide/`（index 也是 UTF-16LE，旧 0.2.2-rc.1→0.3.0-rc.4 共 19 段）。
- `plugin_manager` 在新版已恢复正常（12-19 两次 remove/install 成功）；旧版 12-13 曾因宿主自身 `HMR transactions cannot be nested` 卡死，只能重启 DSH。
- `plugin/client.js` 的同源面板取数在 0.3 必须带 cookie：0.3 webserver 路由默认 auth=required，`/dsh-remote/panel.json` 用 `credentials:'omit'` 会 401；已改 `same-origin`。
- 模型目录：`sessionController.modelCatalog()` 已删除，改 `modelController.catalog()`（服务 key `modelController`，Cordis namespace `models`；`settingsController` 是兜底）；网关 `bridge.modelCatalog()` 兼容新旧。
- 工作区语义：0.3 的 `workspace.sessionIds` 只记 accounted 会话；桌面 `groupByWorkspace` = 注册工作区 + 唯一「未分组」；不要再按 cwd 给 stray 生成 `dir:` 组（会与注册工作区重名）。桌面 `sessionVisible` 还会隐藏 `origin:'side'` 与非当前 blank 会话、默认隐藏 archived。
- SSE：`server.setTimeout(60s)` + timeout→destroy 曾在事件循环卡顿 >60s 后补杀 SSE、空闲 keep-alive 刷 timeout 日志；现用 `requestTimeout=30min / headersTimeout=60s / keepAliveTimeout=65s / socket timeout=0`，SSE attach 再 `socket.setTimeout(0)`；心跳仍 15s ping。回归：`node tools/host-selftest.mjs --soak-sse 160`。
- 新增移动端专项：`--workspace-groups-test`、`--sse-reconnect-test`、`--sse-watchdog-test`、`--model-test`（需 `#/session/s_3`）；mock 新增 `/mock/state`、`/mock/sse-kill`、`/mock/sse-heartbeat`、`/mock/models-mode`。
- Gradle：12-19 本机 `~/.gradle` 缓存被清空，已从腾讯镜像补 Gradle 9.4.1 并重下 AGP/Kotlin 依赖（未改仓库 wrapper）。构建仍用 `$env:JAVA_HOME='F:\Program Files\Android Studio\jbr'`；生成的 `Android/.kotlin/` 已加入 .gitignore。

## 2. Host 插件热重载（Lead 专用）

修改 `plugin/index.js` 或 `plugin/lib/**` 后**不需要重启 DSH**，由 Lead 执行：

1. `plugin_manager remove_bundle target=dsh-remote`
2. `plugin_manager install_bundle target=D:\Programs\dsh-remote\plugin`

约 2–3 秒，网关会短暂断开后恢复，DSH 与当前会话不中断。原理：Plugin Manager 的 profile recomposition 会替换文件已变化的 linked package 模块（dsh-hmr 的 profile 集成）。**只有 Lead 执行**，其他成员改完发消息给 Lead 请求重载。

注意：`plugin/mobile/**` 是静态文件、每次请求从磁盘读，改完刷新浏览器即可，不用重载插件。

## 3. 从 app.asar 读运行版 DSH 源码

```powershell
# 列包内文件（关键词匹配，最多 400 条）
node tools/asar-extract.mjs list "dsh-api-session-controller/"
# 抽取一个文件到临时目录后读
node tools/asar-extract.mjs read "node_modules/@deepseek-ai/dsh-api-session-controller/lib/index.js" "$env:TEMP\dsh-asar\session-controller.js"
# 直接打印一个包内文件到 stdout（包名 + 包内相对路径）
node tools/asar-read.mjs dsh-commands lib/typert.host.js
# 在所有客户端 bundle（lib/client.js）里搜字段/文案，用于对齐桌面 UI 行为
node tools/scan-asar.mjs "contextPressure" "上下文已用"
```
- asar 相对路径前缀：`node_modules/@deepseek-ai/<pkg>/...`
- `lib/*.js` 是构建产物（可读）；`lib/types/**/*.d.ts` 是类型；`typert.host.js` 里有 `@Remote` 声明与事件 map
- 抽取到 `%TEMP%\dsh-asar\` 再读，不要修改 asar

## 4. 常用验证命令

```powershell
# 健康检查（无需令牌）
Invoke-RestMethod http://127.0.0.1:8765/api/v1/health
# 带令牌
$tok = (Get-Content "$env:USERPROFILE\.dsh\dsh-remote\state.json" -Raw | ConvertFrom-Json).token
Invoke-RestMethod http://127.0.0.1:8765/api/v1/server -Headers @{ Authorization = "Bearer $tok" }
# SSE（保持连接看事件）
curl.exe -N "http://127.0.0.1:8765/api/v1/events?token=$tok"
# Host 自检脚本（host-gateway 维护）
node tools/host-selftest.mjs
# Mock 网关（mobile-ui 维护，默认 8787，可 --port= ）
node tools/mock-gateway.mjs
# 无头 Chrome 验收移动端（mock 或真实网关；带截图与控制台错误断言）
node tools/cdp-probe.mjs "http://127.0.0.1:8787/m/?token=mock-token" --wait=4000 --out=docs/preview/probe.png
# 新功能专项（mock）：上下文圆环+面板 / 指令技能选择器 / 降级
node tools/cdp-probe.mjs "http://127.0.0.1:8787/m/?token=mock-token#/session/s_1" --context-test
node tools/cdp-probe.mjs "http://127.0.0.1:8787/m/?token=mock-token#/session/s_1" --composer-test
node tools/cdp-probe.mjs "http://127.0.0.1:8787/m/?token=mock-token#/session/s_6" --composer-degrade-test
# 语法检查
node --check plugin/index.js
```

> 真实网关的移动端冒烟：从 `~/.dsh/dsh-remote/state.json` 取 `token`，直接打开
> `http://127.0.0.1:8765/m/?token=<token>#/session/<id>`（`cdp-probe` 可加 `--click` 检查弹层）。
> 实时能力：`GET /api/v1/sessions/<id>/context`、`/composer`；`POST /sessions/<id>/commands {"line":"/compact"}`（异步 202，结果进转录）。

### 真机 WebView 调试（2026-12 起常用）
手机与电脑同一 Wi-Fi、开启无线调试后：
```powershell
$adb = 'F:\Android\SDK\platform-tools\adb.exe'
& $adb connect <手机IP>:5555
$appPid = ((& $adb -s <手机IP>:5555 shell "pidof com.myprogram.dsh_remote") -join '').Trim()
& $adb -s <手机IP>:5555 forward tcp:9333 localabstract:webview_devtools_remote_$appPid
# 页面列表（App 必须在前台，息屏/后台时 devtools 不应答）
curl.exe -s http://127.0.0.1:9333/json/list
# 直接执行 JS（表达式建议放文件，PowerShell 传参会吞引号）
node tools/phone-eval.mjs "ws://127.0.0.1:9333/devtools/page/<id>" --file=expr.js
# 截图（必须用 cmd 重定向，PowerShell 的 > 会破坏 PNG 字节）
cmd /c "$adb -s <手机IP>:5555 exec-out screencap -p > shot.png"
```
- 踩坑：真机 WebView 把 `100vh/100dvh/100%` 解析为 0；布局高度一律用 index.html 写入的 `--app-height` px 变量，禁止裸 `vh` 单位（cdp-probe 有静态断言）。
- 踩坑：CDP devtools 只在前台/亮屏时响应；WS 连接偶发超时，重试前先 `input keyevent KEYCODE_WAKEUP` + `am start`。
- 真机验证时注意别 force-stop 用户正在用的 App（会丢失输入草稿）；安装 APK 后一般需重新打开 App 才能加载新 Web 资源。

### 插件状态检查
- `cordis_inspect_query`（host/Config，`listConfigs` 不带 input）分页找 `dsh-remote` 行，确认状态。
- 插件日志在 `C:\Users\Jerry\.dsh\logs\desktop-next.log`，搜 `[dsh-remote]`。
- 网关路由：健康检查是最快的存活判断。

## 5. Android 构建

```powershell
$env:JAVA_HOME = 'F:\Program Files\Android Studio\jbr'
cd D:\Programs\dsh-remote\Android
.\gradlew.bat assembleDebug --console=plain
# APK: Android\app\build\outputs\apk\debug\app-debug.apk
adb install -r <apk>
```

真机上的设备端测试（不会把 App 切到前台，可覆盖 UDP 发现这类需要真实网络权限的逻辑）：

```powershell
.\gradlew.bat assembleDebugAndroidTest --console=plain
adb install -r app\build\outputs\apk\androidTest\debug\app-debug-androidTest.apk
# requireGateway=1 才跑「局域网里必须发现电脑 / 必须解析出配对电脑」的用例（其它环境默认跳过）
adb shell am instrument -w -e requireGateway 1 `
  -e class com.myprogram.dsh_remote.LanDiscoveryInstrumentedTest,com.myprogram.dsh_remote.GatewayResolverInstrumentedTest `
  com.myprogram.dsh_remote.test/androidx.test.runner.AndroidJUnitRunner
```
真机需要用户连接并允许 USB 调试。局域网地址：`adb shell ip route` 或看 DSH 面板二维码。

## 6. 协作规则（写作用域）

| 成员 | 可写 |
|---|---|
| Lead | `docs/**`、`tools/**`、`plugin/package.json`、`plugin/cordis.patch.yml`、安装/重载/构建/验收 |
| host-gateway | `plugin/index.js`、`plugin/lib/**`、`tools/host-selftest.mjs` |
| mobile-ui | `plugin/mobile/**`、`tools/mock-gateway.mjs` |
| android-shell | `Android/**` |
| desktop-panel | `plugin/client.js`、面板专用资源（QR 库等，放 `plugin/` 下新文件） |

- 只有 Lead 执行 `plugin_manager` 与 profile 改动；协议改动必须先改 `docs/PROTOCOL.md` 并经 Lead。
- 共享文件系统，改动立即对所有人可见；不要让各成员同时改同一文件。

## 7. 已知坑

- DSH 的 `sessionController.follow({activate:false})` 是否真不唤醒冷会话未完全确认——浏览列表时不要触发 resume。
- 原始会话事件有 `surfaceOp:{op:'replace'...}` 折叠语义，直接顺序渲染会重复。
- `workspaceFiles` 读文件不校验 workspace 边界，下载路由必须自建白名单。
- 审批/问卷是 waterfall：返回非 undefined 即短路桌面，接管策略必须可配置并实测。
- `cordis_inspect_query` 带 `input` 参数在本 harness 会报错，查询目录类方法要省略 input。
- PowerShell 里的 `ConvertFrom-Json` 对 UTF-8 文件偶尔误判编码，校验 JSON 用 `node -e "JSON.parse(fs.readFileSync(...))"` 更可靠。
- **不要用 PowerShell `Get-Content -Raw | ... | Set-Content` 批量改 UTF-8 文档**（本机 PS 默认编码会把中文写成乱码/双重编码；改文档一律用编辑工具或 node 读写）。
- **Gradle 必须用 Android Studio 的 JBR**：`services.gradle.org` 在这台机器上常被墙（wrapper 下载卡在 0 字节 `.part`），而 `gradlew.bat` 的 launcher 默认还是 Java 8、daemon 会去 foojay 下 JDK21。构建前固定 `$env:JAVA_HOME='F:\Program Files\Android Studio\jbr'`（JDK 21）；wrapper dist 已手动补到 `%USERPROFILE%\.gradle\wrapper\dists\gradle-9.4.1-bin\arn2x92ynaizyzdaamcbpbhtj`。
- **真机黑屏排查顺序**（2026-12 起）：① `adb logcat -d | findstr DshRemote`，看 `startup paired=true base=…` 是否等于电脑当前 IP（`Get-NetIPAddress`/`/api/v1/health`）；② `adb forward tcp:9333 localabstract:webview_devtools_remote_<pid>` 后 `curl http://127.0.0.1:9333/json/list`，若 title=「网页无法打开」就是主文档加载失败（旧版此时没有任何原生 UI，整片黑）；③ UDP 发现可用性：向 `255.255.255.255:8766` 发 ASCII `DSH-REMOTE-DISCOVER/1`，正常回 `{"urls":["http://<电脑IP>:8765"]}`。
- **连接门约定（App 1.3+）**：`WebScreen` 不允许绕过 `Gate` 直接 `loadUrl`——WebView 只在 `/api/v1/health` + `/api/v1/server` 探测成功后创建；手机页面 boot 结束必须置 `window.__dshRemoteReady=true`，否则原生 15s 看门狗会判定「没渲染出来」并覆盖错误页。
- **地址无关连接（App 1.4+）**：`GatewayResolver` 把 `PairingConfig` 当身份，`saved` 地址只是加速缓存；保存地址失败后用 `LanDiscovery.discover(..., graceAfterFirstReplyMs=600)` 搜索，再用 `knownPairings`（最近配对）的令牌核对。多台电脑时当前配对优先。真机联调可直接跑 `GatewayResolverInstrumentedTest`（见 §5），它会打印 `resolve saved=… result=… elapsed=…`。
- **UDP 广播发现可能整体失效（App 1.7 真机教训）**：2026-12-20 在 Xiaomi 25060RK16C（HyperOS，Android 16）+ TP-Link 5G 上实测，`DatagramSocket` 设 `broadcast=true` 后 `send` 成功（`discover sent=2 packets`），但 `LanDiscovery.discover` 等满 2.2s 仍 `found=0`，同一手机 TCP 访问 `192.168.0.133:8765` 正常；这会让只依赖 UDP 的「换 IP 自动恢复」完全失效。1.7 起发现阶段用 `LanSweep.discoverGateways()`：UDP 与「手机所在 /24 的 8765 端口 `/api/v1/health` 并发扫描」并行，结果合并后仍由 `GatewayResolver` 用配对令牌核对 `/server`。排查时看 `DshRemote`/`LanSweep`/`LanDiscovery` 日志，不要只看广播是否发出。
- **真机复现「保存地址失效」**（无需改 Wi-Fi）：先 `adb exec-out run-as com.myprogram.dsh_remote cat files/datastore/dsh_remote_pairing.preferences_pb > backup.bin`（**必须用 `exec-out` 拉二进制**；`adb shell ... cat` 会经过 PTY 把 LF 转成 CRLF，写回会损坏 DataStore）。把备份字节里第一处 `192.168.0.133` 替换成同长度不可达地址如 `192.168.0.254`，`am force-stop` 后 `adb push` 到 `/data/local/tmp/`，再 `adb shell run-as com.myprogram.dsh_remote cp /data/local/tmp/xxx files/datastore/dsh_remote_pairing.preferences_pb`（`run-as` 里不要用 shell 重定向，让外层 shell 解析会写错路径）；启动观察日志与 DataStore 是否自动写回 `.133`，测完把 backup 按同样方式写回并删除 `/data/local/tmp` 文件。
- **无线调试端口**：mDNS 在 Windows 上可能列不出 adb 服务（`adb mdns services` 为空）；手机「无线调试」端口是随机高位端口（本轮为 `44777`），可用全端口 TCP 扫描找到唯一 banner 为 adb 的端口后 `adb connect 192.168.0.122:44777`。`adb connect` 失败过的端口会留下 `offline` transport，不影响到正确端口的 `device`。
- **`blank` 不是「空」**（0.2.3 起）：Host 的 `sessionListMetadata.blank` 表示「折叠前缀没有 turn」，agent 创建/接管的会话（没有人类 prompt）也会是 `blank:true`。列表/详情返回的 `blank` 已经过对账（活动、运行、turn/start、有预览内容都会清）并在 `sessions.js` 用「无预览内容」兜底；不要直接透传 Host 的 blank，否则手机默认隐藏这类会话。
- **`modelSelection` 投影是包装对象**：wire 形状 `{lastUsed, next}`（`next = pending ?? lastUsed`），不是扁平的 `{provider, model}`；durable `model/selection` 事件才是扁平的。解析模型一律走 `sessions.js` 的 `projectionModel()`，不要直接读 `.provider`。
- **HMR 会卡死**：DSH 在「切换模型后保存默认模型」路径上偶发 `HMR transactions cannot be nested`，此后 `plugin_manager remove_bundle` 会一直失败；只能重启 DSH（profile 里已链接新版本，重启即加载）。
- `tools/mock-gateway.mjs` 端口被占用会自动顺延（8787 → 8788），`cdp-probe` 的 URL 要跟着改；后台起的 mock 记得停。
