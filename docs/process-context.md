# Runtime process identity

`createRuntime({ hostIdentity })` accepts the identity of the runtime host. All three fields are required when configured.

| Field      | Meaning                                                                                             |
| ---------- | --------------------------------------------------------------------------------------------------- |
| `uid`      | Host-supplied runtime user ID, an integer from 0 through 4294967294.                                |
| `euid`     | Host-supplied runtime effective user ID, in the same range. It need not equal `uid`.                |
| `hostname` | Host-supplied runtime hostname. Empty names, ASCII whitespace, and control characters are rejected. |

The embedder obtains these values from its actual host or explicitly establishes them as its runtime's identity. Waffle cannot discover a browser user's operating-system credentials or machine hostname. The web origin, build machine, guest environment, and random IDs are not identity sources. Configuring these values does not grant filesystem permissions or implement user switching.

Omitting `hostIdentity` produces `runtime.hostIdentity === null`. Adapters must report unsupported identity when they need UID, EUID, or hostname and the host is absent. Waffle never supplies `0`, the browser origin, or `localhost` as a substitute. Explicitly configured UID or EUID 0 remains valid.

## Process metadata

`GuestLauncher` receives `RuntimeProcessContext`, the existing process context plus immutable execution `identity` metadata:

```ts
interface RuntimeProcessIdentity {
  readonly pid: number;
  readonly parentPid: number;
  readonly host: RuntimeHostIdentity | null;
}
```

`pid` and `parentPid` come from Waffle's process table. A root's actual parent is 0, which denotes no parent in this runtime. Child ancestry remains the actual spawning process, including after its parent exits. These IDs are runtime process IDs, not browser or native OS process IDs.

The page snapshots host configuration when it creates the runtime. Mutating the caller's object cannot change launched or future processes. Broker-launched workers receive that same host identity regardless of adapter request fields, child environment variables, or adapter-specific spawn data. Waffle does not implement credential changes, so descendants inherit the runtime host identity.

The separate `processIdentity: LogicalProcessIdentity` holds immutable logical
`{ pid, parentPid }` metadata. Roots use their reserved execution PID and parent 0.
An ordinary child receives its fresh execution PID and its caller's logical PID as
parent. A `processKind: "thread"` admission copies the caller's whole logical pair.
Nested threads therefore retain the same parent. Leader exit and execution-row
collection do not change the pair or keep the leader's resources alive.

`identity`, lifecycle `pid`/`parentPid`, jobs, waits, signals and descriptor authority
continue to use execution IDs. `HostCommandContext.processIdentity` also provides a
frozen copied logical pair. These numbers grant no cross-member access.

## Worker adapters and externally launched roots

`WorkerSetupContext.identity` exposes the worker's immutable process identity. Bootstrap reads its PID and parent PID from the admitted `runtimeProcess` shared transport. Without that transport, `identity` is null; bootstrap cannot invent ancestry.
`WorkerSetupContext.processIdentity` separately exposes the frozen admitted logical
pair and is also null without a transport.

An adapter that launches an interactive root directly passes the owning page's host identity alongside its real transport:

```ts
worker.postMessage(
  {
    module,
    args,
    env,
    filesystem,
    runtimeProcess,
    hostIdentity: runtime.hostIdentity,
  },
  [filesystem.port],
);
```

Broker launches set `hostIdentity` themselves. Adapter callbacks can read `context.identity` without editing `proc/types.ts` or adding a second runtime. Guest-specific UID, EUID and hostname imports remain the guest adapter's responsibility. Logical process queries use the common process ABI described in [Host ABI](host-abi.md). Waffle's preview1 ABI gains no invented POSIX imports.

## Identity helpers

`@waffle-os/runtime/adapter/host` exports the identity types and `createProcessIdentity`. These dependency-free helpers support custom adapters without loading the process supervisor. The page facade still loads process implementation only when its process service is requested.

## Verification scope

`tests/runtime-process-context.test.ts` changes configured UID, EUID, and hostname and checks values stored by an original Wasm fixture. It verifies real shared-directory ancestry, unavailable host identity, frozen snapshots, and rejection of adapter and environment overrides. Its in-process Worker fixture runs the actual broker and bootstrap. It is not a native-browser campaign or a Shell compatibility-score claim. Shell must adopt the API and wire its own guest imports before its automatic variables can use these values.

## Page-thread command contexts

`HostCommandContext` is distinct from `ProcessContext`. It contains no `WebAssembly.Module` and no adapter key. Its request and process-query rows contain copied metadata, never descriptors, environment from other processes, shared process controls, or a supervisor. Queries contain only live admitted processes under the command's captured root. The runner calls the normal executable-entry boundary and uses the existing signal and exit paths.

The runner owns its task and asynchronous stdio until physical cleanup completes. Logical exit revokes capabilities and aborts the callback's signal. A page callback may still be running after that point. Package removal and runtime disposal retain the callback and admitted I/O instead of treating logical exit as proof of physical stop.
