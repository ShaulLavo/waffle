---
"@waffle-os/relay": patch
---

Relay tokens carry a `udp` scope beside `dst`, under the same MAC, and `mintRelayToken` accepts it. The relay client gains `resolve(query, signal)`, which sends one DNS message through the native relay's new `POST /v1/dns` route, and `@waffle-os/relay/node` exports `createNodeFetch(origin)` so Node and Bun hosts supply the page Origin. The native relay answers only names inside the operator's and the token's DNS scope, rebuilds every reply, and refuses private answers for names without an override.
