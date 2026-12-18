---
name: android-native-bridge
description: Drive the Android host native browser over the application-private socket; covers capability tiers, allowed operations and unreachable-socket handling.
---

# Android native bridge

Use this skill when a task needs the Android host browser (open a page, run page
JavaScript, type or tap through the native browser, take a screenshot, or list
browser tabs).

## Before acting

1. Call `android_bridge_status`. It reports the native capability tier:
   - `T1`: at least one control channel (accessibility or Shizuku) is live.
   - `T0`: the host published that both channels are unavailable.
   - `unknown`: the host did not publish the facts, or the socket is unreachable.
2. Report the tier as published. Never upgrade `unknown` to `T1`.

## Calling the bridge

`android_browser_control` forwards exactly one browser operation per call:

| Group | Operations |
| --- | --- |
| Panel | `browserCaps`, `browserShow`, `browserHide`, `browserClose` |
| Navigation | `browserOpen`, `browserJs`, `browserInput` |
| Observation | `browserShot`, `browserState`, `browserTabs` |
| Adjust | `browserSetUa`, `browserViewport`, `browserFollowTab`, `browserCloseTab` |

Rules:

- Put operation arguments in `args`. Identity fields `session`, `screenId`,
  `generation`, `epoch` and `callId` are stripped by the bridge and re-derived
  from the live native capability read; do not rely on passing them.
- Non-browser device operations (tap, swipe, key events, app launch) are not part
  of this surface. Say so instead of retrying with a different operation name.
- Prefer `timeoutMs` between 1000 and 30000. The default is 20000.

## Failures

- `native-facts-unavailable` or `connect-failed`: the Android host app is not
  running, or `AGH_ANDROID_NATIVE_SOCKET` / `AGH_FILES_DIR` does not point at the
  application-private files directory. Report the code and the endpoint check;
  do not retry in a loop.
- `operation-not-browser`: the requested operation belongs to phone control.
- `executed: "unknown"`: the native side may have performed the action. Re-read
  state with `browserState` or `browserShot` before repeating a mutating call.
