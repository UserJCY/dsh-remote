package com.myprogram.dsh_remote

import com.myprogram.dsh_remote.data.PreviewPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** 应用内文件预览策略（纯 JVM）。 */
class PreviewPolicyTest {

    private val gateway = "http://192.168.0.133:8765"

    @Test
    fun allowsOnlySameOriginGatewayUrls() {
        assertTrue(PreviewPolicy.isAllowedUrl("http://192.168.0.133:8765/api/v1/files?path=a.pdf", gateway))
        assertTrue(PreviewPolicy.isAllowedUrl("http://192.168.0.133:8765/api/v1/attachments/att_1?token=t", gateway))
        assertFalse(PreviewPolicy.isAllowedUrl("http://192.168.0.134:8765/api/v1/files", gateway))
        assertFalse(PreviewPolicy.isAllowedUrl("https://example.com/a.pdf", gateway))
        assertFalse(PreviewPolicy.isAllowedUrl("file:///sdcard/a.pdf", gateway))
        assertFalse(PreviewPolicy.isAllowedUrl("", gateway))
        assertFalse(PreviewPolicy.isAllowedUrl("not a url", gateway))
    }

    @Test
    fun sanitizesFileNameAgainstPathTraversal() {
        assertEquals("passwd.pdf", PreviewPolicy.sanitizeFileName("../../etc/passwd.pdf"))
        assertEquals("evil.pdf", PreviewPolicy.sanitizeFileName("..\\..\\evil.pdf"))
        assertEquals("a_b_.txt", PreviewPolicy.sanitizeFileName("a:b?.txt"))
        assertEquals("file", PreviewPolicy.sanitizeFileName(null))
    }

    @Test
    fun detectsPdfMagic() {
        val pdf = "%PDF-1.7\n...".toByteArray(Charsets.US_ASCII)
        assertTrue(PreviewPolicy.hasPdfMagic(pdf))
        assertTrue(PreviewPolicy.hasPdfMagic(byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()) + pdf))
        assertFalse(PreviewPolicy.hasPdfMagic("hello".toByteArray()))
        assertFalse(PreviewPolicy.hasPdfMagic(ByteArray(0)))
    }

    @Test
    fun clampsMaxPagesAndWidth() {
        assertEquals(1, PreviewPolicy.clampMaxPages(0))
        assertEquals(20, PreviewPolicy.clampMaxPages(20))
        assertEquals(60, PreviewPolicy.clampMaxPages(999))
        assertEquals(1600, PreviewPolicy.targetRenderWidth(1080))
        assertEquals(320, PreviewPolicy.targetRenderWidth(100))
        assertEquals(800, PreviewPolicy.targetRenderWidth(400))
    }

    @Test
    fun guessesMimeByExtension() {
        assertEquals("application/pdf", PreviewPolicy.guessMime("a.pdf", null))
        assertEquals("text/markdown", PreviewPolicy.guessMime("README.md", null))
        assertEquals("application/vnd.ms-excel", PreviewPolicy.guessMime("a.xls", null))
        assertEquals("application/octet-stream", PreviewPolicy.guessMime("a.unknownext", null))
        assertEquals("image/png", PreviewPolicy.guessMime(null, "image/png"))
    }
}
