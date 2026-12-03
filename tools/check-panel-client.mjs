/**
 * Lead-side structural check for the desktop panel client bundle:
 * 1) syntax, 2) classic-script re-execution safety, 3) mock-apply registration.
 */
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync('plugin/client.js', 'utf8')

new vm.Script(source, { filename: 'client.js' })
console.log('syntax: OK')

let captured
const windowObject = { __ModuleLoader__: { load: (spec) => { captured = spec } } }
const context = vm.createContext({ window: windowObject, globalThis: {}, console, setTimeout, clearTimeout, Date, Promise, JSON, Math })
for (let run = 0; run < 3; run += 1) {
  vm.runInContext(source, context, { filename: `client.js#${run}` })
}
console.log('re-execution: OK (3 runs, no throw)')
console.log('captured id:', captured?.id)

const plugin = captured.factory((id) => {
  if (id === 'react') {
    return {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      Fragment: 'fragment',
      useState: (value) => [value, () => {}],
      useEffect: () => {},
      useMemo: (factory) => factory(),
      useCallback: (fn) => fn,
      useRef: (value) => ({ current: value }),
      Component: class { constructor(props) { this.props = props } render() { return null } },
    }
  }
  throw new Error(`unexpected require: ${id}`)
})
console.log('plugin inject:', JSON.stringify(plugin.inject))

const registrations = []
const ctx = {
  effect: (callback) => { const disposer = callback(); return typeof disposer === 'function' ? disposer : () => {} },
  on: () => () => {},
  locale: {
    bind: () => (key) => `T:${key}`,
    register: (ns, dicts) => { registrations.push({ kind: 'locale', ns }); return () => {} },
    subscribe: () => () => {},
    getSnapshot: () => ({ locale: 'zh' }),
  },
  slots: {
    inject: (key, callback) => { registrations.push({ kind: 'inject', key }); callback() },
    register: (options, component) => { registrations.push({ kind: 'slot', id: options.id, slot: options.name, component: typeof component }); return () => {} },
  },
  remoteAccess: undefined,
}

try {
  plugin.apply(ctx)
} catch (error) {
  console.log('apply threw (may be expected for missing services):', String(error).slice(0, 200))
}
console.log('registrations:', JSON.stringify(registrations, null, 1))
