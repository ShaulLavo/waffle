# Name lookup

`runtime.network()` resolves host names for page code and for guest JavaScript engines the way a
guest C program's `getaddrinfo` does. Both read the same sources:

1. an IP literal
2. the runtime root's `/etc/hosts`
3. DNS through the kernel forwarder, under the caller's egress record

```ts
const network = await runtime.network();
const records = await network.lookup("api.example", { family: 0, egress });
// [{ address: "2001:db8::10", family: 6 }, { address: "192.0.2.10", family: 4 }]
```

`lookup` resolves to a fresh, mutable array of fresh `{ address: string, family: 4 | 6 }` records,
with `scopeId` on a scoped IPv6 literal. It needs no helper, ring, listener or socket. For the same
name, options, egress record and `/etc/hosts` bytes, it returns what a guest's `getaddrinfo` returns
in the same runtime: the same addresses, in the same order, or the same error.

## How a name resolves

The steps are musl 1.2.6's `__lookup_name`, the code behind guest `getaddrinfo`:

- **IP literal.** A name that `inet_aton` or `inet_pton` reads is the answer, so `127.1` gives
  `127.0.0.1` and `::FFFF:1.2.3.4` gives `::ffff:1.2.3.4`. A literal of the other family fails
  with `EAI_NODATA`. An IPv6 literal may end in a numeric scope, `fe80::1%2`, which the record
  carries as `scopeId: 2`. Any other scope (`%eth0`, past 4294967295) fails with `EAI_NONAME`,
  because WASI has no interface names.
- **`/etc/hosts`.** Every line naming the host after its address, in file order, at most 48. Names
  match exactly and case-sensitively, and only with whitespace after them, so a last name with no
  newline after it does not match. Lines are read in pieces of up to 511 bytes and end at a NUL
  byte, as musl's `fgets` and string calls read them. The file is the root's physical `/etc/hosts`
  when one exists, as a whole; otherwise the [synthetic file](host-abi.md#synthetic-etc-files), so
  `localhost` gives `::1` and `127.0.0.1`. A physical entry the lookup cannot read as a file (a
  directory, a dangling link) has no lines. A physical file over 1 MiB fails the lookup with
  `EAI_SYSTEM`.
- **DNS.** An A query, then an AAAA query, for the name without one trailing dot, sent to the
  [kernel DNS forwarder](host-abi.md#name-resolution) and retried as a guest's resolver retries
  under the synthetic `options timeout:5 attempts:2`. Both queries go out at once; a query with
  no accepted reply goes out again 2.5 s later; a `SERVFAIL` reply is sent again at once, up to
  twice per query in each of those two rounds; and a reply with any other code but `NOERROR` or
  `NXDOMAIN` is dropped. The 5 s run from the first send, by the monotonic clock: after them nothing
  more is sent or accepted, even on a page whose thread was held, and a query with no accepted reply fails the lookup with
  `EAI_AGAIN`. Each send is one forwarder exchange, with its 2 s deadline, its 64-exchange budget
  and its check of the answer's ID and question. Answers are read AAAA first, at most 48 in all,
  so a name with 48 A records and one AAAA keeps the AAAA. The forwarder asks the `resolve` of
  `options.egress`. Without one it answers `SERVFAIL`, so the lookup fails with `EAI_AGAIN` after
  5 s, as a guest's does. `search` and `ndots` in a physical `/etc/resolv.conf` are not applied.
- **Order.** Mixed-family and IPv6 answers are sorted by musl's subset of RFC 6724: policy
  precedence and label, scope, and whether a UDP socket could connect to the address and with what
  source address. The kernel answers that last question from its routes: loopback addresses always
  connect, and other addresses connect only when the egress record has `datagram`. So `localhost`
  gives `::1` before `127.0.0.1`. IPv4-only answers, and every answer to a `family: 4` lookup,
  keep their order.

## Options

| Option   | Meaning                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------ |
| `family` | `0` (default) for both, `4` or `6` for one family                                                      |
| `hints`  | getaddrinfo `ai_flags` with musl's values: `AI_PASSIVE` (1), `AI_CANONNAME` (2), `AI_NUMERICHOST` (4), `AI_V4MAPPED` (8), `AI_ALL` (16), `AI_ADDRCONFIG` (32), `AI_NUMERICSERV` (1024) |
| `egress` | the outbound record whose `resolve` answers DNS; copied once                                           |
| `signal` | aborting it while the returned promise is pending, or before the call, rejects that promise at once with its reason, whatever the lookup had found; it stops retries and aborts pending `resolve` calls |

`AI_NUMERICHOST` stops after the literal step. `AI_V4MAPPED` with family `6` asks for both
families and returns IPv4 answers as `::ffff:a.b.c.d`, only when there is no IPv6 answer unless
`AI_ALL` is also set. Both loopback families always exist, so `AI_ADDRCONFIG` filters nothing.
`AI_PASSIVE`, `AI_CANONNAME` and `AI_NUMERICSERV` change nothing a lookup by name returns. Any other
bit, including any at or above 2^31, fails with `EAI_BADFLAGS`.

## Errors and lifetime

A failed lookup rejects with the exported `RuntimeNetworkLookupError`: `name:
"RuntimeNetworkLookupError"`, `code`, `syscall: "getaddrinfo"`, the original `hostname` and
musl's `gai_strerror` text in `message`.

| `code`         | When                                                                   |
| -------------- | ---------------------------------------------------------------------- |
| `EAI_NONAME`   | NXDOMAIN, an empty label, a name of 255 bytes or more, or a bad scope  |
| `EAI_NODATA`   | the name exists but has no address in the requested family             |
| `EAI_AGAIN`    | no accepted DNS reply in 5 s: no egress, a failed `resolve`, the 2 s deadline, `SERVFAIL` past its retries, `REFUSED` |
| `EAI_BADFLAGS` | a `hints` bit outside the table above                                  |
| `EAI_SYSTEM`   | `/etc/hosts` could not be read                                         |

A lookup never fails with `EAI_FAIL`, because musl's resolver never reports it for an answer it
kept. A `NetHelper` with no name service is the exception below.

An empty or non-string hostname, a family outside `0`, `4`, `6`, negative or fractional hints,
or an `egress` or `signal` of the wrong type rejects with `TypeError`. Once runtime disposal
starts, new lookups reject with `Error("Runtime is disposed")`, pending ones reject with it at
once, whatever they had found, and their pending `resolve` calls are aborted. Adapters translate the codes to their own (Bun maps `EAI_NONAME` and
`EAI_NODATA` to `ENOTFOUND`).

The lookup code, `browser/net/lookup/name-lookup.ts`, rewrites the steps of musl 1.2.6's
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
