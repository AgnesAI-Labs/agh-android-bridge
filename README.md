# Android native bridge

Shares the Android host native browser with the agent over the application-private
native control socket. Phone control is out of scope: only browser operations are
forwarded.

## Surface

| Tool | Purpose |
| --- | --- |
| `android_bridge_status` | Reads native capabilities and reports the capability tier (`T0`, `T1`, `unknown`). |
| `android_browser_control` | Forwards one browser operation (`browserOpen`, `browserJs`, `browserInput`, `browserShot`, `browserTabs`, ...). |

Bundled skill: `android-native-bridge`.

## Endpoint

The bridge needs the socket path of the Android host app. It is resolved in this order:

1. plugin config `endpoint`;
2. environment `AGH_ANDROID_NATIVE_SOCKET`;
3. `AGH_FILES_DIR` + `/.native-control/control-v1.sock`.

When no endpoint resolves, the tools stay registered and every call returns
`native-facts-unavailable` text instead of failing at load time.

## Transport

One request per connection on a filesystem Unix socket: a 4-byte big-endian
length header followed by UTF-8 JSON. Response frames are bounded at 2 MiB and
requests at 64 KiB. The transport never retries and never swaps a call id: once
a request has been written, a disconnect reports `executed: "unknown"`.

## License

MIT.
