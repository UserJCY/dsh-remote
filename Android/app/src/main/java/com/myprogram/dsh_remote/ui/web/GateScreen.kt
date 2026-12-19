package com.myprogram.dsh_remote.ui.web

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.myprogram.dsh_remote.R
import com.myprogram.dsh_remote.data.GatewayResolver
import kotlinx.coroutines.delay

/** 连接阶段（启动 / 断线后重连）的整页状态。 */
@Composable
internal fun GatewayCheckingScreen(statusText: String) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(28.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = stringResource(R.string.app_name),
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(18.dp))
        CircularProgressIndicator(modifier = Modifier.size(24.dp), strokeWidth = 2.dp)
        Spacer(Modifier.height(14.dp))
        Text(
            text = statusText,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
    }
}

/** 连不上电脑的整页状态：说明原因 + 自动重试 + 手动重试 / 重新配对。 */
@Composable
internal fun GatewayFailureScreen(
    failure: GatewayResolver.Result.Failed,
    autoRetrySeconds: Int,
    onRetry: () -> Unit,
    onRepair: () -> Unit,
) {
    var seconds by remember(failure, autoRetrySeconds) { mutableIntStateOf(autoRetrySeconds) }
    LaunchedEffect(failure, autoRetrySeconds) {
        while (seconds > 0) {
            delay(1_000)
            seconds -= 1
        }
    }
    val body = when (failure.kind) {
        GatewayResolver.FailureKind.Unreachable -> R.string.gate_fail_unreachable
        GatewayResolver.FailureKind.NotFound -> R.string.gate_fail_not_found
        GatewayResolver.FailureKind.Unauthorized -> R.string.gate_fail_unauthorized
        GatewayResolver.FailureKind.ProtocolMismatch -> R.string.gate_fail_protocol
    }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(28.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = stringResource(R.string.web_error_title),
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(10.dp))
        Text(
            text = stringResource(body),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(22.dp))
        Button(onClick = onRetry) {
            Text(stringResource(R.string.web_retry))
        }
        Spacer(Modifier.height(6.dp))
        TextButton(onClick = onRepair) {
            Text(stringResource(R.string.web_repair))
        }
        Spacer(Modifier.height(10.dp))
        Text(
            text = if (seconds > 0) {
                stringResource(R.string.gate_auto_retry_in, seconds)
            } else {
                stringResource(R.string.gate_auto_retry)
            },
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** 页面已显示后的断线提示条（不遮挡聊天内容，恢复后自动消失）。 */
@Composable
internal fun GatewayReconnectBanner(
    statusText: String,
    failed: Boolean,
    onRetry: () -> Unit,
) {
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 8.dp),
        contentAlignment = Alignment.TopCenter,
    ) {
        Row(
            modifier = Modifier
                .background(
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    shape = RoundedCornerShape(20.dp),
                )
                .padding(horizontal = 14.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (failed) {
                Text(
                    text = statusText,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Spacer(Modifier.padding(horizontal = 4.dp))
                TextButton(onClick = onRetry) {
                    Text(stringResource(R.string.web_retry), style = MaterialTheme.typography.bodySmall)
                }
            } else {
                // 必须是 size 而不是 height：Material3 的 CircularProgressIndicator 默认直径 40dp，
                // 只约束高度会让它在 14dp 的槽里画出一个 40dp 的大圆（被裁切并盖住标题栏）。
                CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                Spacer(Modifier.padding(horizontal = 6.dp))
                Text(
                    text = statusText,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

/** WebView 页面自身故障（渲染卡住/渲染进程崩溃/HTTP 错误）的整页提示。 */
@Composable
internal fun PageFailureOverlay(
    failure: PageFailure,
    onRetry: () -> Unit,
    onRepair: () -> Unit,
) {
    val title = when (failure) {
        is PageFailure.Network, PageFailure.NotRendered -> R.string.web_page_failed_title
        PageFailure.Unauthorized -> R.string.web_unauthorized_title
        PageFailure.RendererCrashed -> R.string.web_page_crashed_title
    }
    val body = when (failure) {
        is PageFailure.Network -> R.string.web_page_failed_text
        PageFailure.NotRendered -> R.string.web_page_slow_text
        PageFailure.Unauthorized -> R.string.web_unauthorized_text
        PageFailure.RendererCrashed -> R.string.web_page_crashed_text
    }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(28.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = stringResource(title),
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(10.dp))
        Text(
            text = stringResource(body),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        if (failure is PageFailure.Network && !failure.message.isNullOrBlank()) {
            Spacer(Modifier.height(8.dp))
            Text(
                text = failure.message,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = TextAlign.Center,
            )
        }
        Spacer(Modifier.height(22.dp))
        Button(onClick = onRetry) {
            Text(stringResource(R.string.web_retry))
        }
        Spacer(Modifier.height(6.dp))
        OutlinedButton(onClick = onRepair) {
            Text(stringResource(R.string.web_repair))
        }
    }
}
