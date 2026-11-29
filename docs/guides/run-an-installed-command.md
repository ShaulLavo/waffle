# Run an installed Wasm command

Call `runtime.run` to run an installed program and collect its output.
Use `runtime.spawn` when you need a handle for sending signals while the command runs.

The example uses `cat` from `@waffle-os/coreutils`. Add Waffle's plugin to your Vite config.
It configures the worker build and sends the isolation headers in dev and preview.

```ts
import { defineConfig } from "vite";
import { waffle } from "@waffle-os/runtime/vite";

export default defineConfig({ plugins: [waffle()] });
```

```ts
import { createRuntime, type Runtime } from "@waffle-os/runtime";
import { coreutils } from "@waffle-os/coreutils";

const runtime = createRuntime();

async function copyLine(runtime: Runtime): Promise<string> {
  await runtime.programs.onDemand(coreutils.pick("cat"));
  const { exit, stdout } = await runtime.run("/usr/bin/cat", [], {
    stdin: new TextEncoder().encode("hello from cat\n"),
    deadlineMs: 10_000,
  });
  if (exit?.kind !== "exited" || exit.code !== 0 || stdout.truncated)
    throw new Error("cat did not copy the full line");
  return new TextDecoder().decode(stdout.bytes);
}

const line = await copyLine(runtime);
```

`line` contains `"hello from cat\n"`. Use the same runtime for later commands. Its owner calls
`runtime.dispose()` when the page no longer needs it.

## Inputs and authority

Pass an absolute executable path. Waffle prepends it to `args` and applies any registered
argument override. `cwd` defaults to `/`, and `env` defaults to an empty record. Waffle snapshots
the arguments, environment, and input bytes at the call.

The command gets a root preopen on the runtime filesystem and inherits the selected standard descriptors. Omitted stdin reads as
EOF. To leave a descriptor unbound, pass `"closed"` for that descriptor.

The command and its descendants can start and replace images only through registrations that
provide Wasm bytes and a guest adapter. The same rule applies through filesystem aliases.
The first command activates the process service and loads its Wasm bytes.

### Compiled modules

Pass `programs: "guest"` to also admit programs registered as a compiled `WebAssembly.Module`
with `cooperative: true`, such as a language runtime that ships its own adapter. The rule covers
the first process, its descendants and every `exec`. Host commands and registered scripts stay
refused, so the tree still runs only guest code.

```ts
const command = runtime.spawn("/bin/interpreter", ["/srv/main.js"], {
  programs: "guest",
  stdin: input.readable,
  stdout: { limitBytes: 0, onChunk: (bytes) => void received.push(bytes) },
});
```

Waffle did not instrument a compiled module, so it cannot interrupt one. `kill()`, signal 9 and
`deadlineMs` select the outcome, revoke the process's descriptors and end its Worker. A module
that polls for signals or blocks in a host call stops at once. A module spinning in a loop that
never calls the host keeps its thread until the browser ends the Worker, and Safari can let such
a loop run on after `Worker.terminate()`. Admit only modules whose adapter polls.

### When the first process ends

By default a command waits for every descendant, so a first process that exits while a child
still runs leaves `result` pending. Pass `onLeaderExit: "stop"` to stop the rest of the tree as
`kill()` would once the first process has its outcome. The result keeps that outcome and reports
no `stopRequested`. Use it for a supervisor whose children are useless without it.

## Output and completion

Captured stdout and stderr, and stdin when it reads end of file, are pipes, so `isatty` is false
in the command, as on Unix. Pass `terminal: true` to present them as a terminal instead.

Waffle captures the first 64 KiB of stdout and stderr by default. Set `limitBytes` on either
output to change its cap. A zero cap discards capture. Each output reports `truncated` separately
from the exit result. An optional synchronous `onChunk` callback receives owned chunks as they
arrive, including bytes past the capture cap. For stdin streams, Waffle pulls one chunk at a
time and cancels the stream if stdin closes before it finishes.

The result preserves the leader's `exited`, `signaled`, or `start-failed` outcome.
`command.signal(n)` dispatches to the initial job. `command.kill()` and signal 9 stop the
command's process tree. `deadlineMs` requests that same stop when the elapsed time expires.
The first stop request is reported as `stopRequested`. If it wins before reserving the
leader, `exit` is `null`.

`kill()` returns the same promise as `result`. The promise settles after Waffle joins the
command's descendants and their native and I/O cleanup, drains committed output, and retires
the page root. Setup errors, user I/O errors, runtime disposal, and unconfirmed cleanup reject
the promise.
