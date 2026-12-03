package com.myprogram.dsh_remote.data

import android.content.Context
import com.myprogram.dsh_remote.R

/**
 * 把连接失败异常翻译成用户能操作的中文诊断（不直接展示英文异常）。
 *
 * @param error [ConnectFailure] / [GatewayException] / IllegalArgumentException 等
 * @return 多行中文提示；服务端 /health 下发的 hints 会附加到末尾
 */
fun connectDiagnosticText(context: Context, error: Throwable): String {
    val failure = error as? ConnectFailure
    val kind = failure?.kind ?: (error as? GatewayException)?.kind
    val builder = StringBuilder()
    when (kind) {
        GatewayException.Kind.Unauthorized -> builder.append(context.getString(R.string.pair_error_unauthorized))
        GatewayException.Kind.ProtocolMismatch -> builder.append(context.getString(R.string.pair_error_protocol))
        GatewayException.Kind.Unreachable,
        GatewayException.Kind.Http,
        GatewayException.Kind.BadResponse,
        -> builder.append(context.getString(R.string.pair_error_network_hint))

        null -> when (error) {
            is IllegalArgumentException -> builder.append(context.getString(R.string.pair_error_bad_address))
            else -> builder.append(context.getString(R.string.pair_error_generic, error.message ?: ""))
        }
    }

    val hints = failure?.hints.orEmpty()
    if (hints.isNotEmpty()) {
        builder.append('\n')
        hints.forEach { hint -> builder.append("\n· ").append(hint) }
    }

    val attempted = failure?.attemptedAddresses.orEmpty()
    val showAttempted = attempted.isNotEmpty() &&
        kind != GatewayException.Kind.Unauthorized &&
        kind != GatewayException.Kind.ProtocolMismatch
    if (showAttempted) {
        builder.append('\n')
        builder.append(
            context.getString(
                R.string.pair_error_attempted,
                attempted.joinToString("、"),
            ),
        )
    }
    return builder.toString().trim()
}
