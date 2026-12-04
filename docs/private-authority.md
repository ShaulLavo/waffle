# Private process authority in a guest Worker

Guest JavaScript and runtime adapters share a Worker realm. After bootstrap, the
guest may replace globals, prototype methods, getters, constructors and iterator
hooks. A function that still behaves like the native implementation can also
observe every receiver and argument it receives.

The architecture rule is therefore about **where authority goes**, not whether a
replacement happens to return the right answer:

> Never pass an authority-bearing runtime value through a guest-mutable builtin.

Private authority includes process directory and identity buffers, incarnation
cells, execution observation tokens and canonical-source transfers, signal/outcome controls, pipe buffers and lifetimes, descriptor tables,
open descriptions, endpoint callbacks, and collections containing these values.
A `Map<number, Stream>` is private even though its keys are ordinary numbers.
A callback that closes over a private endpoint is authority too.

## Implementation rules

- Capture native constructors, functions and prototype getters in
  `proc/intrinsics/core.ts` and `proc/intrinsics/host.ts`, before executing guest code.
  The host group loads `proc/intrinsics/channels.ts` with the native channel constructors.
  `proc/intrinsics.ts` reexports the core and host groups. Consumers can import only the
  group they need. Call the captured helper without looking up the global or receiver
  method again.
- Invoke captured prototype methods/getters through captured `Reflect.apply` or
  an equivalent captured uncurried helper. `captured.call(...)`, `.apply(...)`
  and `.bind(...)` still look up mutable `Function.prototype` methods.
- Native descriptor conversion still reads inherited fields. Pass null-prototype
  descriptors, constructor options, proxy handlers and array-like records to
  captured natives; capturing the function alone does not protect its arguments.
- Capture process identity generation and relay timers before guest execution.
  Capture the default Worker's postMessage/listener hooks at module load, and
  explicit embedding-host hooks once at bootstrap entry. Preserve their receiver
  through captured `Reflect.apply`, never a later host/global lookup.
- Use captured constructors and Map/Set/WeakMap operations for private
  collections. Use indexed loops over owned arrays, or captured collection
  traversal helpers. Do not use `for-of`, iterable spread or mutable array
  callbacks over private collections.
  Array binding patterns also invoke mutable iterators. Read private entry pairs by index.
- Capturing native `subarray` alone is insufficient. Typed-array subviews must
  use captured constructors plus captured buffer, offset and length getters.
  Never consult `.constructor`, `Symbol.species` or a mutable iterator to derive
  a private view. Native species construction can disclose its source buffer.
- Reading an array's own `length` and indexing its owned entries is different
  from invoking a typed-array length getter or collection size getter. The
  former is allowed; the latter must use its captured helper.
- Normal runtime-owned methods, such as `stream.read(...)`, are not rejected
  merely because their receiver carries authority. The rule targets mutable
  builtins and iterator/species paths, not all instance calls.

## Regression guard

`tooling/private-authority.ts` loads the repository's TypeScript AST and follows
runtime imports to build its declaration inventory. The default command checks
the enforced process boundary; `bun tooling/private-authority.ts
--audit-dependencies` additionally prints reachable out-of-scope audit findings
for filesystem and WASI code outside that boundary. It uses local lexical type
inference: annotations, type aliases, collection arguments, initializers,
constructor aliases, runtime fields and callback captures. It distinguishes
private collection elements from the collection's own API. Imported captured
constructors remain recognized when renamed locally. Only those four exact
module paths are recognized as manually reviewed capture implementations. A
similarly named module receives no capture or implementation trust.

Enforcement is intentionally an explicit process boundary, not a claim that all
filesystem and WASI code is hardened. `enforcedModules` covers the guest-facing
process modules, `browser/worker.ts`, guarded streams, terminal provenance, Session/input
transport and terminal lifetime helpers, and
`core/descriptors.ts`. New `proc/*.ts` implementations must be classified as
checked or trusted; they do not silently escape an old file list.

The default scan checks transport calls in every module reachable from the guest
entry points, including the exported Preview 1 Worker, the VFS client, and the
guest-owned memory view helper. The memory view helper receives only the transport
checks, including in dependency audit mode. The VFS doorbell uses a captured port
method when there is no atomic waiter.

The transport scan follows local `const` aliases and `const` object
destructuring. Explicit port types count even when the receiver comes from a
mutable alias. The scan does not track reassignment. It checks
live worker-global and typed-port sends, including `call`, `apply`, and
`Reflect.apply`, and Worker construction through `new` or `Reflect.construct`.
It resolves literal property names and chains of `globalThis` or `self` qualifiers.
Computed names, cross-module aliasing,
comma expressions such as `(0, self.postMessage)(0)`, and higher-order calls
such as `Function.prototype.call.call(...)` are outside the analysis.
The import graph follows runtime declarations and literal dynamic imports,
including template literals without substitutions. Type-only imports and
exports are erased edges.

The kernel-side OPFS listener runs in the dedicated VFS kernel Worker and
receives messages from the separate OPFS I/O Worker. The default module Worker
launcher runs in the trusted embedding realm and uses that realm's constructor.

The TypeScript source check also rejects direct construction through the live
`MessageChannel` and `BroadcastChannel` globals in runtime code. The dedicated
VFS, GPU and preview service workers run in their own realms and are exempt.

Terminal modules remain enforced even when an individual entry point is intended for a
trusted host. Their runtime graph is reachable from guest bootstrap imports, and their
closures and buffers carry process authority:

| Enforced module                | Authority role                                                                                                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser/preview1-socket.ts`   | Socket descriptions retain their handle, captured request-port hooks and descriptor flags in the guest worker. Payload copies use captured typed-array helpers. |
| `proc/terminal-lifetime.ts`    | Guest-realm counted admission and leave, plus tagged incarnation capture, revocation and native-stop acknowledgement.                                           |
| `browser/terminal/state.ts`    | Shared Session gate, membership/selection authority, original turns and interrupted-owner capture.                                                              |
| `browser/terminal-input.ts`    | Private input ring, lock/cursor state, acquisition tokens and poison state. Copies and subviews use captured helpers.                                           |
| `browser/terminal-lifetime.ts` | Captured terminal identities, input views and stop closures. Private collections use captured append and indexed traversal.                                     |

`proc/observation.ts` is checked alongside `proc/outcome.ts` and `proc/directory.ts`.
Its source variants, tokens, views, branded unwinds, and acquisition callbacks use captured
constructors, atomics, and WeakMap operations. Token expiry grants no producer authority.

Terminal identity/context, policy/turn, attachment/authority, input and process-lifetime
handles are named private types in the checker. None of these modules is classified as a
page-only trusted implementation, and no payload exception exempts their private buffers
or collections.

The installed command entry and its owner map stay on the page. Guest transports carry only
their command's shared rollback report. It identifies the producing image and exact spawn
intent or staged exec generation, with a bounded copy of the error text. The guest writes it
with captured atomics before dropping its transfer fence. A tagged cell for the process slot carries the
staged exec generation until the broker confirms transfer or discard.

The page-only supervisor, table, registry, broker and lazy facade are named in
`trustedModules`. The Node WASI descriptor adapter is also trusted because it is an explicit
Node embedding leaf and is not imported by the guest bootstrap. `WorkerPipeBroker` alone is
page-owned; the codec and endpoint adapters in the same file remain checked. The intrinsic module is a manually
reviewed capture-time trust root; its native-conversion arguments are also checked.
The VFS kernel Worker, its engine, lane dispatcher and storage drivers are not
guest-realm implementations; guests reach them only through their kernel lane. The guest-memory view helper is payload-only, not
a place to store process buffers.

The guard rejects live Atomics/Object/Reflect/Proxy operations on inferred private
values, mutable native view/collection operations and getters, detached builtin
aliases, Function call/apply/bind exposure, private iteration/species paths,
live identity/timer/host-send globals, and prototyped literal arguments to native
conversion. It accepts captured helpers, indexed traversal, ordinary payload arrays and
runtime-owned methods. The deliberately unsafe examples in
`tests/fixtures/private-authority-cases.ts` are parsed, never executed.

Run the focused guard with:

```sh
bun test ./tests/intrinsics-boundary.test.ts
bun tooling/private-authority.ts
```

`bun test ./tests` and the existing CI `bun test` discover the guard automatically;
there is no optional flag that disables production findings. The test also
requires unsafe examples to be rejected and safe examples to remain accepted.
The checker closes its compiler API process and snapshot in `finally` blocks;
it writes no build outputs or temporary projects.

## Explicit payload boundaries

`payloadExceptions` matches **file, owning function, rule and exact expression**.
It contains no whole-file or wildcard suppression. The allowed cases are:

| Owner                                      | Payload-only operation                                                                          | Why it carries no private authority                                                                                             |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Worker bootstrap `output`, `write`, `post` | Read `data.buffer` / `data.length`                                                              | Guest stdout/stderr bytes, not directory, signal or endpoint buffers.                                                           |
| Terminal codec `import.write`              | Count/iterate terminal chunks, allocate an outbound byte array, copy payload, read byte lengths | These values are guest iovecs and fresh output bytes. The separate WeakMap of Stream provenance is private and remains checked. |

`ProcessABI.span` and `ProcessABI.view` are additionally named payload-return
boundaries: their views point into the guest's WebAssembly memory, not process
control buffers. Poll output callbacks writing those guest views therefore do
not become private callbacks merely because they use a DataView.

An exception is a provenance statement, not a convenience for a failing test.
Before adding one, establish the caller and backing buffer, show that no private
receiver, element or closure crosses the operation, document the reason here,
and keep the exception as narrow as the expression permits. If an ordinary
payload operation also receives private state, capture its builtin instead.

## Scope and proof limits

The optional `scanAuthorityProject(root, [], true)` audit includes reachable
dependency implementations. It is for extending the boundary deliberately;
filesystem protocol/shared storage, shared open-file offsets, WASI notification
words and diagnostic byte copying are not silently grandfathered into the
process enforcement set. An audit finding needs classification as private
control authority or guest/file payload before deciding its fix.

Local AST inference is not a full information-flow proof. Erased `any`/`unknown`
values, computed dynamic names, unusual destructuring, cross-module aliasing and
custom iterator behavior still require review. It is deliberately not a sandbox
or a substitute for runtime evidence. TypeScript's unstable semantic API is not
used for inference: its tuple serialization currently fails on real process ABI
code. Keep transparent browser observers as the end-to-end proof: poison native
entry points while delegating to the originals, confirm positive canaries, and
require zero private-authority observations during real process lifecycles.

## Trusted page commands

`proc/command-runner.ts` and `proc/command-stdio.ts` run only on the page and are lazy-loaded for host commands. Their trusted-module classification does not extend to guest bootstrap. The command context borrows asynchronous stdio and copied root-local process data. It never receives the descriptor table, filesystem connection, process service, or raw supervisor. Host commands remain trusted JavaScript in the page realm, not a sandbox.

Delegated command signals are broker-created closures bound to the actual admitted holder, its root record, the root controller's captured package grant, and the target found at delivery. No command field supplies an anchor or a caller PID. Installation alone grants nothing. Root-local copied queries and a `send` method are the only process operations in the command context. The existing guest authority checks are unchanged.

## Internal threaded process boundary

The source-admitted threaded path keeps `thread/runtime-owner.ts` on the page and
`thread/service-worker.ts` with `thread/service.ts` in the dedicated canonical service
Worker. Neither executes guest code. The guest entry, imports, terminal adapter and
lane implementation are checked through the `thread/guest-bootstrap.ts` root. This
classification does not exempt their buffers, collections or callbacks.

Argument and environment byte arrays are copied immutable launch payload, not process
controls. Their construction and byte-length reads still use captured array and typed-array
operations. Terminal wait timers use captured scheduling and cancellation functions because
the callbacks retain private wait ownership. No payload exception is added for either path.

## Operation diagnostics

The broker gives the built-in Preview 1 Worker a private recorder binding in
its bootstrap envelope. The binding never enters an executor request or a
filesystem identity. The Worker recorder uses captured
intrinsics. Each mutable reusable cell pairs its capture tag and scalar value
in one atomic word, so a retired producer cannot update a reused row. The page
returns copied observation fields and keeps the correlation ID private.

## GPU guest boundary

`browser/display/guest.ts`, `browser/display/surface-info.ts`, `browser/gpu/guest.ts`,
`browser/gpu/ring.ts` and `browser/gpu/transport.ts` are checked guest-reachable implementations. The inventory names
`GraphicsConnection`, `GraphicsGrant`, `GraphicsOpen`, `GuestGpuConnection`, `RecordRing`,
`RingWriter`, `PayloadDirectory`, `LogicalAppend` and `LogicalReader` as private authority. Launch ports and their
native send/close methods are captured before executor hooks or guest execution. Fixed GPU
controls use the installed shared-control allocator before construction. Each launch also borrows
a fixed 64-byte revocation cell allocated and counted by the page owner. Guest imports capture
its view before executor hooks. A revoke is observable even before an open message reaches the
page. Open then settles its own controls without requiring a port reply. The cell stays owned
through physical process cleanup and follows the existing conservative ledger lifetime. Views, ring copies,
collection access and waits use the existing reviewed intrinsic captures. No payload exception
is added for GPU control buffers.

The display owner runs only on the page. GPU service, scheduler, replay, object table, completion
owner, descriptor lowering and native presenters run only in the dedicated responsive service
Worker. Guest bundle-graph tests reject paths to those implementations, including dynamic paths.
The visible canvas and bitmaprenderer context stay strongly owned by that service after guest
exit. Device-backed frame textures and private presentation canvases do not.

The fixed GPU payload directory is guest-reachable checked code. Its full-width slot atomics,
DataView reads and payload copies use captured intrinsics. The command publication remains
the terminal selector; the payload header only mirrors its winner. Payload handles name slots
within the supplied connection, not a global provenance domain. No payload exception is added.

The display service-reader fence, grant frame lease, physical command adapter and launch receipt
retention modules are trusted page/service implementations. Guest bundle checks reject every
path to them. Bootstrap carries the private exact-service fence only to the dedicated GPU Worker.
The join proof is an allocation-local object identity, with no exported constructor. The signed
admission word uses captured atomics and constructors. [GPU service reader lifetime](architecture.md#gpu-service-reader-lifetime)
describes the separate reader, normal grant acknowledgement and retained allocation obligations.

## Translated private network

The lazy network factory and its mutable nonshared buffer execute only in the trusted page realm. The loader fixes the sole OS import to Unsupported. Factory exports, buffer and scratch views never enter a guest capability or message. Both owners return copied outputs and refresh views after growth. Guest graph checks exclude the factory, owner, namespace and loader, including dynamic imports. A terminal throw discards the export object and retires JavaScript sockets without reentering Rust. External runtime capabilities retain their existing policy.
