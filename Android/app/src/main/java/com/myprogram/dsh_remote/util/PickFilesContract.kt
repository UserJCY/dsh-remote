package com.myprogram.dsh_remote.util

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.result.contract.ActivityResultContract

/** 系统文件选择器的输入：MIME 过滤 + 是否多选。 */
data class PickFilesInput(
    val mimeTypes: List<String>,
    val allowMultiple: Boolean = false,
)

/**
 * 基于 ACTION_OPEN_DOCUMENT 的文件选择（Android 5+ 的系统选择器，无需存储权限）。
 * 返回的 content URI 立即由外壳读取上传，不依赖持久授权。
 */
class PickFilesContract : ActivityResultContract<PickFilesInput, List<Uri>>() {

    override fun createIntent(context: Context, input: PickFilesInput): Intent {
        val types = input.mimeTypes.map { it.trim() }.filter { it.isNotEmpty() }.ifEmpty { listOf("*/*") }
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(if (types.size == 1) types.first() else "*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, input.allowMultiple)
        if (types.size > 1) {
            intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
        }
        return intent
    }

    override fun parseResult(resultCode: Int, intent: Intent?): List<Uri> {
        if (resultCode != Activity.RESULT_OK || intent == null) return emptyList()
        val clip = intent.clipData
        if (clip != null && clip.itemCount > 0) {
            return (0 until clip.itemCount).mapNotNull { clip.getItemAt(it)?.uri }
        }
        return listOfNotNull(intent.data)
    }
}
