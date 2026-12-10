# @waffle-os/relay

## 0.0.179

### Patch Changes

- 27a5e36: UDP through the relay honors IPv4's smaller payload limit. The relay client refuses a datagram of more than 65,507 bytes to an IPv4 or IPv4-mapped peer with `EACCES` before framing it, and the native relay closes an association whose frame carries one with 1008, before rate limits or admission, instead of failing its `sendto` and dropping it.
- Updated dependencies
  - @waffle-os/runtime@0.0.179

## 0.0.178

### Patch Changes

- dc635ea: Relay tokens carry a `udp` scope beside `dst`, under the same MAC, and `mintRelayToken` accepts it. The relay client gains `resolve(query, signal)`, which sends one DNS message through the native relay's new `POST /v1/dns` route, and `@waffle-os/relay/node` exports `createNodeFetch(origin)` so Node and Bun hosts supply the page Origin. The native relay answers only names inside the operator's and the token's DNS scope, rebuilds every reply, and refuses private answers for names without an override.
- A numeric open may carry up to two hostnames the client resolved. The relay admits it when one of those names is granted at that port, has no `connect` override, and still resolves to the address; the client canonicalizes the names and refuses malformed ones before fetching a token.
- 65622ac: `resolve` works from a browser page: it called the page's `fetch` as a method of an internal object, which browsers reject with "Illegal invocation", so every DNS exchange failed with `ENETUNREACH`.
- 6b3f402: The relay client gains `datagram.open(family, signal)`, one UDP association over the native relay's new `GET /v1/udp` WebSocket route, and `createNodeWebSocket` caps that route's messages at 66,056 bytes. The relay admits each new peer through pinned admission for UDP, accepts replies only from peers it sent to, and expires each lease at the earliest of the token's expiry, the admitting answer's TTL and five idle minutes. `tcp.limits` gains `udpDatagramsPerSecond` and `udpBytesPerSecond`.
- Updated dependencies
  - @waffle-os/runtime@0.0.178

## 0.0.177

### Patch Changes

- Updated dependencies
  - @waffle-os/runtime@0.0.177

## 0.0.176

### Patch Changes

- Updated dependencies [7f7477f]
- Updated dependencies [056c706]
- Updated dependencies [f6d95b6]
  - @waffle-os/runtime@0.0.176

## 0.0.175

### Patch Changes

- c0dec1c: The native relay logs a WebSocket carrier that drops without a close frame as `carrier-loss` instead of `protocol`.
- 2a573c1: The native relay creates its rotating WebTransport certificate in process with WebCrypto. It no longer runs `openssl` or writes certificate scratch files, so OpenSSL and `WAFFLE_RELAY_TMPDIR` are no longer needed at runtime.
- Updated dependencies [59e46f7]
- Updated dependencies [69d0ea9]
- Updated dependencies [d54f968]
- Updated dependencies [dfc0844]
- Updated dependencies [84446b2]
- Updated dependencies [3e915a4]
- Updated dependencies [fff1475]
- Updated dependencies [2278e45]
- Updated dependencies [a79dfd3]
- Updated dependencies [30b6548]
- Updated dependencies [bc7c3c3]
  - @waffle-os/runtime@0.0.175

## 0.0.174

### Patch Changes

- The native relay closes authenticated WebTransport sessions after 30 seconds without an admitted stream (`tcp.webtransport.sessionIdleTimeoutMs`), so pages that close without ending their session release the slot (#863).
- Updated dependencies [b23ddfa]
- Updated dependencies [e3fc537]
- Updated dependencies [9b2f7b0]
- Updated dependencies [2fa6bc5]
- Updated dependencies [355dca0]
- Updated dependencies [6fe58f7]
- Updated dependencies
- Updated dependencies [a1c2d39]
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @waffle-os/runtime@0.0.174

## 0.0.173

### Patch Changes

- Updated dependencies [3217c6b]
- Updated dependencies [f516642]
- Updated dependencies [1c9d1b1]
- Updated dependencies [253536e]
- Updated dependencies [17306a8]
- Updated dependencies [3e939e8]
- Updated dependencies [c22c5ca]
  - @waffle-os/runtime@0.0.173

## 0.0.172

### Patch Changes

- ffeaa75: `close()` on a relay with WebTransport no longer fails when it lands as a certificate rotation finishes, and a rejected `close()` can be called again instead of returning the same failure forever.
- Updated dependencies [77ffda8]
- Updated dependencies [3d1d633]
  - @waffle-os/runtime@0.0.172

## 0.0.171

### Patch Changes

- 16c00d3: The Node relay's `tcp.webtransport.bind` accepts port 0 for a loopback bind without `advertisedUrl`. The kernel assigns the port and session discovery advertises the one the endpoint bound, so callers no longer have to pick a UDP port before the relay starts.
- 2ca374d: The relay's browser client now closes a WebTransport session only after each of its streams' aborts has reached the stream. It used to abort the streams and close the transport in the same turn. A stream with a write in flight defers its abort until that write settles, so the abort could arrive after the transport closed, an order Chromium does not handle (seen through 156). This covers sessions that are still opening a stream too. No timer skips the wait. A connector keeps at most one retired transport waiting this way: a new session waits for it within its probe deadline. If it can't, only that attempt falls back to WebSocket (or fails without it), and later connects try WebTransport again. `close()` and `revoke()` still settle on their usual cleanup deadline and report a transport left open as unsettled cleanup. A transport whose `close()` throws still makes `close()` reject.
- 8839786: The relay reference now documents the WebTransport open-refusal order the server already uses: the complete open-error reply, a transport FIN, then STOP_SENDING(1), with no logical FIN frame. The stop never goes first, because Firefox before 160 discards a stream's unread input, the reply included, when STOP_SENDING arrives.
- Updated dependencies [a62ca50]
  - @waffle-os/runtime@0.0.171

## 0.0.170

### Patch Changes

- Updated dependencies [5c2ca76]
  - @waffle-os/runtime@0.0.170

## 0.0.169

### Patch Changes

- Updated dependencies [648338e]
  - @waffle-os/runtime@0.0.169

## 0.0.168

### Patch Changes

- Updated dependencies [697e16f]
  - @waffle-os/runtime@0.0.168

## 0.0.167

### Patch Changes

- Updated dependencies [705fe30]
  - @waffle-os/runtime@0.0.167

## 0.0.166

### Patch Changes

- Updated dependencies [b7b159c]
  - @waffle-os/runtime@0.0.166

## 0.0.165

### Patch Changes

- Updated dependencies [234f572]
  - @waffle-os/runtime@0.0.165

## 0.0.164

### Patch Changes

- Updated dependencies [9bd0e3e]
  - @waffle-os/runtime@0.0.164

## 0.0.163

### Patch Changes

- Updated dependencies [0773312]
  - @waffle-os/runtime@0.0.163

## 0.0.162

### Patch Changes

- e6eb36b: Wait for npm to serve the host-interface-4 runtime and relay archives before creating their GitHub releases.
- Updated dependencies [e6eb36b]
  - @waffle-os/runtime@0.0.162

## 0.0.161

### Patch Changes

- 9e0fd5b: Adopt host interface 4 and the scoped runtime exports. Waffle supplies browser workers by
  default and provides a Vite plugin for worker bundling and cross-origin isolation. Applications
  can use rooted filesystem operations, durable save receipts, rooted watches, idle workspace
  recovery, and runtime-owned listener snapshots.
- Updated dependencies [9e0fd5b]
  - @waffle-os/runtime@0.0.161

## 0.0.160

### Patch Changes

- Updated dependencies
  - @waffle-os/runtime@0.0.160

## 0.0.159

### Patch Changes

- Updated dependencies
  - @waffle-os/runtime@0.0.159

## 0.0.158

### Patch Changes

- Updated dependencies
  - @waffle-os/runtime@0.0.158

## 0.0.157

### Patch Changes

- Updated dependencies [2f1bdf9]
  - @waffle-os/runtime@0.0.157

## 0.0.156

### Patch Changes

- Updated dependencies [5b04bb4]
- Updated dependencies [b329a95]
  - @waffle-os/runtime@0.0.156

## 0.0.155

### Patch Changes

- Updated dependencies [b9cf302]
- Updated dependencies [2f96081]
- Updated dependencies [03b4fec]
  - @waffle-os/runtime@0.0.155

## 0.0.154

### Patch Changes

- Updated dependencies [b24d6b2]
- Updated dependencies [444fd2e]
- Updated dependencies [18e9436]
- Updated dependencies [8bd8e78]
- Updated dependencies [b15d5db]
- Updated dependencies [423ec71]
- Updated dependencies [e6f8031]
- Updated dependencies [b30cf56]
- Updated dependencies [2954b6f]
- Updated dependencies [07e624e]
- Updated dependencies [2522750]
  - @waffle-os/runtime@0.0.154

## 0.0.153

### Patch Changes

- Updated dependencies [b1b3746]
  - @waffle-os/runtime@0.0.153

## 0.0.152

### Patch Changes

- Updated dependencies [7f79856]
- Updated dependencies [665ec3f]
  - @waffle-os/runtime@0.0.152

## 0.0.151

### Patch Changes

- Updated dependencies [9434640]
  - @waffle-os/runtime@0.0.151

## 0.0.150

### Patch Changes

- Updated dependencies [41cbd84]
  - @waffle-os/runtime@0.0.150

## 0.0.149

### Patch Changes

- Updated dependencies [b20308c]
  - @waffle-os/runtime@0.0.149

## 0.0.148

### Patch Changes

- Updated dependencies [c0cc42a]
  - @waffle-os/runtime@0.0.148

## 0.0.147

### Patch Changes

- Updated dependencies [89049f7]
- Updated dependencies [492d6bf]
- Updated dependencies [26bb243]
- Updated dependencies [15658cc]
  - @waffle-os/runtime@0.0.147

## 0.0.146

### Patch Changes

- Updated dependencies [4e70af9]
  - @waffle-os/runtime@0.0.146
