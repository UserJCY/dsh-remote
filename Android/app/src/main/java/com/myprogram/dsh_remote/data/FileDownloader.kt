package com.myprogram.dsh_remote.data

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import android.webkit.CookieManager
import androidx.annotation.RequiresApi
import androidx.core.content.FileProvider
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLDecoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

data class DownloadResult(
    val localUri: Uri,
    val displayName: String,
    val bytes: Long,
    val mime: String?,
)

/** 下载超过调用方允许的大小上限。 */
class DownloadTooLargeException(val limitBytes: Long) : Exception("download exceeds $limitBytes bytes")

/** 下载到内存的结果（应用内预览用，不写公共目录）。 */
data class DownloadedBytes(
    val bytes: ByteArray,
    val mime: String?,
    val name: String,
)

private const val TAG = "DshRemoteDownload"

/**
 * 原生下载：带 Authorization 直连网关，流式写入系统「下载」目录。
 * Android 10+ 走 MediaStore.Downloads（无需存储权限），旧系统写公共 Downloads。
 */
object FileDownloader {

    private const val CONNECT_TIMEOUT_MS = 10_000
    private const val READ_TIMEOUT_MS = 60_000

    suspend fun download(
        context: Context,
        url: String,
        suggestedName: String?,
        mimeHint: String?,
        config: PairingConfig?,
        onStart: (String) -> Unit,
        onProgress: (received: Long, total: Long) -> Unit,
    ): DownloadResult = withContext(Dispatchers.IO) {
        val conn = openConnection(url, config)

        try {
            conn.connect()
            val code = conn.responseCode
            if (code == 401) {
                throw GatewayException(GatewayException.Kind.Unauthorized, 401, "download unauthorized")
            }
            if (code !in 200..299) {
                throw GatewayException(GatewayException.Kind.Http, code, "HTTP $code")
            }
            val disposition = conn.getHeaderField("Content-Disposition")
            val name = sanitizeFilename(
                suggestedName?.takeIf { it.isNotBlank() }
                    ?: filenameFromDisposition(disposition)
                    ?: filenameFromUrl(url),
            )
            val mime = mimeHint?.takeIf { it.isNotBlank() }
                ?: conn.contentType?.substringBefore(';')?.trim()
            val total = conn.contentLengthLong
            Log.i(TAG, "download ${conn.responseCode} name=$name mime=$mime total=$total")
            onStart(name)

            val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                writeViaMediaStore(context, conn, name, mime, total, onProgress)
            } else {
                writeLegacy(context, conn, name, mime, total, onProgress)
            }
            result
        } finally {
            conn.disconnect()
        }
    }

    // ---- 应用内预览：下载到内存/缓存（不写公共目录） ----

    /** 下载到内存，超过 [maxBytes] 抛 [DownloadTooLargeException]。 */
    suspend fun downloadBytes(
        url: String,
        suggestedName: String?,
        mimeHint: String?,
        config: PairingConfig?,
        maxBytes: Long,
        onProgress: (received: Long, total: Long) -> Unit = { _, _ -> },
    ): DownloadedBytes = withContext(Dispatchers.IO) {
        val conn = openConnection(url, config)
        try {
            conn.connect()
            val code = conn.responseCode
            if (code == 401) {
                throw GatewayException(GatewayException.Kind.Unauthorized, 401, "preview unauthorized")
            }
            if (code !in 200..299) {
                throw GatewayException(GatewayException.Kind.Http, code, "HTTP $code")
            }
            val length = conn.contentLengthLong
            if (length > maxBytes) throw DownloadTooLargeException(maxBytes)
            val disposition = conn.getHeaderField("Content-Disposition")
            val name = sanitizeFilename(
                suggestedName?.takeIf { it.isNotBlank() }
                    ?: filenameFromDisposition(disposition)
                    ?: filenameFromUrl(url),
            )
            val mime = mimeHint?.takeIf { it.isNotBlank() }
                ?: conn.contentType?.substringBefore(';')?.trim()
            val output = java.io.ByteArrayOutputStream(
                if (length in 1..maxBytes) length.toInt() else 64 * 1024,
            )
            var received = 0L
            conn.inputStream.use { source ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = source.read(buffer)
                    if (read < 0) break
                    received += read
                    if (received > maxBytes) throw DownloadTooLargeException(maxBytes)
                    output.write(buffer, 0, read)
                }
            }
            onProgress(received, received)
            Log.i(TAG, "downloadBytes $code name=$name mime=$mime bytes=$received limit=$maxBytes")
            DownloadedBytes(output.toByteArray(), mime, name)
        } finally {
            conn.disconnect()
        }
    }

    /**
     * 下载到 `cacheDir/preview/`（应用内「用其他应用打开」用），
     * 每次调用前清理旧的预览缓存，避免堆积。
     */
    suspend fun downloadToPreviewCache(
        context: Context,
        url: String,
        suggestedName: String?,
        mimeHint: String?,
        config: PairingConfig?,
        maxBytes: Long = PreviewPolicy.MAX_BYTES,
    ): File = withContext(Dispatchers.IO) {
        val downloaded = downloadBytes(
            url = url,
            suggestedName = suggestedName,
            mimeHint = mimeHint,
            config = config,
            maxBytes = maxBytes,
        )
        val dir = File(context.cacheDir, "preview")
        if (dir.exists()) {
            dir.listFiles()?.forEach { old -> runCatching { old.delete() } }
        }
        if (!dir.exists() && !dir.mkdirs()) {
            throw GatewayException(GatewayException.Kind.BadResponse, message = "无法创建预览缓存目录")
        }
        val file = File(dir, sanitizeFilename(downloaded.name))
        if (file.exists()) file.delete()
        file.writeBytes(downloaded.bytes)
        Log.i(TAG, "preview cache ${file.name} ${downloaded.bytes.size}B")
        file
    }

    // ---- Android 10+ ----

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun writeViaMediaStore(
        context: Context,
        conn: HttpURLConnection,
        requestedName: String,
        mime: String?,
        total: Long,
        onProgress: (Long, Long) -> Unit,
    ): DownloadResult {
        val resolver = context.contentResolver
        val displayName = uniqueMediaStoreName(context, requestedName)
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, displayName)
            put(MediaStore.Downloads.MIME_TYPE, mime ?: "application/octet-stream")
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw GatewayException(GatewayException.Kind.BadResponse, message = "无法创建下载文件")
        var succeeded = false
        try {
            var received = 0L
            resolver.openOutputStream(uri)?.use { sink ->
                conn.inputStream.use { source ->
                    received = copyWithProgress(source, sink, total, onProgress)
                }
            } ?: throw IOException("无法写入下载目录")
            val finish = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            resolver.update(uri, finish, null, null)
            succeeded = true
            return DownloadResult(uri, displayName, received, mime)
        } finally {
            if (!succeeded) {
                runCatching { resolver.delete(uri, null, null) }
            }
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun uniqueMediaStoreName(context: Context, requested: String): String {
        val resolver = context.contentResolver
        val base = requested.substringBeforeLast('.', requested)
        val ext = requested.substringAfterLast('.', "")
        var candidate = requested
        var index = 1
        while (index < 100) {
            val exists = runCatching {
                resolver.query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    arrayOf(MediaStore.Downloads._ID),
                    "${MediaStore.Downloads.DISPLAY_NAME} = ? AND ${MediaStore.Downloads.RELATIVE_PATH} = ?",
                    arrayOf(candidate, "${Environment.DIRECTORY_DOWNLOADS}/"),
                    null,
                )?.use { it.count > 0 } ?: false
            }.getOrDefault(false)
            if (!exists) return candidate
            candidate = if (ext.isEmpty()) "$base ($index)" else "$base ($index).$ext"
            index++
        }
        return requested
    }

    // ---- Android 8 / 9 ----

    private fun writeLegacy(
        context: Context,
        conn: HttpURLConnection,
        requestedName: String,
        mime: String?,
        total: Long,
        onProgress: (Long, Long) -> Unit,
    ): DownloadResult {
        val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        if (!dir.exists() && !dir.mkdirs()) {
            throw GatewayException(GatewayException.Kind.BadResponse, message = "无法访问下载目录")
        }
        val target = uniqueFile(dir, requestedName)
        var succeeded = false
        try {
            var received = 0L
            target.outputStream().use { sink ->
                conn.inputStream.use { source ->
                    received = copyWithProgress(source, sink, total, onProgress)
                }
            }
            succeeded = true
            MediaScannerConnection.scanFile(context, arrayOf(target.absolutePath), arrayOf(mime)) { _, _ -> }
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", target)
            return DownloadResult(uri, target.name, received, mime)
        } finally {
            if (!succeeded) runCatching { target.delete() }
        }
    }

    private fun uniqueFile(dir: File, requested: String): File {
        var candidate = File(dir, requested)
        if (!candidate.exists()) return candidate
        val base = requested.substringBeforeLast('.', requested)
        val ext = requested.substringAfterLast('.', "")
        var index = 1
        while (candidate.exists() && index < 100) {
            candidate = if (ext.isEmpty()) File(dir, "$base ($index)") else File(dir, "$base ($index).$ext")
            index++
        }
        return candidate
    }

    private fun copyWithProgress(
        source: java.io.InputStream,
        sink: java.io.OutputStream,
        total: Long,
        onProgress: (Long, Long) -> Unit,
    ): Long {
        val buffer = ByteArray(64 * 1024)
        var received = 0L
        var lastReport = 0L
        var lastTime = 0L
        while (true) {
            val read = source.read(buffer)
            if (read < 0) break
            sink.write(buffer, 0, read)
            received += read
            val now = System.currentTimeMillis()
            if (now - lastTime >= 300 || received - lastReport >= 512 * 1024) {
                lastTime = now
                lastReport = received
                onProgress(received, total)
            }
        }
        onProgress(received, if (total > 0) total else received)
        return received
    }

    // ---- data: URL（WebView 内部 blob/data 下载兜底） ----

    /**
     * 保存 data: URL（WebView 内部触发的 blob 下载会先由注入脚本转成 data URL）。
     * 走与 HTTP 下载相同的系统「下载」目录，失败抛出 GatewayException。
     */
    suspend fun saveDataUrl(
        context: Context,
        dataUrl: String,
        suggestedName: String?,
        mimeHint: String?,
        onStart: (String) -> Unit,
        onProgress: (received: Long, total: Long) -> Unit,
    ): DownloadResult = withContext(Dispatchers.IO) {
        val parsed = DataUrl.parse(dataUrl)
            ?: throw GatewayException(GatewayException.Kind.BadResponse, message = "invalid data url")
        val mime = mimeHint?.takeIf { it.isNotBlank() }
            ?: parsed.mime?.takeIf { it.isNotBlank() }
            ?: "application/octet-stream"
        val name = sanitizeFilename(
            suggestedName?.takeIf { it.isNotBlank() }
                ?: defaultNameForMime(mime),
        )
        Log.i(TAG, "saveDataUrl name=$name mime=$mime bytes=${parsed.bytes.size}")
        onStart(name)
        onProgress(0, parsed.bytes.size.toLong())
        val result = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            writeBytesViaMediaStore(context, parsed.bytes, name, mime)
        } else {
            writeBytesLegacy(context, parsed.bytes, name, mime)
        }
        onProgress(result.bytes, result.bytes)
        result
    }

    private fun defaultNameForMime(mime: String): String {
        val clean = mime.substringBefore(';').trim().lowercase()
        return when (clean) {
            "image/png" -> "image.png"
            "image/jpeg" -> "image.jpg"
            "image/webp" -> "image.webp"
            "image/gif" -> "image.gif"
            "application/pdf" -> "document.pdf"
            "application/zip" -> "download.zip"
            "application/json" -> "download.json"
            "text/plain" -> "download.txt"
            else -> "download"
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun writeBytesViaMediaStore(
        context: Context,
        bytes: ByteArray,
        requestedName: String,
        mime: String?,
    ): DownloadResult {
        val resolver = context.contentResolver
        val displayName = uniqueMediaStoreName(context, requestedName)
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, displayName)
            put(MediaStore.Downloads.MIME_TYPE, mime ?: "application/octet-stream")
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw GatewayException(GatewayException.Kind.BadResponse, message = "无法创建下载文件")
        var succeeded = false
        try {
            resolver.openOutputStream(uri)?.use { it.write(bytes) }
                ?: throw IOException("无法写入下载目录")
            val finish = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            resolver.update(uri, finish, null, null)
            succeeded = true
            return DownloadResult(uri, displayName, bytes.size.toLong(), mime)
        } finally {
            if (!succeeded) runCatching { resolver.delete(uri, null, null) }
        }
    }

    private fun writeBytesLegacy(
        context: Context,
        bytes: ByteArray,
        requestedName: String,
        mime: String?,
    ): DownloadResult {
        val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        if (!dir.exists() && !dir.mkdirs()) {
            throw GatewayException(GatewayException.Kind.BadResponse, message = "无法访问下载目录")
        }
        val target = uniqueFile(dir, requestedName)
        var succeeded = false
        try {
            target.outputStream().use { it.write(bytes) }
            succeeded = true
            MediaScannerConnection.scanFile(context, arrayOf(target.absolutePath), arrayOf(mime)) { _, _ -> }
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", target)
            return DownloadResult(uri, target.name, bytes.size.toLong(), mime)
        } finally {
            if (!succeeded) runCatching { target.delete() }
        }
    }

    // ---- 工具 ----

    /** 统一的鉴权连接构造（HTTP 下载 / 预览内存下载共用）。 */
    private fun openConnection(url: String, config: PairingConfig?): HttpURLConnection {
        return try {
            (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                useCaches = false
                setRequestProperty("Accept", "*/*")
                setRequestProperty("User-Agent", "DshRemote-Android")
                if (config != null) GatewayApi.applyHeaders(this, config)
                CookieManager.getInstance().getCookie(url)?.let { setRequestProperty("Cookie", it) }
            }
        } catch (e: IOException) {
            throw GatewayException(GatewayException.Kind.Unreachable, message = e.message)
        }
    }


    fun sanitizeFilename(raw: String?): String {
        var name = (raw ?: "").trim()
            .replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1f]"), "_")
            .trim('.', ' ')
        if (name.isEmpty()) name = "download"
        if (name.length > 120) {
            val ext = name.substringAfterLast('.', "")
            name = if (ext.isEmpty() || ext.length > 8) {
                name.take(120)
            } else {
                name.take(120 - ext.length - 1) + "." + ext
            }
        }
        return name
    }

    private fun filenameFromDisposition(disposition: String?): String? {
        if (disposition.isNullOrBlank()) return null
        val star = Regex("filename\\*\\s*=\\s*UTF-8''([^;\\n]+)", RegexOption.IGNORE_CASE)
            .find(disposition)?.groupValues?.getOrNull(1)
        if (!star.isNullOrBlank()) {
            return runCatching { URLDecoder.decode(star.trim(), "UTF-8") }.getOrNull()
        }
        val plain = Regex("filename\\s*=\\s*\"?([^\";\\n]+)\"?", RegexOption.IGNORE_CASE)
            .find(disposition)?.groupValues?.getOrNull(1)
        return plain?.trim()?.takeIf { it.isNotEmpty() }
    }

    private fun filenameFromUrl(url: String): String? {
        val path = runCatching { URL(url).path }.getOrNull().orEmpty()
        val last = path.substringAfterLast('/').takeIf { it.isNotBlank() } ?: return null
        return runCatching { URLDecoder.decode(last, "UTF-8") }.getOrDefault(last)
    }

    /** 只读展示用：从下载 URL 猜测扩展名对应的 MIME。 */
    fun guessMime(filename: String): String = when (filename.substringAfterLast('.', "").lowercase()) {
        "apk" -> "application/vnd.android.package-archive"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "gif" -> "image/gif"
        "pdf" -> "application/pdf"
        "zip" -> "application/zip"
        "json" -> "application/json"
        "txt", "md" -> "text/plain"
        else -> "application/octet-stream"
    }

    /** 下载事件的可选 JSON 序列化辅助。 */
    fun resultJson(result: DownloadResult): JSONObject = JSONObject().apply {
        put("filename", result.displayName)
        put("localUri", result.localUri.toString())
        put("bytes", result.bytes)
        if (result.mime != null) put("mime", result.mime)
    }
}
