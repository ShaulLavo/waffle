# Name lookup

`runtime.network()` resolves host names for page code and for guest JavaScript engines the way a
guest C program's `getaddrinfo` does. Both read the same sources:

1. an IP literal
2. the runtime root's `/etc/hosts`
3. DNS through the kernel forwarder, under the caller's egress record

```ts
const network = await runtime.network();
const records = await network.lookup("api.example", { family: 0, egress });
// [{ address: "192.0.2.10", family: 4 }, { address: "2001:db8::10", family: 6 }]
```

`lookup` resolves to a fresh, mutable array of fresh `{ address: string, family: 4 | 6 }` records.
It needs no helper, ring, listener or socket.

## How a name resolves

The steps are musl 1.2.6's `__lookup_name`, the code behind guest `getaddrinfo`:

- **IP literal.** A name that `inet_aton` or `inet_pton` reads is the answer, so `127.1` gives
  `127.0.0.1` and `::FFFF:1.2.3.4` gives `::ffff:1.2.3.4`. A literal of the other family fails
  with `EAI_NODATA`. Scope IDs (`fe80::1%1`) are not read as literals.
- **`/etc/hosts`.** Every line naming the host after its address, in file order. Names match
  exactly and case-sensitively. The file is the root's physical `/etc/hosts` when one exists, as a
  whole; otherwise the [synthetic file](host-abi.md#synthetic-etc-files), so `localhost` gives
  `127.0.0.1` and `::1`. A physical entry the lookup cannot read as a file (a directory, a
  dangling link) has no lines. A physical file over 1 MiB fails the lookup with `EAI_SYSTEM`.
- **DNS.** An A query, then an AAAA query, for the name without one trailing dot, sent to the
  [kernel DNS forwarder](host-abi.md#name-resolution). Each query is one forwarder exchange, with
  its 2 s deadline, its 64-exchange budget and its check of the answer's ID and question. Answers
  come back IPv4 first, at most 48 in all. The forwarder asks the `resolve` of `options.egress`.
  Without one it answers `SERVFAIL`, and the lookup fails with `EAI_AGAIN`. `search` and `ndots`
  in `/etc/resolv.conf` are not applied, and the lookup does not retry.

There is no RFC 6724 destination sorting. Bun and other adapters own result order (`verbatim`,
`ipv4first`), `all` and IP-literal fast paths.

## Options

| Option   | Meaning                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------ |
| `family` | `0` (default) for both, `4` or `6` for one family                                                      |
| `hints`  | getaddrinfo `ai_flags` with musl's values: `AI_NUMERICHOST` (4), `AI_V4MAPPED` (8), `AI_ALL` (16), `AI_ADDRCONFIG` (32) |
| `egress` | the outbound record whose `resolve` answers DNS; copied once                                           |
| `signal` | aborting it rejects the lookup with its reason and aborts its pending `resolve` calls                  |

`AI_NUMERICHOST` stops after the literal step. `AI_V4MAPPED` with family `6` asks for both
families and returns IPv4 answers as `::ffff:a.b.c.d`, only when there is no IPv6 answer unless
`AI_ALL` is also set. Both loopback families always exist, so `AI_ADDRCONFIG` filters nothing.
Other bits fail with `EAI_BADFLAGS`.

## Errors and lifetime

A failed lookup rejects with the exported `RuntimeNetworkLookupError`: `name:
"RuntimeNetworkLookupError"`, `code`, `syscall: "getaddrinfo"`, the original `hostname` and
musl's `gai_strerror` text in `message`.

| `code`         | When                                                                   |
| -------------- | ---------------------------------------------------------------------- |
| `EAI_NONAME`   | NXDOMAIN, an empty label, or a name of 255 bytes or more               |
| `EAI_NODATA`   | the name exists but has no address in the requested family             |
| `EAI_AGAIN`    | `SERVFAIL`: no egress, a failed `resolve`, or the 2 s deadline         |
| `EAI_FAIL`     | another DNS error code                                                 |
| `EAI_BADFLAGS` | a `hints` bit outside the table above                                  |
| `EAI_SYSTEM`   | `/etc/hosts` could not be read                                         |

An empty or non-string hostname, a family outside `0`, `4`, `6`, negative or fractional hints,
or an `egress` or `signal` of the wrong type rejects with `TypeError`. Once runtime disposal
starts, pending and new lookups reject with `Error("Runtime is disposed")`, and their pending
`resolve` calls are aborted. Adapters translate the codes to their own (Bun maps `EAI_NONAME` and
`EAI_NODATA` to `ENOTFOUND`).

The lookup code, `browser/net/name-lookup.ts`, rewrites the steps of musl 1.2.6's
`src/network/lookup_name.c` and `lookup_ipliteral.c` in TypeScript; see
[Runtime name lookup](bun-patches.md#runtime-name-lookup) for the differences.

## Lookup from a blocked guest worker

`NetHost` offers the same lookup through the existing network request channel and shared ring:

```ts
const handle = host.lookupStart("localhost", { family: 4, hints: 0 });
let head = host.lookupHead(handle);
while (head === AGAIN) {
  host.poll(-1);
  head = host.lookupHead(handle);
}
// A ready head is UTF-8 JSON RuntimeNetworkLookupResult[].
// ERROR uses host.error(handle); BADF means an unknown, closed or wrong-kind handle.
host.close(handle);
```

`lookupStart(hostname, options?)` takes `family` and `hints` and allocates from the host's
fetch/listener/connection handle sequence. It returns `BADF` after host disposal.
`lookupHead(handle)` returns repeatable result bytes until close, so an adapter can query the byte
length and copy on a later call. Lookup handles reject stream, listener and address operations.
Lookup errors keep `name`, `message`, `code`, `syscall` and `hostname` in `error(handle)` JSON.

Route every `NetRequest`, including `{ type: "lookup", id, hostname, options }`, to the host's
helper. A helper from `RuntimeNetwork.createHelper` runs `RuntimeNetwork.lookup` with the
`egress` it was created with, so two helpers with different records resolve DNS through their own
`resolve`. Completion uses ring data fragments followed by `Kind.LookupHead` or `Kind.Error`. A
blocked guest needs no response MessageEvent or separate lookup channel.

Closing a pending lookup, disposing its host or helper, or revoking the helper's owner aborts the
lookup's pending `resolve` calls and revokes its result publication; records already queued
cannot revive a closed handle. A `NetHelper` built directly without a lookup has no name service:
every lookup fails with `EAI_FAIL`.
