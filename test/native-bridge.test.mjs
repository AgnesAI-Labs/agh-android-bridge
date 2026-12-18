import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Duplex } from 'node:stream'
import { createNativeClient, assertNativeEndpoint } from '../lib/native-client.mjs'
import { createNativeSharedBridge, resolveNativeEndpoint, tierFromCapabilities } from '../lib/bridge.mjs'

function frame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}

function fakeConnector(reply) {
  const seen = []
  return {
    seen,
    connector() {
      let buffered = Buffer.alloc(0)
      const socket = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          buffered = Buffer.concat([buffered, chunk])
          while (buffered.length >= 4) {
            const size = buffered.readUInt32BE(0)
            if (buffered.length < 4 + size) break
            const request = JSON.parse(buffered.subarray(4, 4 + size).toString('utf8'))
            buffered = buffered.subarray(4 + size)
            seen.push(request)
            socket.push(frame(reply(request)))
            socket.push(null)
          }
          callback()
        },
      })
      queueMicrotask(() => socket.emit('connect'))
      return socket
    },
  }
}

test('rejects non-absolute endpoints', () => {
  assert.throws(() => assertNativeEndpoint('http://127.0.0.1:8080'))
  assert.throws(() => assertNativeEndpoint('relative.sock'))
})

test('resolves endpoint from config, env, then files dir', () => {
  assert.equal(resolveNativeEndpoint({ endpoint: '/tmp/a.sock' }, {}), '/tmp/a.sock')
  assert.equal(resolveNativeEndpoint({}, { AGH_ANDROID_NATIVE_SOCKET: '/tmp/b.sock' }), '/tmp/b.sock')
  assert.equal(
    resolveNativeEndpoint({}, { AGH_FILES_DIR: '/data/user/0/x/files/' }),
    '/data/user/0/x/files/.native-control/control-v1.sock',
  )
  assert.equal(resolveNativeEndpoint({}, {}), undefined)
})

test('forwards a browser op with a fresh capability epoch', async () => {
  const fake = fakeConnector((request) => {
    if (request.method === 'capabilities') {
      return { protocolVersion: 1, ok: true, executed: 'no', screenId: null, epoch: '7', channels: { a11y: { online: 'yes' } } }
    }
    return { protocolVersion: 1, ok: true, executed: 'yes', screenId: null, callId: request.callId, data: { url: request.args.url, operation: request.operation } }
  })
  const client = createNativeClient({ endpoint: '/tmp/fake.sock', connector: fake.connector })
  const shared = createNativeSharedBridge({ client })
  const result = await shared.controlExec('browserOpen', { url: 'https://example.com', session: 'other', epoch: '9' })
  assert.equal(result.ok, true)
  assert.equal(result.data.operation, 'browserOpen')
  const execute = fake.seen.find((request) => request.method === 'execute')
  assert.equal(execute.epoch, '7')
  assert.equal(execute.args.session, undefined)
  assert.equal(execute.args.epoch, undefined)
})

test('rejects non-browser operations without touching the socket', async () => {
  const shared = createNativeSharedBridge({})
  const result = await shared.controlExec('phoneTap', { x: 1 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'operation-not-browser')
})

test('unreachable socket is a readable failure, not a throw', async () => {
  const client = createNativeClient({ endpoint: '/nonexistent/agh-native.sock' })
  const shared = createNativeSharedBridge({ client })
  const status = await shared.status()
  assert.equal(status.tier, 'unknown')
  assert.equal(status.capabilitiesRead, false)
  const result = await shared.controlExec('browserCaps', {})
  assert.equal(result.ok, false)
  assert.equal(typeof result.error, 'string')
})

test('tier only promotes on published facts', () => {
  assert.equal(tierFromCapabilities({ channels: { a11y: { online: 'yes' }, shizuku: { functionalReady: 'no' } } }), 'T1')
  assert.equal(tierFromCapabilities({ channels: { a11y: { enabled: 'yes' } } }), 'T1')
  assert.equal(tierFromCapabilities({ channels: { a11y: { online: 'no' }, shizuku: { functionalReady: 'no' } } }), 'T0')
  assert.equal(tierFromCapabilities({}), 'unknown')
})
