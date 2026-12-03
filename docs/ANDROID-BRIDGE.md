# DSH 远程 — Android 原生桥契约（v1，最终）

> 移动端 Web UI 与 Android 外壳之间的 JS↔原生接口。前端必须做「无桥降级」，保证在桌面浏览器里也能开发/使用。
> 约定：异步方法都带 `requestId`（字符串，前端生成，用于并发/取消）；回调统一走 `window.DshRemoteNative.emit(type, payloadJson)`；所有 payload 一律 JSON 字符串，且都包含 `requestId`（深链类事件除外）。

## 1. 注入对象

- `window.DshRemote`：原生方法（浏览器里不存在）。
- 原生 → JS 事件入口（由 Web UI 启动时定义）：
  ```js
  window.DshRemoteNative = {
    emit(type, payloadJson) {
      let payload = {}
      try { payload = JSON.parse(payloadJson || '{}') } catch {}
      window.dispatchEvent(new CustomEvent('dsh-native', { detail: { type, payload } }))
    }
  }
  ```
  外壳负责：页面未定义该对象时忽略事件；页面每次加载完成后重发一次必要的当前状态（可用 `getEnvironment()` 让 Web 主动拉）。

事件 `type` 与方法名一致：`scanPairing` / `pickAndUpload` / `download` / `startNotificationWatch` / `stopNotificationWatch`；另有两个非请求事件：`openSession`（通知点击深链）、`notice`（可选：令牌失效等原生侧提示）。

## 2. 同步方法（返回字符串）

| 方法 | 返回 |
|---|---|
| `getEnvironment()` | JSON：`{"app":"android","platform":"android","appVersion":"1.0.0","sdkInt":34,"deviceName":"Pixel 9","deviceId":"uuid","baseUrl":"http://192.168.1.5:8765","paired":true,"dark":false,"notifications":true}` |
| `getPairing()` | JSON：`{"baseUrl":"…","token":"…","deviceId":"…","deviceName":"…"}`；未配对返回 `""` |
| `isNotificationWatchRunning()` | 布尔字符串 `"true"` / `"false"` |

无桥时前端自造 `{app:"web",platform:"web",paired:false}`。

## 3. 异步方法

### 3.1 `scanPairing(requestId)` → 事件 `scanPairing`
打开扫码页。成功时原生解析配对码 → 保存 `{baseUrl, token, deviceId, deviceName}` → `GET {baseUrl}/api/v1/server` 校验 → 加载 `<baseUrl>/m/?token=<token>`。
```json
// 成功
{ "requestId":"r1", "ok":true, "payload":"dshremote://pair?v=1&u=http%3A%2F%2F192.168.1.5%3A8765&t=<token>&n=JERRY-PC",
  "url":"http://192.168.1.5:8765", "token":"<token>", "hostName":"JERRY-PC" }
// 失败
{ "requestId":"r1", "ok":false, "error":"cancelled" }
{ "requestId":"r1", "ok":false, "error":"camera_unavailable", "message":"…" }
{ "requestId":"r1", "ok":false, "error":"invalid_code", "message":"不是 DSH 远程的配对码" }
{ "requestId":"r1", "ok":false, "error":"connect_failed", "message":"无法连接…" }
```

### 3.2 `pickAndUpload(requestId, optionsJson)` → 事件 `pickAndUpload`
```json
// options
{ "baseUrl":"http://192.168.1.5:8765", "token":"<token>",
  "kind":"image",              // image | file | auto
  "source":"any",              // camera | gallery | any
  "multiple":true, "maxCount":9,
  "accept":["image/*"],        // kind=file 时生效，可空
  "maxBytes":20971520 }
// progress（选完开始上传后，每个文件至少 0% 与 100%）
{ "requestId":"r2", "ok":true, "phase":"picked", "count":2 }
{ "requestId":"r2", "ok":true, "phase":"upload", "index":0, "total":2, "percent":100 }
// 完成：attachments 为 /api/v1/uploads 返回的 attachment 对象（见 PROTOCOL §4.1）
{ "requestId":"r2", "ok":true, "phase":"done", "attachments":[ {"id":"att_1","kind":"image","name":"IMG_0001.jpg","mime":"image/jpeg","size":348921,"width":3024,"height":4032,"url":"/api/v1/attachments/att_1?token=…"} ] }
// 失败/取消
{ "requestId":"r2", "ok":false, "phase":"error", "error":"cancelled" }
{ "requestId":"r2", "ok":false, "phase":"error", "error":"permission_denied" }
{ "requestId":"r2", "ok":false, "phase":"error", "error":"too_large", "message":"超过 20MB" }
{ "requestId":"r2", "ok":false, "phase":"error", "error":"upload_failed", "status":413, "message":"…" }
```
上传协议：`POST {baseUrl}/api/v1/uploads?name=<urlenc>&kind=image|file&mediaType=<mime>`，`Authorization: Bearer <token>`，body 原始字节；逐文件上传。部分成功时 `ok:false` 但附带 `attachments` 里已成功的数组，前端可只采用这些。

### 3.3 `download(requestId, optionsJson)` → 事件 `download`
保存到系统下载目录（Android 10+ 用 MediaStore.Downloads；旧版本写公共 Downloads）。
```json
// options（url 由前端用 new URL(url, baseUrl).href 拼成绝对地址）
{ "url":"http://192.168.1.5:8765/api/v1/files?sessionId=s_1&path=...&token=…",
  "filename":"app-debug.apk", "mime":"application/vnd.android.package-archive" }
// progress：phase=picked 后开始下载，然后多次 progress，最后 done
{ "requestId":"r3", "ok":true, "phase":"start", "filename":"app-debug.apk" }
{ "requestId":"r3", "ok":true, "phase":"progress", "received":1048576, "total":8123456 }
{ "requestId":"r3", "ok":true, "phase":"done", "filename":"app-debug.apk", "localUri":"content://downloads/…", "bytes":8123456 }
{ "requestId":"r3", "ok":false, "phase":"error", "error":"network", "message":"…" }
```
原生下载必须带 `Authorization: Bearer <token>`（或直接用 url 内的 token 参数）。

### 3.4 `startNotificationWatch(requestId)` / `stopNotificationWatch(requestId)` → 事件同名
使用当前保存的配对与通知开关；启动前台服务（常驻通知，内容「DSH 远程 · 已连接 <hostName>」）+ 独立 SSE。
```json
{ "requestId":"r4", "ok":true, "phase":"done", "running":true }
{ "requestId":"r4", "ok":false, "phase":"error", "error":"permission_denied", "message":"通知权限未开启" }
{ "requestId":"r4", "ok":false, "phase":"error", "error":"not_paired" }
```
SSE：`GET {baseUrl}/api/v1/events?token=<token>`，头 `Authorization: Bearer <token>`；解析 `event:` / `data:` 行。通知规则：
- `turn` 且 `state=="ended"`：仅 App 不在前台时通知「回合完成」；
- `approval` / `question`：无论前后台都通知（需要用户处理）；
- 同会话同类通知合并（notification tag/sessionId）；
- 点击通知打开 App 并跳该会话（若 WebView 已加载发 `openSession` 事件，否则带 intent extra 等页面加载后发）。
- 断线指数退避（1s→2s→4s→8s 上限），网络恢复自动重连；凭据失效（401）→ 发 `notice` 事件并提示重新配对，停止重试。

### 3.5 `openSession`（原生 → JS，非请求事件）
```json
{ "sessionId": "s_1" }
```
前端切到该会话（等价路由 `/m/#/session/s_1`）。

### 3.6 可选方法
| 方法 | 参数 | 说明 |
|---|---|---|
| `openUrl(requestId, optionsJson)` | `{"url":"https://…"}` | 外部链接用系统浏览器打开；事件名 `openUrl` |
| `toast(requestId, optionsJson)` | `{"text":"已下载"}` | 轻提示；事件 `toast` |
| `openPairing(requestId)` | — | 回到原生配对页（Web 端「重新配对」）；事件 `openPairing` |

### 3.7 外壳内部方法（web 端可选调用、非契约）
| 方法 | 参数 | 说明 |
|---|---|---|
| `saveDataUrl(requestId, optionsJson)` | `{"dataUrl":"data:…","filename":"x.txt"}` | blob 下载兜底：WebView `DownloadListener` 收到 blob 时注入 `fetch(blob)→FileReader→dataURL`，经此方法写入系统下载目录并通知。事件名 `download`，phase/字段同 3.3。 |
| `renderPdf(requestId, optionsJson)` | `{"url":"…","name":"x.pdf","maxPages":20}` | PDF 应用内预览：下载（带 token，≤40MB）→ PDF 魔数校验 → `PdfRenderer` 逐页渲染（宽 min(屏幕×2,1600)px、JPEG q80、最多 maxPages 页）。事件 `renderPdf`：`start`、`progress{page}`、`done{pages:[dataURL…],count,truncated,name}`、`error{error,message}`；错误码 `invalid_request|download_failed|too_large|render_failed`。 |
| `openFile(requestId, optionsJson)` | `{"url":"…","name":"x.docx","mime":"…"}` | 用系统应用预览：下载到 `cacheDir/preview/<safe-name>`（每次清旧缓存）→ FileProvider + `ACTION_VIEW`/chooser + 读权限。事件 `openFile`：`done{name,mime,handlers}` 或 `error{no_handler|download_failed|invalid_request|not_paired}`。 |

网页侧封装见 `plugin/mobile/js/bridge.js`（`hasPdfRenderer/renderPdf`、`hasOpenFile/openFile`），无桥时自动降级为信息卡 + 下载。

## 4. 前端降级（无桥）

| 能力 | 有桥 | 无桥（浏览器） |
|---|---|---|
| 配对 | `scanPairing` | 手动输入地址+令牌，存 localStorage |
| 上传 | `pickAndUpload` | `<input type=file>` + fetch 原始字节上传 |
| 下载 | `download` | `<a download>` |
| 通知 | `startNotificationWatch` | 不提供 |
| 深链 | `openSession` 事件 | 不支持 |

## 5. 外壳实现约束

- WebView：JS/DOM Storage 开启；`mediaPlaybackRequiresUserGesture=false`；`mixedContentMode=NEVER_ALLOW`；`allowFileAccess=false`；`allowContentAccess=false`；仅注入 `DshRemote`；`onShowFileChooser` 返回 false（上传走原生桥）。
- 深色：`WebSettingsCompat.setAlgorithmicDarkeningAllowed(true)` 或随系统；页面用 `prefers-color-scheme` 自适应。
- 返回键：`canGoBack()` 优先，否则退出。
- 明文 HTTP：`usesCleartextTraffic=true`（只用来访问局域网网关）；不加载任意外部页面，外链走 `openUrl`/系统浏览器。
- WebView 导航策略（`WebNavPolicy`，`shouldOverrideUrlLoading` 两个 overload）：只放行同源 `/m`、`/m/`、`/m/index.html` 的整页导航；同源资源路径（`/m/<其它>`、`/api/v1/*`、`/dsh-remote/*`）阻止整页导航，其中 `/api/v1/files`、`/api/v1/attachments` 转原生下载；非网关源 http(s)/`mailto:`/`tel:`/`intent:` 交 `ACTION_VIEW`；`file:`/`blob:`/`data:` 拒绝（blob 走 3.7 兜底）。日志 `DshRemoteWeb: blocked navigation <url> (resource|external|other)`，URL 去 query/fragment 防 token 泄露。此策略是「网页内链接误导航导致 SPA fallback 回列表」的兜底。
- 权限：`INTERNET`、`ACCESS_NETWORK_STATE`、`CAMERA`、`POST_NOTIFICATIONS`(33+)、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_DATA_SYNC`(34+)。
- 通知渠道：`remote`（默认/普通，可静音）+ `connection`（常驻低优先级）。
- 安全：token 存应用私有 DataStore，不写日志；事件 payload 用 JSON 生成器序列化，不手拼。
