package com.myprogram.dsh_remote.data

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import android.util.Base64
import android.util.Log
import java.io.ByteArrayOutputStream
import java.io.File

/** PDF 渲染结果：每页一个 JPEG data URL。 */
data class PdfRenderResult(
    val pages: List<String>,
    val count: Int,
    val truncated: Boolean,
)

/**
 * 用系统 PdfRenderer 把 PDF 渲染成 JPEG data URL 列表（应用内预览，不写公共目录）。
 *
 * 内存控制：逐页渲染、渲染完立即回收 Bitmap；宽度按屏幕宽*2（最多 1600px），JPEG quality 80。
 */
object PdfPreviewRenderer {

    private const val TAG = "DshRemotePdf"
    private const val JPEG_QUALITY = 80

    /**
     * @param targetWidth 渲染宽度（px）
     * @param maxPages 最多渲染页数；实际页数超过时 [PdfRenderResult.truncated] 为 true
     * @param onPage 每完成一页回调（1-based 页码）
     */
    fun render(
        context: Context,
        bytes: ByteArray,
        maxPages: Int,
        targetWidth: Int,
        onPage: (Int) -> Unit = {},
    ): PdfRenderResult {
        require(bytes.isNotEmpty()) { "empty pdf" }
        val temp = File.createTempFile("dsh-preview-", ".pdf", context.cacheDir)
        try {
            temp.writeBytes(bytes)
            ParcelFileDescriptor.open(temp, ParcelFileDescriptor.MODE_READ_ONLY).use { pfd ->
                val renderer = PdfRenderer(pfd)
                try {
                    val total = renderer.pageCount
                    if (total <= 0) return PdfRenderResult(emptyList(), 0, false)
                    val count = minOf(total, maxPages.coerceAtLeast(1))
                    val width = targetWidth.coerceIn(320, PreviewPolicy.MAX_RENDER_WIDTH)
                    val pages = ArrayList<String>(count)
                    for (index in 0 until count) {
                        val page = renderer.openPage(index)
                        try {
                            val scale = width.toFloat() / page.width.toFloat()
                            val height = (page.height * scale).toInt().coerceAtLeast(1)
                            val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                            try {
                                // PDF 页面本身透明，先涂白，避免 JPEG 出现黑底
                                bitmap.eraseColor(Color.WHITE)
                                page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                                val output = ByteArrayOutputStream()
                                bitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, output)
                                val base64 = Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
                                pages.add("data:image/jpeg;base64,$base64")
                            } finally {
                                bitmap.recycle()
                            }
                        } finally {
                            page.close()
                        }
                        onPage(index + 1)
                    }
                    Log.i(
                        TAG,
                        "rendered pages=$count/$total width=$width truncated=${total > count}",
                    )
                    return PdfRenderResult(pages, count, total > count)
                } finally {
                    renderer.close()
                }
            }
        } finally {
            runCatching { temp.delete() }
        }
    }
}
