/**
 * Shared native browser adapter.
 *
 * Forwards the exact browser operation names to the application-private
 * NativeClient, which owns transport, epochs, dispatch and lifecycle. Phone
 * control is not part of this surface: only browser ops are accepted and every
 * other operation is rejected with readable text.
 *
 * A browser request carries no Android screen target. The native session epoch
 * is read from native capabilities for every call; `screenId` and `generation`
 * are never sent. Identity fields supplied by the model are stripped before
 * forwarding so a model-supplied value cannot select another workspace.
 */
import { randomUUID } from 'node:crypto'
import { createNativeClient } from './native-client.mjs'

/** Exact browser ops implemented by the shared native BrowserHost. */
export const NATIVE_SHARED_BROWSER_OPS = [
  'browserCaps',
  'browserShow',
  'browserHide',
  'browserClose',
  'browserOpen',
  'browserJs',
  'browserInput',
  'browserShot',
  'browserState',
  'browserSetUa',
  'browserViewport',
  'browserTabs',
  'browserFollowTab',
  'browserCloseTab',
]

const BROWSER_OPS = new Set(NATIVE_SHARED_BROWSER_OPS)
const UNSIGNED_U64 = /^(?:[0-9]{1,20}|0[xX][0-9A-Fa-f]{1,16})$/u
const U64_MAX = '18446744073709551615'

function isU64(value) {
  if (typeof value !== 'string' || !UNSIGNED_U64.test(value)) return false
  if (value.startsWith('0x') || value.startsWith('0X')) return true
  return value.length < U64_MAX.length || (value.length === U64_MAX.length && value <= U64_MAX)
}

function failure(code, error, executed = 'no', extra = {}) {
  return { ok: false, error, code, executed, ...extra }
}

function nativeFailure(result) {
  const code = result.error?.code ?? result.response?.code ?? 'native-control-failed'
  const message = result.error?.message
    ?? (typeof result.response?.detail === 'string' ? result.response.detail : undefined)
    ?? code
  return failure(code, message, result.executed)
}

function responseFailure(response) {
  const code = typeof response.code === 'string' && response.code !== '' ? response.code : 'native-control-rejected'
  const detail = typeof response.detail === 'string' && response.detail !== '' ? response.detail : code
  return failure(code, detail, response.executed, response.data === undefined ? {} : { data: response.data })
}

function tri(value) {
  return value === 'yes' || value === 'no' ? value : 'unknown'
}

/** Only facts actually published by the host are used; absent values stay unknown. */
export function tierFromCapabilities(response) {
  const channels = response.channels
  if (channels === null || typeof channels !== 'object' || Array.isArray(channels)) return 'unknown'
  const a11y = channels.a11y
  const shizuku = channels.shizuku
  const a11yRecord = a11y !== null && typeof a11y === 'object' ? a11y : undefined
  const a11yOnline = tri(a11yRecord?.online)
  const a11yEnabled = tri(a11yRecord?.enabled)
  // `enabled` only says the service is switched on; `online` proves a live channel.
  const a11yReady = a11yOnline === 'unknown' ? a11yEnabled : a11yOnline
  const shizukuReady = tri(shizuku !== null && typeof shizuku === 'object' ? shizuku.functionalReady : undefined)
  if (a11yReady === 'yes' || shizukuReady === 'yes') return 'T1'
  if (a11yReady === 'no' && shizukuReady === 'no') return 'T0'
  return 'unknown'
}

/**
 * Build the shared browser face over one native client.
 *
 * No capability, permission or epoch is cached: capabilities are re-read before
 * every mutating call, and the resulting epoch is used for exactly that call.
 */
export function createNativeSharedBridge(options = {}) {
  const client = options.client

  async function readCapabilities(signal) {
    if (client === undefined) return undefined
    try {
      return await client.capabilities(signal === undefined ? {} : { signal })
    } catch {
      return undefined
    }
  }

  return {
    async controlExec(op, args, timeoutMs, rpcOptions = {}) {
      if (!BROWSER_OPS.has(op)) {
        return failure(
          'operation-not-browser',
          'Operation ' + op + ' is not a shared browser op; phone-control owns non-browser operations.',
        )
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return failure('args-invalid', 'browser args must be an object')
      }
      if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)) {
        return failure('timeout-invalid', 'timeoutMs must be an integer from 1 to 30000')
      }
      if (client === undefined) {
        return failure('native-client-unavailable', 'The application-private NativeClient is not assembled.')
      }

      const facts = await readCapabilities(rpcOptions.signal)
      if (facts === undefined) {
        return failure(
          'native-facts-unavailable',
          'Native capabilities could not be read from the Android host socket.',
        )
      }
      if (!facts.ok || !facts.response?.ok) return nativeFailure(facts)
      const epoch = facts.response.epoch
      if (!isU64(epoch)) {
        return failure('native-facts-invalid', 'Native capabilities did not publish a valid epoch.')
      }

      const forwarded = { ...args }
      // Identity fields are owned by this adapter, never by the caller.
      for (const key of ['session', 'screenId', 'generation', 'epoch', 'callId']) delete forwarded[key]

      const callId = randomUUID()
      const result = await client.execute({
        callId,
        epoch,
        operation: op,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        args: forwarded,
      }, {
        timeoutMs: timeoutMs === undefined ? 20_000 : timeoutMs + 2_000,
        ...(rpcOptions.signal === undefined ? {} : { signal: rpcOptions.signal }),
      })

      if (!result.ok) return nativeFailure(result)
      const response = result.response
      if (response === undefined) return failure('native-result-unavailable', 'Native response is missing.', result.executed)
      if (!response.ok) return responseFailure(response)
      return { ok: true, data: response.data ?? {} }
    },

    async status(signal) {
      const facts = await readCapabilities(signal)
      if (facts === undefined || !facts.ok || !facts.response?.ok) {
        return { tier: 'unknown', tierSource: 'unavailable', capabilitiesRead: false }
      }
      return {
        tier: tierFromCapabilities(facts.response),
        tierSource: 'native-capabilities',
        capabilitiesRead: true,
      }
    },
  }
}

/** Read the endpoint from plugin config, then from environment fallbacks. */
export function resolveNativeEndpoint(config = {}, env = process.env) {
  const configured = typeof config.endpoint === 'string' ? config.endpoint.trim() : ''
  if (configured !== '') return configured
  const explicit = typeof env.AGH_ANDROID_NATIVE_SOCKET === 'string' ? env.AGH_ANDROID_NATIVE_SOCKET.trim() : ''
  if (explicit !== '') return explicit
  const filesDir = typeof env.AGH_FILES_DIR === 'string' ? env.AGH_FILES_DIR.trim() : ''
  if (filesDir === '' || !filesDir.startsWith('/') || filesDir.includes('\\')) return undefined
  return filesDir.replace(/\/+$/u, '') + '/.native-control/control-v1.sock'
}

export function clientFor(config = {}) {
  const endpoint = resolveNativeEndpoint(config)
  if (endpoint === undefined) return undefined
  return createNativeClient({ endpoint })
}
