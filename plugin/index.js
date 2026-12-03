/**
 * dsh-remote — LAN gateway that lets the DSH Remote phone app browse and chat
 * with every DSH session on this machine without any cloud relay.
 *
 * The Host half owns the HTTP/SSE gateway and the DSH service bridge; the
 * Client half (client.js) renders the "手机访问" settings panel.
 *
 * Runtime target: the packages actually loaded by DSH NEXT 2.0.22-next
 * (`dsh-*` 0.2.2-rc.1 inside app.asar), not the profile's 0.1.0-rc.6 junctions.
 * @module dsh-remote
 */
import { resolveConfig } from './lib/config.js'
import { Gateway } from './lib/gateway.js'

/** Cordis plugin name (also the row id used by the bundle patch). */
export const name = 'dsh-remote'

/**
 * Services the gateway needs; everything else is bound capability-by-capability
 * with `ctx.inject` so a missing Host package only degrades one feature.
 */
export const inject = []

/**
 * Register the LAN gateway and the desktop panel data route.
 * @param {object} ctx Cordis plugin context.
 * @param {unknown} rawConfig the bundle row config.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (config.enabled === false) {
    try {
      ctx.logger?.info?.('[dsh-remote] disabled by config; LAN gateway not started')
    } catch {
      // Logging must never take the plugin down.
    }
    return
  }
  let gateway
  try {
    gateway = new Gateway(ctx, config)
  } catch (error) {
    try {
      ctx.logger?.error?.(`[dsh-remote] gateway construction failed: ${String(error)}`)
    } catch {
      // Nothing else to do.
    }
    return
  }
  ctx.effect(() => () => gateway.dispose())

  if (config.panel) {
    try {
      ctx.inject(['webServer'], (child) => {
        const dispose = child.webServer.register({
          kind: 'prefix',
          path: '/dsh-remote',
          handler: (req, res) => gateway.handlePanel(req, res),
        })
        child.effect(() => () => dispose())
      })
    } catch (error) {
      gateway.log('warn', `[dsh-remote] desktop panel route unavailable: ${String(error)}`)
    }
  }

  gateway.start().catch((error) => {
    gateway.log('warn', `[dsh-remote] gateway did not start: ${String(error)}`)
  })
}
