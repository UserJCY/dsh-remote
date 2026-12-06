package com.myprogram.dsh_remote

import android.content.Context
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.myprogram.dsh_remote.data.GatewayResolver
import com.myprogram.dsh_remote.data.LanDiscovery
import com.myprogram.dsh_remote.data.PairingStore
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 真机网络下的网关解析联调：从本机已保存的配对出发，用 UDP 发现 + 令牌核对
 * 找到「配对过的电脑」。不需要把 App 切到前台，不会打断手机上的其它操作。
 *
 * 默认跳过（其它环境没有网关），验收时加：
 * `am instrument -e requireGateway 1 -e class ...GatewayResolverInstrumentedTest ...`
 */
@RunWith(AndroidJUnit4::class)
class GatewayResolverInstrumentedTest {

    private val context: Context
        get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Test
    fun resolvesPairedGatewayFromCurrentStore() {
        val requireGateway = InstrumentationRegistry.getArguments().getString("requireGateway") == "1"
        assumeTrue("需要真实网关：加 -e requireGateway 1 运行", requireGateway)
        val store = PairingStore(context)
        val saved = runBlocking { store.active() }
        assumeTrue("当前没有配对记录，跳过", saved != null)
        if (saved == null) return
        val recent = runBlocking { store.recent() }
        val startedAt = System.currentTimeMillis()
        val result = runBlocking {
            GatewayResolver.resolve(
                saved = saved,
                knownPairings = recent,
                discover = { LanDiscovery.discover(context, 2_200L, 600L) },
            )
        }
        val elapsed = System.currentTimeMillis() - startedAt
        println("resolve saved=${saved.baseUrl} result=$result elapsed=${elapsed}ms")
        assertTrue("应能解析到配对过的电脑（saved=${saved.baseUrl}）", result is GatewayResolver.Result.Ready)
        val ready = result as GatewayResolver.Result.Ready
        assertTrue("解析出的地址应以 http:// 开头", ready.config.baseUrl.startsWith("http://"))
        assertTrue("解析出的令牌不能为空", ready.config.token.isNotBlank())
    }
}
