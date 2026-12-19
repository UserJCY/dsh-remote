# DSH 远程

在同一个 Wi-Fi 下用手机连接电脑上的 DSH：实时查看所有工作区的会话、继续对话、处理审批与问答、收发图片和文件。**局域网直连，不经过任何云端服务，也不需要账号。**

```
手机 App ──HTTP/SSE（局域网 + 配对令牌）──► 电脑 DSH 内的 dsh-remote 插件
```

## 组成

| 部分 | 作用 |
|---|---|
| `plugin/` | DSH 插件（bundle）。随 DSH 启动一个局域网网关（默认端口 8765），提供会话读写、实时事件流、附件与文件传输、扫码配对；并在 DSH 设置里提供「手机访问」面板 |
| `Android/` | 手机 App。扫码配对、内嵌移动端界面、原生文件/拍照/下载能力、后台通知、断线重连 |
| `plugin/mobile/` | 移动端界面（随插件提供，手机 WebView 加载） |
| `docs/` | 协议、架构、Host API 笔记、开发手册 |

## 能力

- 所有工作区的会话列表（含 agent 创建/接管的会话，列表预览为纯文本），按工作区分组（与桌面 0.3 一致：注册工作区 + 唯一的「未分组」）；运行中/等待处理状态一眼可见
- 实时对话：流式输出、Markdown 表格、LaTeX 公式、代码高亮
- 聊天页顶部实时显示上下文用量（小圆环 + 百分比，点开看容量长条与系统提示词/工具/对话构成）
- 输入框上方的「指令与技能」入口：压缩上下文、目标/计划/反馈等斜杠指令，插件指令，以及当前会话可用的技能，点选即插入或执行
- 回合运行时在消息末尾显示「正在处理…」旋转图标；思考过程默认收起（点开查看）
- 下载文件时有开始/进度/完成提示浮标，并保存到手机「下载」目录
- 每轮回复完成推送系统通知（含回复摘要、声音与震动）
- 发送文本、相册多选照片、拍照、任意文件
- DSH 生成的文件、聊天中提到的工作区文件可直接下载到手机
- 会话运行中发送消息时可选「排队」或「打断」
- 手机处理权限审批、回答 `ask_user` 问卷（取决于桌面端在线策略，见下）
- 中断回合、重命名、置顶、归档、新建会话、切换模型
- 断线自动重连：最近消息本地缓存可离线翻看；SSE 40–45 秒无心跳/事件自动重连（指数退避 + 抖动，连接稳定后才重置），切 Wi-Fi/回前台/电脑重启后自动重新验证并恢复，后台也能在电脑换 IP 后自动重新发现
- 电脑换 IP 也不影响连接：启动/切换 Wi-Fi 时只在当前手机网段内寻找「配对过的电脑」（先 UDP 发现，同时用同网段 TCP 健康扫描兜底——部分路由器/手机系统会丢弃 UDP 广播；令牌核对身份，多台配对过的电脑会自动选在线的），连不上时显示连接页并自动重试，不再黑屏
- 回合结束 / 需要审批或回答时推送系统通知

## 安装

### 1. 插件（电脑端，已完成首次安装）

插件已作为 bundle 装进 DSH 的 `desktop` profile（`link:D:/Programs/dsh-remote/plugin`）。验证方式：打开 DSH 设置 →「手机访问」，能看到局域网地址、二维码与已配对设备；或在本机访问 `http://127.0.0.1:8765/api/v1/health` 返回 `{"ok":true,...}`。

重装/更新：

```powershell
# 在 DSH 里（或由维护者）执行：先移除再安装即可热加载，无需重启应用
# plugin_manager remove_bundle  target=dsh-remote
# plugin_manager install_bundle target=D:\Programs\dsh-remote\plugin
```

### 2. 手机 App

现成安装包：`dist/dsh-remote-1.7.0-debug.apk`（SHA256 见 `dist/SHA256SUMS.txt`；`dist/dsh-remote-1.5.0-debug.apk`、`1.4.0`、`1.3.0`、`1.2.0`、`1.1.0`、`1.0.0` 保留用于回滚）。

> 手机的界面是运行时从电脑网关加载的（`/m/`），所以插件更新后手机端功能自动更新，**不需要重装 App**；只有原生能力变化时才需要重新安装 APK（1.7 的原生改动：修复重连提示里加载圆圈过大/错位；重连时只探测手机当前网段的保存地址、跳过旧热点/旧 Wi-Fi 的 IP；UDP 发现之外新增同网段 TCP 健康扫描兜底；忽略 IPv4 未变化的 link-properties 回调；失败重试上限 30s→15s。1.5：SSE 空闲看门狗/指数退避/网络回调/后台换 IP 自动重新发现、回前台与切网立即重新验证、渲染进程崩溃自愈、回复完成通知等新回复预览后再弹；1.4：按配对身份搜索电脑 + 网络切换重连；1.3：连接门 + 黑屏兜底；1.2：回复完成通知 + 下载通知）。
>
> **兼容性**：插件 0.2.5 已适配 **DeepSeek Harness 0.3.0-rc.4**（原 DSH NEXT 升级改名后的版本；模型目录改走 `models`/`modelController.catalog()`，会话分组对齐 0.3 的「注册工作区 + 唯一未分组」），同时保留对旧版 DSH 0.2.x 的回退路径。

USB 连接：

```powershell
adb install -r dist\dsh-remote-1.7.0-debug.apk
```

无线调试（无需插线，手机与电脑同一 Wi-Fi）：

```powershell
adb connect <手机IP>:5555          # 或在手机「无线调试」里看端口；失联时可用 adb mdns services 重新发现
adb -s <手机IP>:<无线调试端口> install -r dist\dsh-remote-1.7.0-debug.apk
```

从源码构建：

```powershell
$env:JAVA_HOME = 'F:\Program Files\Android Studio\jbr'
cd D:\Programs\dsh-remote\Android
.\gradlew.bat assembleDebug --console=plain
# 产物：Android\app\build\outputs\apk\debug\app-debug.apk
```

（手机需开启「开发者选项 → USB 调试」，首次安装后授予相机/通知权限。）

## 配对

1. 电脑：DSH 设置 →「手机访问」，确认开关为开，记下显示的局域网地址（IP 可能随网络/路由器变化，以面板为准）。
2. 手机：打开 App →「扫码配对」，扫面板上的二维码。配对一次长期有效（二维码里含多个候选地址）。
3. 之后手机与电脑在同一 Wi-Fi 下打开 App 即自动连接；电脑 IP 变化也不影响——App 会把「配对过的电脑」当作身份，直接在局域网里搜索并用令牌核对（当前配对优先，其次最近配对过的其它电脑），连上后提示新地址，不需要重新扫码。
4. 实在连不上时 App 会显示「连不上电脑」并自动重试（4s → 8s → 15s）；也可以进配对页 →「搜索局域网」手动选电脑（UDP 自动发现 + 同网段 TCP 扫描），令牌保留。

备用方式：电脑浏览器打开 `http://127.0.0.1:8765/pair`（本机）可查看地址与配对提示；手机也可手动输入地址 + 令牌（面板里「复制令牌」）。

## 常见问题

**手机连不上**
- 确认手机与电脑在同一 Wi-Fi（不是访客网络/热点隔离）。
- 确认 DSH 正在运行（网关随 DSH 启动，DSH 关闭即停止）。
- 电脑防火墙需允许该程序监听 8765（本机当前 Private/Public 防火墙为关闭状态，通常无需设置）。
- 电脑 IP 变了 / 刚从手机热点切回家里 Wi-Fi：App 会自动跳过不在当前手机网段的旧 IP，先试当前网段的候选地址，再并行做 UDP 发现与同网段 TCP 健康扫描（只访问 8765 端口的 `/api/v1/health`），找到后写回新地址并重载页面；如果还连不上，在配对页点「搜索局域网」选电脑，或重新扫码。
- 手机热点 / 公司 Wi-Fi 都用过：旧网络的电脑 IP 会保留为候选地址，但只有手机当前所在网段的候选才会被探测；换回旧网络时仍可直接使用。
- 重启过 DSH 但手机提示令牌失效：在面板点「重新生成令牌」后重新扫码（会让所有旧手机失效）。

**审批为什么没有出现在手机上？**
- 审批/问答与桌面端共用同一套应答通道；默认策略 `approvals: auto` 是「桌面端没有活跃客户端时由手机接管」。如果你在电脑旁，请直接在 DSH 里处理；如果你要离开电脑，把 `dsh-remote` 的插件配置 `approvals` 改成 `always`（可选 `auto` / `always` / `never`；例如在 profile 的 `cordis.patch.yml` 给 `dsh-remote` 行加 `config: { approvals: always }`，或在 DSH 的插件设置里修改，之后重载/重启 DSH 生效）。
- 手机端在无法直接回答时会显示只读提示，按提示到电脑处理即可。

**旧插件冲突吗？**
- 原来的「远程控制」（Agents Anywhere）保留共存、互不影响；确认新方案稳定后可在 DSH 插件页把它关掉。

## 安全说明

- 数据只在局域网内传输，HTTP 明文（家庭内网）；如不可接受可在路由器上做隔离。
- 网关默认要求 256-bit 配对令牌（`Authorization: Bearer`），令牌保存在 `C:\Users\Jerry\.dsh\dsh-remote\state.json`；面板可随时重新生成。
- 「手机访问」面板数据路由只监听本机 loopback，不对外网开放。
- 手机端不上传任何数据到第三方；App 只保存配对信息。

## 开发

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 整体架构、组件职责、里程碑、风险 |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | 线协议（Host/手机端唯一契约） |
| [docs/ANDROID-BRIDGE.md](docs/ANDROID-BRIDGE.md) | Web UI ⇄ Android 原生桥 |
| [docs/API_NOTES.md](docs/API_NOTES.md) | 运行版 DSH Host API 契约笔记 |
| [docs/DEV-NOTES.md](docs/DEV-NOTES.md) | 开发环境、热重载、asar 抽取、常用命令 |

常用命令：

```powershell
node tools/asar-extract.mjs list "dsh-hmr/"          # 查运行版 DSH 包
node tools/asar-read.mjs dsh-commands lib/typert.host.js   # 抽一个运行版文件看契约
node tools/scan-asar.mjs "contextPressure"                 # 在运行版客户端 bundle 里搜字段/文案
node tools/mock-gateway.mjs                          # 协议 mock 网关（默认 8787，前端开发用）
node tools/host-selftest.mjs                         # 网关自检（host-gateway 维护）
node tools/cdp-probe.mjs                             # 无头 Chrome 验收移动端 UI（--context-test / --composer-test / --download-pill-test）
node tools/phone-eval.mjs                            # 真机 WebView 调试（先 adb forward 到 webview_devtools_remote）
```

## 更新记录

| 版本 | 内容 |
|---|---|
| 插件 0.2.5 / App 1.7 | 修复两个问题：① 重连提示胶囊里的加载圆圈画成 40dp 大弧、盖住标题栏——`CircularProgressIndicator` 只限制了 `height(14.dp)`，Material3 默认直径仍是 40dp；改为 `size(14.dp)`。② 「手机又连不上」——真机日志确认手机发出的 UDP 广播发现收不到任何回包（`LanDiscovery discover done found=0`，16s 内无法找回电脑），且重连时会逐个探测保存的旧热点 IP（192.168.2.37/.27/.20），网络回调还被 IPv6/路由变化触发无意义重连；现在按当前 IPv4 子网过滤候选地址并优先当前网段，UDP 发现与同网段 TCP 健康扫描（/24、253 个地址并发、命中 `dsh-remote` 才采纳、不写数据）并行兜底，忽略 IPv4 未变的 link-properties 回调，失败退避上限 30s→15s；真机复现「保存地址失效」后 4.3s 自动找回并写回新地址（1.6 旧逻辑 16s 仍失败）；Android 单测 62/62 |
| 插件 0.2.5 / App 1.5 | 适配 DeepSeek Harness 0.3.0-rc.4 升级并全量审计：修复「两个新建文件夹」重复分组（对齐 0.3 桌面语义：注册工作区 + 唯一未分组，不再生成同路径 dir: 兜底组，过滤 side 会话）；修复模型选择器 500（0.3 模型目录改走 `modelController.catalog()`/models namespace）；SSE 不再被 60s socket 超时或事件循环卡顿后补发的 timeout 掐断（SSE socket timeout=0 + 15s 心跳；上传/请求/头/keep-alive 分项预算）；App 1.5 断线自愈（SSE 空闲看门狗 40–45s、指数退避+抖动、网络回调、后台失败后重新发现换 IP、回前台/切网立即重新验证、渲染进程崩溃自愈、同地址换令牌重新扫码生效、回复通知等新预览到达后再弹）；桌面面板同源取数带 cookie 适配 0.3 默认鉴权；列表预览纯文本；新增 workspace-groups / SSE 重连/看门狗 / 模型兼容 / 160s soak 回归 |
| 插件 0.2.4 / App 1.4 | 修复「手机模型选择器里所有会话都变成 GLM」：Host 的 `modelSelection` 投影实际是 `{lastUsed, next}` 包装，网关只认扁平 `{provider, model}` 导致取不到、全部回退默认模型；现在按投影（next ?? lastUsed）/会话日志最后的 request/context 逐会话解析，手机详情与模型选择器显示各自模型（桌面 ds 的会话手机也显示 ds） |
| 插件 0.2.3 / App 1.4 | 修复「agent 新开的会话手机列表读不出来」：Host 的空白位会随活动/运行/预览内容对账清除，列表再按「无预览内容」兜底，agent 创建/接管的会话不再被当成空白会话隐藏；列表预览统一去 Markdown（不再显示 `**` / 表格标记）；host-selftest 预览断言恢复全绿 |
| 插件 0.2.2 / App 1.4 | 电脑 IP 变化不再影响连接：把「配对过的电脑」当作身份，启动/掉线/切换 Wi-Fi 时直接在局域网 UDP 搜索并用配对令牌核对（当前配对优先，其次最近配对过的其它电脑），连上后自动写回新地址；Wi-Fi 切换后立即重连（3s 去抖），收到第一台电脑回复后 600ms 即返回，换 IP 后约 2 秒恢复 |
| 0.2.2 / App 1.3 | 修复「打开 App 一片黑屏、什么也刷不出来」（根因：电脑 DHCP 换了网段，App 仍去连配对时保存的旧地址，WebView 失败后只剩黑屏）：启动/断线时先用保存地址探测、失败后 UDP 自动发现电脑当前地址并写回；确实连不上时显示「连不上电脑」连接页并每 4 秒自动重试，不再黑屏；页面加载后 15 秒仍未渲染/渲染进程崩溃也有整页提示与重试；已连接时每 20 秒健康检查，电脑换地址后自动切换 |
| 0.2.1 / App 1.2 | 修复真机「指令与技能」弹层空白（WebView 把 `vh` 解析为 0）；上下文长条改为按总容量显示、彩色部分等于已用百分比；新增下载开始/进度/完成浮标；回合运行中在消息末尾显示旋转「正在处理…」图标；思考内容默认收起；每轮回复完成推送通知（声音 + 震动，含回复摘要），下载完成通知可点击打开文件 |
| 0.2.0 / App 1.1 | 聊天页顶部实时上下文用量（小圆环 + 百分比，点开看构成）；输入框上方新增「指令与技能」入口（压缩上下文、目标、计划、反馈、插件指令与技能）；斜杠指令结果以系统提示行出现在对话里；协议新增 §2.9–2.11 |
| 0.1.0 / App 1.0 | 首个可用版本：会话列表与实时对话、Markdown/LaTeX 渲染、附件与文件、审批/问答、断线重连、后台通知、扫码配对与局域网发现、桌面「手机访问」面板 |

## 目录

```
plugin/           DSH 插件（Host 网关 + 桌面设置面板 + 移动端 Web 界面）
Android/          Android App 工程
tools/            asar 抽取、协议 mock、自检脚本
docs/             架构/协议/桥/API/开发文档
```
