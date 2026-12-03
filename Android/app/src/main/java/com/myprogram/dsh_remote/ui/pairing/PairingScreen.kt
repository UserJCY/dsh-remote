package com.myprogram.dsh_remote.ui.pairing

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.myprogram.dsh_remote.R
import com.myprogram.dsh_remote.data.ConnectProgress
import com.myprogram.dsh_remote.data.DiscoveredGateway
import com.myprogram.dsh_remote.data.GatewayApi
import com.myprogram.dsh_remote.data.LanDiscovery
import com.myprogram.dsh_remote.data.PairingConfig
import com.myprogram.dsh_remote.data.PairingParser
import com.myprogram.dsh_remote.data.PairingStore
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlinx.coroutines.launch

/** 配对页状态。 */
private sealed interface PairStatus {
    data object Idle : PairStatus
    data class Busy(val message: String) : PairStatus
    data class Ok(
        val serverName: String,
        val hostName: String,
        val protocol: Int,
        val address: String,
    ) : PairStatus

    data class Failed(val message: String) : PairStatus
}

/** 由输入解析出的连接目标。 */
private data class ResolvedInput(
    val addresses: List<String>,
    val token: String,
    val hostHint: String?,
)

@Composable
fun PairingScreen(
    store: PairingStore,
    deviceName: String,
    hasActivePairing: Boolean,
    onPair: suspend (String, String, String?, List<String>, (ConnectProgress) -> Unit) -> Result<PairingConfig>,
    onTest: suspend (String, String, List<String>, (ConnectProgress) -> Unit) -> Result<PairingConfig>,
    diagnosticText: (Throwable) -> String,
    onBack: (() -> Unit)?,
    onDisconnect: () -> Unit,
) {
    val context = LocalContext.current
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()

    var address by remember { mutableStateOf("") }
    var token by remember { mutableStateOf("") }
    var tokenVisible by remember { mutableStateOf(false) }
    var status by remember { mutableStateOf<PairStatus>(PairStatus.Idle) }
    var recent by remember { mutableStateOf<List<PairingConfig>>(emptyList()) }
    var refreshKey by remember { mutableIntStateOf(0) }
    var disconnectConfirm by remember { mutableStateOf(false) }
    var removeTarget by remember { mutableStateOf<PairingConfig?>(null) }

    // 局域网发现
    var discovering by remember { mutableStateOf(false) }
    var discoveryDone by remember { mutableStateOf(false) }
    var discovered by remember { mutableStateOf<List<DiscoveredGateway>>(emptyList()) }
    // 最近一次发现/扫码得到的多地址候选（用户手输地址时清空）
    var addressCandidates by remember { mutableStateOf<List<String>>(emptyList()) }

    LaunchedEffect(refreshKey) {
        recent = runCatching { store.recent() }.getOrDefault(emptyList())
    }

    fun progressMessage(progress: ConnectProgress): String =
        if (progress.candidateCount > 1) {
            resources.getString(
                R.string.pair_connecting_attempt_address,
                progress.address.removePrefix("http://").removePrefix("https://"),
                progress.attempt,
                progress.maxAttempts,
            )
        } else {
            resources.getString(R.string.pair_connecting_attempt, progress.attempt, progress.maxAttempts)
        }

    /** 解析地址/令牌输入；地址里也可以是完整配对链接或逗号分隔的多个地址。 */
    fun resolveInputs(): ResolvedInput? {
        val rawAddress = address.trim()
        if (rawAddress.isEmpty()) {
            status = PairStatus.Failed(resources.getString(R.string.pair_error_empty_address))
            return null
        }
        val link = PairingParser.parsePairLink(rawAddress)
        if (link != null) {
            val tokenText = token.trim().ifEmpty { link.token }
            if (tokenText.isEmpty()) {
                status = PairStatus.Failed(resources.getString(R.string.pair_error_empty_token))
                return null
            }
            return ResolvedInput(link.candidateUrls, tokenText, link.hostName)
        }
        val addresses = PairingParser.normalizeCandidates(rawAddress, addressCandidates)
        if (addresses.isEmpty()) {
            status = PairStatus.Failed(resources.getString(R.string.pair_error_bad_address))
            return null
        }
        val tokenText = token.trim()
        if (tokenText.isEmpty()) {
            status = PairStatus.Failed(resources.getString(R.string.pair_error_empty_token))
            return null
        }
        return ResolvedInput(addresses, tokenText, null)
    }

    fun runTest() {
        val inputs = resolveInputs() ?: return
        scope.launch {
            status = PairStatus.Busy(resources.getString(R.string.pair_connecting_attempt, 1, 2))
            val result = onTest(
                inputs.addresses.first(),
                inputs.token,
                inputs.addresses.drop(1),
            ) { progress -> status = PairStatus.Busy(progressMessage(progress)) }
            status = result.fold(
                onSuccess = { config ->
                    PairStatus.Ok(
                        serverName = config.hostName ?: config.displayAddress,
                        hostName = config.hostName ?: config.displayAddress,
                        protocol = GatewayApi.PROTOCOL_VERSION,
                        address = config.baseUrl,
                    )
                },
                onFailure = { error -> PairStatus.Failed(diagnosticText(error)) },
            )
        }
    }

    fun runConnect(
        baseUrl: String,
        tokenText: String,
        hostHint: String?,
        candidates: List<String>,
    ) {
        scope.launch {
            status = PairStatus.Busy(resources.getString(R.string.pair_connecting_attempt, 1, 2))
            val result = onPair(baseUrl, tokenText, hostHint, candidates) { progress ->
                status = PairStatus.Busy(progressMessage(progress))
            }
            status = result.fold(
                onSuccess = { config ->
                    refreshKey++
                    PairStatus.Ok(
                        serverName = config.hostName ?: config.displayAddress,
                        hostName = config.hostName ?: config.displayAddress,
                        protocol = GatewayApi.PROTOCOL_VERSION,
                        address = config.baseUrl,
                    )
                },
                onFailure = { error -> PairStatus.Failed(diagnosticText(error)) },
            )
        }
    }

    fun connectFromInputs() {
        val inputs = resolveInputs() ?: return
        runConnect(inputs.addresses.first(), inputs.token, inputs.hostHint, inputs.addresses.drop(1))
    }

    fun runDiscovery() {
        if (discovering) return
        scope.launch {
            discovering = true
            discoveryDone = false
            discovered = emptyList()
            val found = runCatching { LanDiscovery.discover(context) }.getOrDefault(emptyList())
            discovered = found
            discoveryDone = true
            discovering = false
            if (found.isNotEmpty() && status is PairStatus.Failed) status = PairStatus.Idle
        }
    }

    val scanLauncher = rememberLauncherForActivityResult(ScanContract()) { result ->
        val contents = result.contents
        if (contents.isNullOrBlank()) {
            status = PairStatus.Idle
            return@rememberLauncherForActivityResult
        }
        val payload = PairingParser.parsePairLink(contents)
        if (payload == null) {
            status = PairStatus.Failed(resources.getString(R.string.pair_error_bad_link))
            return@rememberLauncherForActivityResult
        }
        address = payload.baseUrl
        token = payload.token
        addressCandidates = payload.candidateUrls
        runConnect(payload.baseUrl, payload.token, payload.hostName, payload.candidateUrls.drop(1))
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 16.dp),
    ) {
        if (onBack != null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = onBack) {
                    Icon(Icons.Filled.ArrowBack, contentDescription = stringResource(R.string.common_cancel))
                }
                Text(
                    text = stringResource(R.string.app_name),
                    style = MaterialTheme.typography.titleMedium,
                )
            }
            Spacer(Modifier.height(8.dp))
        }

        Text(
            text = stringResource(R.string.pair_title),
            style = MaterialTheme.typography.headlineSmall,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(Modifier.height(6.dp))
        Text(
            text = stringResource(R.string.pair_subtitle),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Spacer(Modifier.height(18.dp))

        Button(
            onClick = {
                try {
                    scanLauncher.launch(
                        ScanOptions().apply {
                            setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                            setPrompt(resources.getString(R.string.pair_scanning_hint))
                            setBeepEnabled(false)
                            setOrientationLocked(false)
                        },
                    )
                } catch (_: Exception) {
                    status = PairStatus.Failed(resources.getString(R.string.pair_error_camera))
                }
            },
            modifier = Modifier.fillMaxWidth(),
            enabled = status !is PairStatus.Busy,
        ) {
            Text(stringResource(R.string.pair_scan))
        }

        Spacer(Modifier.height(22.dp))
        Text(
            text = stringResource(R.string.pair_manual_title),
            style = MaterialTheme.typography.titleSmall,
            fontWeight = FontWeight.Medium,
        )
        Spacer(Modifier.height(10.dp))

        OutlinedTextField(
            value = address,
            onValueChange = {
                address = it
                if (addressCandidates.isNotEmpty()) addressCandidates = emptyList()
            },
            modifier = Modifier.fillMaxWidth(),
            label = { Text(stringResource(R.string.pair_address_label)) },
            placeholder = { Text(stringResource(R.string.pair_address_hint)) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
        )
        Spacer(Modifier.height(10.dp))
        OutlinedTextField(
            value = token,
            onValueChange = { token = it },
            modifier = Modifier.fillMaxWidth(),
            label = { Text(stringResource(R.string.pair_token_label)) },
            placeholder = { Text(stringResource(R.string.pair_token_hint)) },
            singleLine = true,
            visualTransformation = if (tokenVisible) {
                VisualTransformation.None
            } else {
                PasswordVisualTransformation()
            },
            trailingIcon = {
                TextButton(onClick = { tokenVisible = !tokenVisible }) {
                    Text(if (tokenVisible) "隐藏" else "显示", style = MaterialTheme.typography.labelMedium)
                }
            },
        )
        Spacer(Modifier.height(6.dp))
        Text(
            text = stringResource(R.string.pair_paste_link_hint),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )

        Spacer(Modifier.height(12.dp))
        OutlinedButton(
            onClick = { runDiscovery() },
            modifier = Modifier.fillMaxWidth(),
            enabled = !discovering && status !is PairStatus.Busy,
        ) {
            if (discovering) {
                CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
                Spacer(Modifier.width(8.dp))
                Text(stringResource(R.string.pair_discovering))
            } else {
                Text(stringResource(R.string.pair_discover))
            }
        }

        DiscoveryBlock(
            discovering = discovering,
            discoveryDone = discoveryDone,
            discovered = discovered,
            onPick = { gateway ->
                val first = gateway.urls.firstOrNull() ?: return@DiscoveryBlock
                address = first
                addressCandidates = gateway.urls
                status = PairStatus.Idle
            },
        )

        Spacer(Modifier.height(14.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            OutlinedButton(
                onClick = { runTest() },
                modifier = Modifier.weight(1f),
                enabled = status !is PairStatus.Busy,
            ) {
                Text(stringResource(R.string.pair_test))
            }
            Button(
                onClick = { connectFromInputs() },
                modifier = Modifier.weight(1f),
                enabled = status !is PairStatus.Busy,
            ) {
                Text(stringResource(R.string.pair_connect))
            }
        }

        Spacer(Modifier.height(14.dp))
        StatusBlock(status)

        if (recent.isNotEmpty()) {
            Spacer(Modifier.height(22.dp))
            Text(
                text = stringResource(R.string.pair_recent_title),
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.Medium,
            )
            Spacer(Modifier.height(8.dp))
            recent.forEach { item ->
                RecentServerCard(
                    item = item,
                    onConnect = {
                        address = item.baseUrl
                        token = item.token
                        addressCandidates = item.candidateUrls
                        runConnect(item.baseUrl, item.token, item.hostName, item.candidateUrls)
                    },
                    onRemove = { removeTarget = item },
                )
                Spacer(Modifier.height(8.dp))
            }
        } else {
            Spacer(Modifier.height(22.dp))
            Text(
                text = stringResource(R.string.pair_recent_empty),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        HorizontalDivider(modifier = Modifier.padding(vertical = 20.dp))

        Text(
            text = "${stringResource(R.string.app_name)} · 设备名：$deviceName",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (hasActivePairing) {
            Spacer(Modifier.height(10.dp))
            TextButton(onClick = { disconnectConfirm = true }) {
                Text(
                    text = stringResource(R.string.pair_disconnect),
                    color = MaterialTheme.colorScheme.error,
                )
            }
        }
    }

    if (disconnectConfirm) {
        AlertDialog(
            onDismissRequest = { disconnectConfirm = false },
            title = { Text(stringResource(R.string.pair_confirm_disconnect_title)) },
            text = { Text(stringResource(R.string.pair_confirm_disconnect_text)) },
            confirmButton = {
                TextButton(onClick = {
                    disconnectConfirm = false
                    status = PairStatus.Idle
                    onDisconnect()
                }) {
                    Text(stringResource(R.string.common_ok), color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { disconnectConfirm = false }) {
                    Text(stringResource(R.string.common_cancel))
                }
            },
        )
    }

    removeTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { removeTarget = null },
            title = { Text(stringResource(R.string.pair_confirm_remove_title)) },
            text = { Text(stringResource(R.string.pair_confirm_remove_text)) },
            confirmButton = {
                TextButton(onClick = {
                    removeTarget = null
                    scope.launch {
                        store.removeRecent(target.baseUrl)
                        refreshKey++
                    }
                }) {
                    Text(stringResource(R.string.common_delete), color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { removeTarget = null }) {
                    Text(stringResource(R.string.common_cancel))
                }
            },
        )
    }
}

@Composable
private fun DiscoveryBlock(
    discovering: Boolean,
    discoveryDone: Boolean,
    discovered: List<DiscoveredGateway>,
    onPick: (DiscoveredGateway) -> Unit,
) {
    if (discovering) {
        Spacer(Modifier.height(10.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp)
            Spacer(Modifier.width(8.dp))
            Text(
                text = stringResource(R.string.pair_discovering),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        return
    }
    if (!discoveryDone) return
    if (discovered.isEmpty()) {
        Spacer(Modifier.height(10.dp))
        Text(
            text = stringResource(R.string.pair_discover_empty),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
        )
        return
    }
    Spacer(Modifier.height(10.dp))
    Text(
        text = stringResource(R.string.pair_discover_found),
        style = MaterialTheme.typography.titleSmall,
        fontWeight = FontWeight.Medium,
    )
    Spacer(Modifier.height(4.dp))
    Text(
        text = stringResource(R.string.pair_discover_use_hint),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    Spacer(Modifier.height(8.dp))
    discovered.forEach { gateway ->
        Card(
            modifier = Modifier
                .fillMaxWidth()
                .clickable { onPick(gateway) },
        ) {
            Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                Text(
                    text = gateway.hostName.ifBlank { gateway.urls.firstOrNull() ?: "电脑" },
                    style = MaterialTheme.typography.titleSmall,
                )
                gateway.urls.forEach { url ->
                    Text(
                        text = url,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        Spacer(Modifier.height(6.dp))
    }
}

@Composable
private fun StatusBlock(status: PairStatus) {
    when (status) {
        PairStatus.Idle -> Unit

        is PairStatus.Busy -> Row(verticalAlignment = Alignment.CenterVertically) {
            CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
            Spacer(Modifier.width(10.dp))
            Text(
                text = status.message,
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }

        is PairStatus.Failed -> Text(
            text = status.message,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.error,
        )

        is PairStatus.Ok -> Card(
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(modifier = Modifier.padding(14.dp)) {
                Text(
                    text = stringResource(R.string.pair_test_ok),
                    style = MaterialTheme.typography.titleSmall,
                    color = MaterialTheme.colorScheme.primary,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    text = stringResource(R.string.pair_result_server, status.hostName.ifBlank { status.serverName }),
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    text = stringResource(R.string.pair_result_address, status.address),
                    style = MaterialTheme.typography.bodyMedium,
                )
                Text(
                    text = stringResource(R.string.pair_result_protocol, status.protocol),
                    style = MaterialTheme.typography.bodyMedium,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    text = stringResource(R.string.pair_result_device_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun RecentServerCard(
    item: PairingConfig,
    onConnect: () -> Unit,
    onRemove: () -> Unit,
) {
    Card(modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = item.hostName?.takeIf { it.isNotBlank() } ?: item.displayAddress,
                    style = MaterialTheme.typography.titleSmall,
                )
                Text(
                    text = item.displayAddress,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = stringResource(
                        R.string.pair_recent_last_used,
                        formatLastUsed(item.lastUsedAt),
                    ),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            TextButton(onClick = onConnect) {
                Text(stringResource(R.string.pair_connect))
            }
            IconButton(onClick = onRemove) {
                Icon(
                    Icons.Filled.Delete,
                    contentDescription = stringResource(R.string.pair_remove_recent),
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

private fun formatLastUsed(timestamp: Long): String {
    if (timestamp <= 0) return "—"
    val now = java.util.Calendar.getInstance()
    val then = java.util.Calendar.getInstance().apply { timeInMillis = timestamp }
    val todayFormatter = SimpleDateFormat("HH:mm", Locale.CHINA)
    val sameDay = now.get(java.util.Calendar.YEAR) == then.get(java.util.Calendar.YEAR) &&
        now.get(java.util.Calendar.DAY_OF_YEAR) == then.get(java.util.Calendar.DAY_OF_YEAR)
    return if (sameDay) {
        "今天 " + todayFormatter.format(Date(timestamp))
    } else {
        SimpleDateFormat("M月d日 HH:mm", Locale.CHINA).format(Date(timestamp))
    }
}
