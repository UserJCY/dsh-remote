package com.myprogram.dsh_remote

import com.myprogram.dsh_remote.data.WebNavAction
import com.myprogram.dsh_remote.data.WebNavPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** WebView 导航安全网策略（纯 JVM）。 */
class WebNavPolicyTest {

    private val gateway = "http://192.168.0.133:8765"

    private fun action(url: String): WebNavAction =
        WebNavPolicy.classify(url, gateway).action

    @Test
    fun allowsOnlyAppShellPaths() {
        assertEquals(WebNavAction.ALLOW_SHELL, action("http://192.168.0.133:8765/m/"))
        assertEquals(WebNavAction.ALLOW_SHELL, action("http://192.168.0.133:8765/m"))
        assertEquals(WebNavAction.ALLOW_SHELL, action("http://192.168.0.133:8765/m/index.html"))
        assertEquals(WebNavAction.ALLOW_SHELL, action("http://192.168.0.133:8765/m/?token=abc"))
        assertEquals(WebNavAction.ALLOW_SHELL, action("http://192.168.0.133:8765/m/#/session/s_1"))
    }

    @Test
    fun blocksSameOriginNonShellPaths() {
        assertEquals(WebNavAction.BLOCK_RESOURCE, action("http://192.168.0.133:8765/m/docs/VERIFICATION.md"))
        assertEquals(WebNavAction.BLOCK_RESOURCE, action("http://192.168.0.133:8765/m/some/route"))
        assertEquals(WebNavAction.BLOCK_RESOURCE, action("http://192.168.0.133:8765/api/v1/sessions"))
        assertEquals(WebNavAction.BLOCK_RESOURCE, action("http://192.168.0.133:8765/dsh-remote/index.html"))
        assertEquals(WebNavAction.BLOCK_RESOURCE, action("http://192.168.0.133:8765/"))
    }

    @Test
    fun treatsKnownPathsAsDownloads() {
        assertEquals(
            WebNavAction.DOWNLOAD,
            action("http://192.168.0.133:8765/api/v1/files?sessionId=s_1&path=docs%2Fa.md&token=t"),
        )
        assertEquals(
            WebNavAction.DOWNLOAD,
            action("http://192.168.0.133:8765/api/v1/attachments/att_1?token=t"),
        )
        assertEquals(
            WebNavAction.DOWNLOAD,
            action("http://192.168.0.133:8765/api/v1/files"),
        )
    }

    @Test
    fun sendsDifferentOriginToExternal() {
        assertEquals(WebNavAction.EXTERNAL, action("https://example.com/x"))
        assertEquals(WebNavAction.EXTERNAL, action("http://192.168.0.134:8765/m/"))
        assertEquals(WebNavAction.EXTERNAL, action("http://192.168.0.133:8766/m/"))
        assertEquals(WebNavAction.EXTERNAL, action("https://192.168.0.133:8765/m/"))
        assertEquals(WebNavAction.EXTERNAL, action("mailto:someone@example.com"))
        assertEquals(WebNavAction.EXTERNAL, action("tel:10086"))
    }

    @Test
    fun blocksLocalSchemesAndMalformedUrls() {
        assertEquals(WebNavAction.BLOCK_OTHER, action("file:///sdcard/secret.txt"))
        assertEquals(WebNavAction.BLOCK_OTHER, action("blob:http://192.168.0.133:8765/abc"))
        assertEquals(WebNavAction.BLOCK_OTHER, action("data:text/plain,hello"))
        assertEquals(WebNavAction.BLOCK_OTHER, action("javascript:alert(1)"))
        assertEquals(WebNavAction.BLOCK_OTHER, action("not a url"))
    }

    @Test
    fun hostAndSchemeMatchingIsCaseInsensitive() {
        assertEquals(WebNavAction.ALLOW_SHELL, action("HTTP://192.168.0.133:8765/m/"))
        assertEquals(WebNavAction.EXTERNAL, action("https://Example.COM/x"))
    }

    @Test
    fun suggestsFilenamesFromQueryAndPath() {
        assertEquals(
            "VERIFICATION.md",
            WebNavPolicy.suggestFilename(
                "http://192.168.0.133:8765/api/v1/files?sessionId=s_1&path=docs%2FVERIFICATION.md&token=t",
            ),
        )
        assertEquals(
            "报告.pdf",
            WebNavPolicy.suggestFilename("http://host/api/v1/files?name=%E6%8A%A5%E5%91%8A.pdf"),
        )
        assertNull(WebNavPolicy.suggestFilename("http://host/api/v1/attachments/att_1?token=t"))
        assertEquals(
            "app-debug.apk",
            WebNavPolicy.suggestFilename("http://host/api/v1/files?path=Android%2Fapp-debug.apk"),
        )
    }

    @Test
    fun sanitizeFilenameRemovesUnsafeChars() {
        assertEquals("a_b_.txt", WebNavPolicy.sanitizeFilename("a:b?.txt"))
        assertEquals("download", WebNavPolicy.sanitizeFilename("  "))
        assertEquals("download", WebNavPolicy.sanitizeFilename("../.."))
    }

    @Test
    fun shellAndDownloadPathHelpers() {
        assertEquals(true, WebNavPolicy.isShellPath("/m/"))
        assertEquals(false, WebNavPolicy.isShellPath("/m/extra"))
        assertEquals(true, WebNavPolicy.isDownloadPath("/api/v1/files"))
        assertEquals(true, WebNavPolicy.isDownloadPath("/api/v1/files/abc"))
        assertEquals(false, WebNavPolicy.isDownloadPath("/api/v1/filesevil"))
        assertEquals(false, WebNavPolicy.isDownloadPath("/m/"))
    }
}
