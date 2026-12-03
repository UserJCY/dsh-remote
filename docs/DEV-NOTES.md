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
