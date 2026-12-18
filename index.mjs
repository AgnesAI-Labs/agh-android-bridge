/**
 * agh-android-bridge: shared native browser transport for the Android host.
 *
 * The surface is two model-facing tools over the application-private native
 * socket plus one bundled skill. Device operations belong to a separate
 * phone-control plugin; this plugin only forwards the browser operation names
 * and reports the native capability tier.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NATIVE_SHARED_BROWSER_OPS, clientFor, createNativeSharedBridge } from './lib/bridge.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const PACKAGE_ROOT = dirname(fileURLToPath(import.meta.url))

function text(text, isError = false) {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] }
}

/** One JSON answer for both success and failure paths; failures stay readable. */
function render(result) {
  if (result.ok === true) return text(JSON.stringify({ ok: true, data: result.data }))
  const payload = {
    ok: false,
    code: result.code ?? 'native-control-failed',
    error: result.error,
    executed: result.executed ?? 'unknown',
    ...(result.guidance === undefined ? {} : { guidance: result.guidance }),
    ...(result.data === undefined ? {} : { data: result.data }),
  }
  return text(JSON.stringify(payload), true)
}

const statusParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {},
  additionalProperties: false,
}

const controlParameters = {
  [Kind]: 'Object',
  type: 'object',
  properties: {
    op: {
      [Kind]: 'String',
      type: 'string',
      enum: [...NATIVE_SHARED_BROWSER_OPS],
      description: 'Shared native browser operation to forward.',
    },
    args: {
      [Kind]: 'Object',
      type: 'object',
      properties: {},
      additionalProperties: true,
      description: 'Operation arguments; identity fields (session, screenId, generation, epoch, callId) are stripped.',
    },
    timeoutMs: {
      [Kind]: 'Integer',
      type: 'integer',
      minimum: 1,
      maximum: 30000,
      description: 'Per-operation timeout in milliseconds (1-30000).',
    },
  },
  required: ['op'],
  additionalProperties: false,
}

export const bridgeStatusTool = {
  name: 'android_bridge_status',
  description: 'Read the Android host native capability tier (T0/T1/unknown) over the application-private socket.',
  parameters: statusParameters,
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: true,
    replay: 'safe',
    requiresApproval: 'never',
  },
  async execute(_args, ctx) {
    ctx?.signal?.throwIfAborted?.()
    const shared = bridgeFrom(ctx)
    const status = await shared.status(ctx?.signal)
    return text(JSON.stringify(status))
  },
}

export const browserControlTool = {
  name: 'android_browser_control',
  description: 'Forward one shared native browser operation (open, js, input, shot, tabs, viewport, ...) to the Android host. Returns readable text when the native socket is unreachable.',
  parameters: controlParameters,
  meta: {
    isReadOnly: false,
    isDestructive: false,
    isConcurrencySafe: false,
    isOpenWorld: true,
    replay: 'never',
    requiresApproval: 'never',
  },
  async execute(input, ctx) {
    ctx?.signal?.throwIfAborted?.()
    const shared = bridgeFrom(ctx)
    const result = await shared.controlExec(
      input?.op,
      input?.args ?? {},
      input?.timeoutMs,
      ctx?.signal === undefined ? {} : { signal: ctx.signal },
    )
    return render(result)
  },
}

let activeBridge

function bridgeFrom(ctx) {
  if (activeBridge !== undefined) return activeBridge
  const client = clientFor(typeof ctx?.config === 'object' && ctx.config !== null ? ctx.config : {})
  activeBridge = createNativeSharedBridge(client === undefined ? {} : { client })
  return activeBridge
}

export const main = {
  inject: ['tools', 'skills', 'self'],
  apply(ctx, config = {}) {
    const client = clientFor(config)
    const shared = createNativeSharedBridge(client === undefined ? {} : { client })
    activeBridge = shared
    const logger = ctx.self?.log
    try {
      ctx.tools.register(bridgeStatusTool)
      ctx.tools.register(browserControlTool)
    } catch (failure) {
      logger?.warn?.('android bridge tools were not registered: ' + String(failure?.message ?? failure))
      return
    }
    if (client === undefined) {
      logger?.warn?.('android bridge has no native endpoint; set endpoint or AGH_ANDROID_NATIVE_SOCKET')
    }
    const register = ctx.skills?.register
    if (typeof register === 'function') {
      try {
        const body = readFileSync(join(PACKAGE_ROOT, 'skills', 'android-native-bridge', 'SKILL.md'), 'utf8')
        register.call(ctx.skills, {
          name: 'android-native-bridge',
          description: 'Use the Android host native browser bridge correctly: capability tiers, browser operations and unreachable-socket handling.',
          body,
        })
      } catch (failure) {
        logger?.warn?.('android bridge skill was not registered: ' + String(failure?.message ?? failure))
      }
    }
  },
}

export { NATIVE_SHARED_BROWSER_OPS, createNativeSharedBridge }
