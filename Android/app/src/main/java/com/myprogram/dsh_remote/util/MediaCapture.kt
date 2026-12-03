package com.myprogram.dsh_remote.util

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.MediaStore
import androidx.core.content.FileProvider
import java.io.File

/** 拍照：FileProvider 临时文件 + 系统相机。 */
object MediaCapture {

    private const val MAX_AGE_MS = 24L * 60 * 60 * 1000

    fun createCameraOutput(context: Context): Uri {
        val dir = File(context.cacheDir, "camera").apply { mkdirs() }
        cleanup(dir)
        val file = File(dir, "photo_${System.currentTimeMillis()}.jpg")
        return FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    }

    fun cameraIntent(uri: Uri): Intent =
        Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
            putExtra(MediaStore.EXTRA_OUTPUT, uri)
            addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }

    private fun cleanup(dir: File) {
        val cutoff = System.currentTimeMillis() - MAX_AGE_MS
        runCatching {
            dir.listFiles()?.forEach { file ->
                if (file.lastModified() < cutoff) file.delete()
            }
        }
    }
}
