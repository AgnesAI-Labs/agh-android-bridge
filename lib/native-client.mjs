/**
 * Thin IPC client for the Android host native control socket.
 *
 * Transport is a single frame on an application-private filesystem Unix socket:
 * 4-byte big-endian length followed by standard UTF-8 JSON. Each request uses
 * its own connection; there is no retry and no renegotiation.
 */
import { createConnection } from 'node:net'

export const NATIVE_PROTOCOL_VERSION = 1
export const MAX_REQUEST_BYTES = 64 * 1024
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

const DEFAULT_TIMEOUT_MS = 15_000
const HEADER_BYTES = 4
const CALL_ID = /^[A-Za-z0-9._:-]{1,64}$/u
const OPERATION = /^[A-Za-z][A-Za-z0-9]{0,63}$/u
const UNSIGNED = /^(?:[0-9]{1,20}|0[xX][0-9A-Fa-f]{1,16})$/u
const U64_MAX_DECIMAL = '18446744073709551615'

/** Accepts only an absolute filesystem Unix socket path. */
export function assertNativeEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length === 0) {
    throw new TypeError('native endpoint must be a non-empty absolute Unix socket path')
  }
  if (endpoint.includes('\u0000')) {
    throw new TypeError('native endpoint must not contain NUL')
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(endpoint) || endpoint.includes('://')) {
    throw new TypeError('native endpoint must be a filesystem Unix socket path, not a URL')
  }
  if (endpoint[0] !== '/') {
    throw new TypeError('native endpoint must be an absolute Unix socket path')
  }
  // Linux sockaddr_un.sun_path limit; the Android native side requires < 104 bytes too.
  if (Buffer.byteLength(endpoint, 'utf8') >= 104) {
    throw new TypeError('native endpoint path is too long for a Unix socket')
  }
  return endpoint
}

function isUnsignedU64(value) {
  if (typeof value !== 'string' || !UNSIGNED.test(value)) return false
  if (/^0[xX]/u.test(value)) return true
  return value.length < U64_MAX_DECIMAL.length
    || (value.length === U64_MAX_DECIMAL.length && value <= U64_MAX_DECIMAL)
}

function configurationFailure(code, message) {
  return { ok: false, executed: 'no', error: { kind: 'configuration', code, message } }
}

function requestFailure(message) {
  return configurationFailure('request-invalid', message)
}

function invalidClient(code, message) {
  const result = () => Promise.resolve(configurationFailure(code, message))
  return { capabilities: result, execute: result, cancel: result, status: result }
}

function defaultConnector(endpoint) {
  return createConnection({ path: endpoint, allowHalfOpen: false })
}

export function createNativeClient(options = {}) {
  let endpoint
  try {
    endpoint = assertNativeEndpoint(options.endpoint)
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : String(failure)
    return invalidClient('endpoint-invalid', message)
  }
  const connector = options.connector ?? defaultConnector
  return {
    capabilities: (rpc = {}) => rpcCall(connector, endpoint, { method: 'capabilities' }, rpc),
    execute: (executeInput, rpc = {}) => {
      const payload = executeRequest(executeInput)
      if ('error' in payload) return Promise.resolve(payload.error)
      return rpcCall(connector, endpoint, payload.value, rpc)
    },
    cancel: (callId, rpc = {}) => {
      if (!CALL_ID.test(callId)) return Promise.resolve(requestFailure('callId is invalid'))
      return rpcCall(connector, endpoint, { method: 'cancel', callId }, rpc)
    },
    status: (callId, rpc = {}) => {
      if (!CALL_ID.test(callId)) return Promise.resolve(requestFailure('callId is invalid'))
      return rpcCall(connector, endpoint, { method: 'status', callId }, rpc)
    },
  }
}

function executeRequest(request) {
  if (request === null || typeof request !== 'object') {
    return { error: requestFailure('execute request must be an object') }
  }
  if (!CALL_ID.test(request.callId)) return { error: requestFailure('callId is invalid') }
  if (!isUnsignedU64(request.epoch)) {
    return { error: requestFailure('epoch must be an opaque unsigned u64 string') }
  }
  if (typeof request.operation !== 'string' || !OPERATION.test(request.operation)) {
    return { error: requestFailure('operation is invalid') }
  }
  if (request.screenId !== undefined && typeof request.screenId !== 'string') {
    return { error: requestFailure('screenId must be a string') }
  }
  if (request.generation !== undefined && !isUnsignedU64(request.generation)) {
    return { error: requestFailure('generation must be an opaque unsigned u64 string') }
  }
  if (request.timeoutMs !== undefined
    && (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 30_000)) {
    return { error: requestFailure('timeoutMs must be an integer from 1 to 30000') }
  }
  const args = request.args
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
    return { error: requestFailure('args must be a JSON object') }
  }
  // Whitelisted assembly; internal fields such as facts/backend/caller/uid are never forwarded.
  return {
    value: {
      method: 'execute',
      callId: request.callId,
      epoch: request.epoch,
      operation: request.operation,
      ...(request.screenId === undefined ? {} : { screenId: request.screenId }),
      ...(request.generation === undefined ? {} : { generation: request.generation }),
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      ...(args === undefined ? {} : { args }),
    },
  }
}

function normalizeTimeout(value) {
  if (value === undefined) return { ok: true, value: DEFAULT_TIMEOUT_MS }
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, result: configurationFailure('timeout-invalid', 'timeoutMs must be a positive finite number') }
  }
  return { ok: true, value: Math.min(Math.floor(value), 2_147_483_647) }
}

function abortedResult(sent) {
  return {
    ok: false,
    executed: sent ? 'unknown' : 'no',
    error: { kind: 'aborted', code: 'aborted', message: 'request aborted; the native operation was not cancelled' },
  }
}

function connectionFailure(sent, message) {
  return {
    ok: false,
    executed: sent ? 'unknown' : 'no',
    error: { kind: sent ? 'closed' : 'connect', code: sent ? 'connection-lost' : 'connect-failed', message },
  }
}

function protocolFailure(sent, code, message) {
  return { ok: false, executed: sent ? 'unknown' : 'no', error: { kind: 'protocol', code, message } }
}

function rpcCall(connector, endpoint, request, rpc) {
  const encoded = encodeRequest(request)
  if (!encoded.ok) return Promise.resolve(encoded.result)
  const timeout = normalizeTimeout(rpc.timeoutMs)
  if (!timeout.ok) return Promise.resolve(timeout.result)
  if (rpc.signal?.aborted) return Promise.resolve(abortedResult(false))

  return new Promise((resolve) => {
    let settled = false
    let socket
    let timer
    let sent = false
    let received = 0
    let expected
    let parts = []
    let completed

    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      rpc.signal?.removeEventListener('abort', onAbort)
      try {
        socket?.destroy()
      } catch {
        // A failing close does not change an already classified transport result.
      }
      resolve(result)
    }

    const onAbort = () => finish(abortedResult(sent))

    const onData = (chunk) => {
      if (settled) return
      if (completed !== undefined) {
        finish(protocolFailure(sent, 'response-invalid', 'trailing bytes after the response frame'))
        return
      }
      if (!(chunk instanceof Uint8Array)) {
        finish(protocolFailure(sent, 'response-invalid', 'response chunk is not bytes'))
        return
      }
      received += chunk.byteLength
      if (received > HEADER_BYTES + MAX_RESPONSE_BYTES) {
        finish(protocolFailure(sent, 'response-too-large', 'response exceeds the frame limit'))
        return
      }
      parts.push(chunk)
      if (expected === undefined) {
        if (received < HEADER_BYTES) return
        const joined = Buffer.concat(parts, received)
        expected = joined.readUInt32BE(0)
        parts = [joined.subarray(HEADER_BYTES)]
        received -= HEADER_BYTES
        if (expected === 0) {
          finish(protocolFailure(sent, 'response-empty', 'response frame is empty'))
          return
        }
        if (expected > MAX_RESPONSE_BYTES) {
          finish(protocolFailure(sent, 'response-too-large', 'response length is outside the frame limit'))
          return
        }
      }
      if (received > expected) {
        finish(protocolFailure(sent, 'response-invalid', 'trailing bytes after the response frame'))
        return
      }
      if (received === expected) {
        completed = decodeResponse(sent, Buffer.concat(parts, received), request)
      }
    }

    // A complete frame is delivered only after end/close proves no trailing frame follows.
    const onEnd = () => {
      if (settled) return
      if (completed !== undefined) {
        finish(completed)
      } else if (expected === undefined || received < expected) {
        finish(protocolFailure(sent, 'response-truncated', 'connection ended before the response frame completed'))
      } else {
        finish(protocolFailure(sent, 'connection-closed', 'connection closed before a complete response'))
      }
    }

    const onError = (error) => {
      if (settled) return
      finish(connectionFailure(sent, error instanceof Error ? error.message : String(error)))
    }

    try {
      socket = connector(endpoint, rpc.signal)
    } catch (failure) {
      finish(connectionFailure(false, failure instanceof Error ? failure.message : String(failure)))
      return
    }
    socket.on('data', onData)
    socket.on('end', onEnd)
    socket.on('error', onError)
    socket.on('close', onEnd)
    rpc.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      finish({
        ok: false,
        executed: sent ? 'unknown' : 'no',
        error: { kind: 'timeout', code: 'timeout', message: 'native request timed out' },
      })
    }, timeout.value)

    socket.once('connect', () => {
      if (settled) return
      try {
        // Once sent, a disconnect is unknown; never resend and never swap the callId.
        sent = true
        socket.write(encoded.frame)
      } catch (failure) {
        finish({
          ok: false,
          executed: 'unknown',
          error: {
            kind: 'write',
            code: 'write-failed',
            message: failure instanceof Error ? failure.message : String(failure),
          },
        })
      }
    })
  })
}

function encodeRequest(request) {
  let text
  try {
    text = JSON.stringify({ protocolVersion: NATIVE_PROTOCOL_VERSION, ...request })
  } catch (failure) {
    return {
      ok: false,
      result: requestFailure(failure instanceof Error ? failure.message : 'request is not JSON serializable'),
    }
  }
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_REQUEST_BYTES) {
    return { ok: false, result: configurationFailure('request-too-large', 'request exceeds the 64 KiB frame limit') }
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + bytes.byteLength)
  frame.writeUInt32BE(bytes.byteLength, 0)
  bytes.copy(frame, HEADER_BYTES)
  return { ok: true, frame }
}

function decodeResponse(sent, bytes, request) {
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return protocolFailure(sent, 'response-invalid-utf8', 'response is not valid UTF-8')
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return protocolFailure(sent, 'response-invalid-json', 'response is not valid JSON')
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return protocolFailure(sent, 'response-invalid', 'response must be a JSON object')
  }
  const response = value
  if (response.protocolVersion !== NATIVE_PROTOCOL_VERSION) {
    return protocolFailure(sent, 'response-invalid-version', 'response protocolVersion is not 1')
  }
  if (typeof response.ok !== 'boolean') {
    return protocolFailure(sent, 'response-invalid', 'response ok must be a boolean')
  }
  if (response.executed !== 'yes' && response.executed !== 'no' && response.executed !== 'unknown') {
    return protocolFailure(sent, 'response-invalid', 'response executed must be yes, no, or unknown')
  }
  if (!('screenId' in response) || (response.screenId !== null && typeof response.screenId !== 'string')) {
    return protocolFailure(sent, 'response-invalid', 'response screenId must be a string or null')
  }
  if (response.code !== undefined && typeof response.code !== 'string') {
    return protocolFailure(sent, 'response-invalid', 'response code must be a string when present')
  }
  if (response.ok === true && response.executed === 'unknown') {
    return protocolFailure(sent, 'response-invalid', 'an unknown outcome cannot be ok')
  }
  if ('callId' in request && response.callId !== request.callId) {
    return protocolFailure(sent, 'response-call-mismatch', 'response callId does not match the request')
  }
  return { ok: response.ok === true, executed: response.executed, response }
}
