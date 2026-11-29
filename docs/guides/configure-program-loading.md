# Configure program loading

Choose the programs your page installs. Unlisted programs are absent. Waffle never searches a remote catalog or creates an interpreter to satisfy a missing command.

```ts
import { createRuntime } from "@waffle-os/runtime";
import { coreutils } from "waffle-coreutils";
import { ripgrep } from "waffle-ripgrep";
import { sed } from "waffle-sed";
import { findutils } from "waffle-findutils";

const runtime = createRuntime({
  programs: { preload: [coreutils.pick("ls", "cat", "echo")], onDemand: [ripgrep, sed, findutils] },
});
await runtime.programs.ready;
await runtime.programs.preload("rg");
```

These last three lines are a complete playground startup example after the imports. They do not change any existing playground's policy.

`createRuntime` returns synchronously. `programs.ready` waits for the configured markers, registrations, payload preparation, and preload compilation. Await it before enabling commands that require those preloads. A rejected preload leaves its program registered with an error state. Retry with `preload`. The original startup promise keeps its original result. The process service waits for initial metadata registration, not for unrelated preloads.

`onDemand` writes markers and registers executable metadata. Lookup, including aliases and missing names, does not fetch or compile programs. The first execution prepares and compiles its program. Both preload and execution use Waffle's interrupt rewriter. Preloading does not launch a process or instantiate a guest.

To schedule work during idle time, call `preload` from your own idle callback and handle its promise. Waffle adds no implicit idle scheduler.

## Add programs after startup

```ts
import { base } from "waffle-base";

await runtime.programs.onDemand(coreutils.pick("wc"));
await runtime.programs.preload(sed);
await runtime.programs.onDemand(base);
```

A family installs all of its programs. A pick installs only the named programs and their aliases. `base` selects all five ordinary families. It excludes Python and Git. Picks and base retain each original family definition and payload owner. Readding that same definition is idempotent. A different package identity or definition claiming an occupied path rejects before changing files.

`preload` accepts package definitions to add and load, or names and absolute paths already installed in the collection. A bare name is the canonical path's final component. An uninstalled name rejects without fetching. Concurrent preload and execution share the existing registration's module promise. A failed attempt can be retried.

The default launcher uses Waffle's preview1 worker. Set `programs.launcher` when your embedder supplies its own launcher. No worker starts during preload.

## Bound URL downloads and cancel loading

A program declared with `wasm: URL` has a default download limit of 256 MiB. Set
`maxDownloadBytes` on that program to a positive safe integer to choose another limit.
Waffle rejects an advertised `Content-Length` above the limit before reading the body.
It also counts actual streamed bytes, including when the header is missing or inaccurate,
and cancels the unread body on overflow or HTTP failure. The limit bounds accepted response
bytes, not peak memory during download, rewriting or compilation. Stream chunks, buffer
growth and the runtime's source snapshot can add memory above that limit. Custom `source()` and
`script.source()` loaders own their resource limits.

The installation owns a URL download's abort signal. Concurrent preload, execution and
aliases share the existing module load. Canceling one execution does not abort a load
another consumer needs. Removing the program, disposing its installation or disposing the
runtime aborts its URL fetch, including while waiting for headers or body bytes. An
`installPrograms` caller can also abort its installation with `options.signal`.

Removal waits for the fetch and body cancellation to settle before releasing ownership.
A custom fetch or loader that ignores cancellation, or a body whose cancellation never
settles, keeps removal pending. Custom loader signatures and physical-settlement holds
are unchanged. Cleanup errors do not replace a download's primary failure.

There are no automatic retries, including for HTTP errors, network errors and aborts
wrapped in a `TypeError` cause. After a failed attempt settles, an explicit preload or
execution can try again while the installation remains live. An aborted installation
cannot restart a fetch. Oversized or failed downloads never reach compilation or the
admitted-byte cache. Invalid Wasm still fails normal admission, and the existing admitted
cache verification and repair policy is unchanged.

## Inspect and remove programs

```ts
const rg = runtime.programs.get("rg");
if (rg) await rg.preload();
for (const program of runtime.programs) console.log(program.name, program.mode, program.state);
await rg?.remove();
```

The collection is iterable and has `forEach`. `status()` returns its current handles. A handle's desired `mode` is `onDemand` or `preload`. Its actual `state.kind` is `registered`, `preparing`, `loaded`, `error`, or `removed`. An error state also contains `error`. Switching a loaded program to on-demand mode does not discard its compiled module.

Removal closes new loading immediately, removes unchanged owned files, and waits for in-flight loads and physically stopped consumers. It does not kill running processes. A retiring program keeps its path reserved until removal completes. Await removal before readding it. An old handle cannot preload or remove its replacement. The last selected member releases its family's payload. `runtime.dispose()` stops its owned consumers through the existing fences and releases collection-owned payloads before closing the filesystem.

A program already accepted before removal may still need to finish or report cancellation. Files that another writer replaced are not owned by the installation and survive removal. A persistent marker reused from a previous page remains on disk but is not registered after removal.

## Declare optional interpreters

Python is a runtime-bound package because it owns standard-library files.

```ts
import { createPythonPackage } from "@waffle-os/python";
const python = createPythonPackage(runtime);
await runtime.programs.onDemand(python);
```

Git is a script package. Register your interpreter and its regular executable file explicitly before using Git.

```ts
import { createGitPackage } from "waffle-git/program";
const git = createGitPackage({ interpreter: "/bin/bun" });
await runtime.programs.onDemand(git);
```

Git lookup checks the declared interpreter's live registration without fetching Git's script, preparing a payload, or loading the interpreter. Git preload and execution prepare the script and resolve that existing interpreter. Its registered adapter launches the process. No hidden Bun or Python instance is created. A missing interpreter produces normal missing-executable admission.

The lower-level `registerProgram` and `installPrograms` APIs remain available for caller-driven registration and installation. They do not implicitly install base. The collection does not own registrations created outside it. Live filesystem admission still governs all execution, including symlinks, user-written shebang scripts, deleted markers, and non-runnable files.

## Publish family metadata

Family packages create their catalog with `defineProgramPackage` from `@waffle-os/runtime/programs`. The entry can describe a family without starting a runtime. Bun can read its source before preparing Node exports. Node consumers use the prepared catalog module. Picks preserve the same package identity across source and prepared entrypoints.

## Install trusted host commands

A command definition loads a page-thread function instead of Wasm bytes. Installation and access checks do not load it. Aliases, picks, preload, and concurrent execution share the definition's lazy loader. A failed load can be retried.

```ts
import { defineProgramPackage } from "@waffle-os/runtime/programs";

const commands = defineProgramPackage({
  name: "page-tools",
  programs: [
    {
      path: "/usr/bin/hello",
      aliases: ["/bin/hello"],
      command: {
        load:
          async () =>
          async ({ stdout }) => {
            await stdout.write(new TextEncoder().encode("hello\n"));
            return 0;
          },
      },
    },
  ],
});
await runtime.programs.onDemand(commands);
```

The context has the real PID, original parent PID, a copied request, asynchronous stdin/stdout/stderr, root-local copied process rows, and an abort signal. It has no module, launcher, process service, or runtime owner. File redirections use the admitted process's filesystem identity. Pipe and terminal I/O apply backpressure. An uncaught `EPIPE` takes the default SIGPIPE action. Other uncaught errors and invalid exit codes produce exit 126. Valid exit codes are integers from 0 to 255.

Host commands are trusted page code, not sandboxed guests. Cancellation aborts the signal and revokes borrowed capabilities immediately. It cannot preempt JavaScript. The command's physical stop waits for its callback and every admitted I/O operation to settle or fence. A callback that ignores abort keeps its package hold and prevents runtime disposal from completing. No timeout changes that result.

Removal closes new admission synchronously but does not kill running commands. It waits for lazy preparation and physical stop before releasing package resources. Declared script packages still require a module interpreter. A user-written shebang may name a command and receives the normal argv rewrite.

## Grant sibling signaling explicitly

A package that requests `command.signals: "delegated"` still receives no signal authority by default. The actual root controller must opt in with the same package identity that the collection installs:

```ts
await service.adoptRuntimeRoot(root, {
  signalDelegation: { packages: [trustedCommands] },
});
```

The broker copies the package identities at root adoption. Picks preserve the original package identity. A different package at the same path does not inherit trust. A command cannot choose its root or act as its parent.

A granted command receives `signals.send(pid, signal)`. It returns `"sent"` only for a live process under its captured root, excluding the anchor root itself. Other results are `"missing"`, `"denied"`, and `"revoked"`. It validates the current runtime signal set before lookup. Signal zero, signals 32 and 33, and values outside 1 through 64 are invalid. Stop signals 19 through 22 are unsupported.

Exit, installation removal, root exit, and runtime disposal revoke retained grants. Process queries stay root-local whether or not signaling is granted. Ordinary guest self-and-descendant signaling policy is unchanged.
