package com.myprogram.dsh_remote.notification

/**
 * 「回复完成」通知的预览选择规则（纯 JVM，便于单元测试）。
 *
 * 网关 `sessions` 快照里的 `lastPreview` 可能是用户刚发的消息（`lastRole=user`）、
 * 也可能是 assistant 的回复；只有后者才适合当作「回复内容」展示。
 */
object TurnNoticePolicy {

    /** 通知折叠态正文的最大字符数（超出截断并加省略号）。 */
    const val SHORT_PREVIEW_CHARS = 120

    /**
     * 归一化预览：只接受 assistant 的预览（或缺省角色的旧网关数据）。
     *
     * @param role 网关 `lastRole`（如 `assistant` / `user`）；为空表示旧网关，直接兼容
     * @param preview 网关 `lastPreview`
     * @returns 可展示的预览文本；不可展示或为空时返回 null
     */
    fun normalizePreview(role: String?, preview: String?): String? {
        val text = preview?.trim().orEmpty()
        if (text.isEmpty()) return null
        val normalizedRole = role?.trim()?.lowercase().orEmpty()
        if (normalizedRole.isNotEmpty() && normalizedRole != "assistant") return null
        return text
    }

    /** 通知折叠态正文：预览 ≤120 字（超长截断加「…」）；没有预览时回退到原因文案。 */
    fun shortText(preview: String?, reasonText: String): String {
        val text = preview?.trim().orEmpty()
        if (text.isEmpty()) return reasonText
        return if (text.length <= SHORT_PREVIEW_CHARS) {
            text
        } else {
            text.take(SHORT_PREVIEW_CHARS) + "…"
        }
    }
}
