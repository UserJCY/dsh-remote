package com.myprogram.dsh_remote

import com.myprogram.dsh_remote.data.DataUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** data: URL 解析（WebView blob 下载兜底）。 */
class DataUrlTest {

    @Test
    fun parsesBase64Payload() {
        val parsed = DataUrl.parse("data:text/plain;base64,SGVsbG8=")
        assertEquals("text/plain", parsed?.mime)
        assertEquals("Hello", parsed?.bytes?.toString(Charsets.UTF_8))
    }

    @Test
    fun parsesPercentEncodedPayload() {
        val parsed = DataUrl.parse("data:text/plain,hello%20world")
        assertEquals("hello world", parsed?.bytes?.toString(Charsets.UTF_8))
    }

    @Test
    fun keepsLiteralPlusInPercentEncoding() {
        val parsed = DataUrl.parse("data:text/plain,a+b")
        assertEquals("a+b", parsed?.bytes?.toString(Charsets.UTF_8))
    }

    @Test
    fun parsesPngMime() {
        val parsed = DataUrl.parse("data:image/png;base64,iVBORw0KGgo=")
        assertEquals("image/png", parsed?.mime)
        assertEquals(8, parsed?.bytes?.size)
    }

    @Test
    fun rejectsInvalidDataUrls() {
        assertNull(DataUrl.parse("https://example.com/x"))
        assertNull(DataUrl.parse("data:"))
        assertNull(DataUrl.parse("data:text/plain,"))
        assertNull(DataUrl.parse("data:text/plain;base64,!!!"))
        assertNull(DataUrl.parse(""))
    }
}
