// Install program packages (coreutils, sed, python, ...) on a page Runtime. Installing writes one
// small marker file per path and registers it; nothing is fetched, prepared or compiled until
// the first exec.
import type { GuestLauncher, PreparedReceipt, Runtime, ProgramLoadState } from "../runtime.js";
import { packageIdentity } from "./catalog.js";
import { fetchWasm } from "./download.js";
import type { HostCommandDefinition } from "../proc/command.js";
import type { RegisteredCommand } from "../proc/registry.js";
import { ProgramLoadKind, type ProcessHandle } from "../proc/types.js";
import {
  interpreterLaunchers,
  runtimeInterpreterLaunchers,
  trustedLaunchers,
} from "../browser/command-owner.js";
import {
  getProgramFsOwner,
  type ProgramFileIdentity,
  type ProgramFileRevision,
  type ProgramFsOwner,
} from "./fs-owner.js";
import { ExecutableBindingConflictError, type ExecutableBindingToken } from "../proc/bindings.js";
import { programLauncher } from "./preview1.js";
import { reflectApply } from "../proc/intrinsics/core.js";
import { NodeKinds } from "../core/node-kinds.js";

/** One program package: its WASI programs and the absolute paths they are installed at. */
export interface ProgramPackage {
  /** Package name, recorded in each marker file, for example "coreutils". */
  readonly name: string;
  readonly programs: readonly PackageProgram[];
  /** Aggregate membership retains the original families and their payload ownership. */
  readonly packages?: readonly ProgramPackage[];
  /** Release what the package prepared itself, such as a standard library on the filesystem.
   * Runs once per installation, after its markers are gone and every process that loaded or
   * launched one of its programs has physically stopped. */
  readonly dispose?: () => Promise<void>;
}

export interface SignalDelegation {
  readonly packages: readonly ProgramPackage[];
}

export type ProgramLaunch = (
  context: Parameters<GuestLauncher>[0],
  service: Parameters<GuestLauncher>[1],
  fallback: GuestLauncher,
) => ReturnType<GuestLauncher>;

export { defineProgramPackage, type ProgramCatalog } from "./catalog.js";
export type { GuestLauncher, PreparedReceipt, ProgramDefinition } from "../runtime.js";
export type {
  ProgramHandle,
  ProgramMode,
  ProgramState,
  RuntimePrograms,
  ProgramsOptions,
} from "./collection.js";

export type PackageProgram = {
  /** Canonical absolute path, for example /usr/bin/ls. */
  readonly path: string;
  /** More absolute paths that run the same program, for example /bin/ls. */
  readonly aliases?: readonly string[];
  /** Replaces only argv[0] at launch; the rest of argv, env, cwd and descriptors pass through. */
  readonly argv0?: string;
} & (
  | {
      /** The program's WASI preview1 module, fetched on first exec. Write it as
       * `new URL("./ls.wasm", import.meta.url)` so bundlers emit the asset. */
      readonly launch?: ProgramLaunch;
      readonly command?: never;
      readonly wasm: URL;
      /** Maximum downloaded response bytes. Defaults to 256 MiB, checked before compilation. */
      readonly maxDownloadBytes?: number;
      /** The receipt of a module the build already prepared with `wafflify process`. */
      readonly prepared?: PreparedReceipt;
      readonly source?: never;
      readonly script?: never;
    }
  | {
      /** Called on first exec, not at install, and again only after a failure. It may prepare
       * files the program needs before returning its Wasm bytes. */
      readonly launch?: ProgramLaunch;
      readonly command?: never;
      readonly source: () => Promise<Uint8Array>;
      /** The receipt of a module the build already prepared with `wafflify process`. */
      readonly prepared?: PreparedReceipt;
      readonly wasm?: never;
      readonly maxDownloadBytes?: never;
      readonly script?: never;
    }
  | {
      readonly launch?: ProgramLaunch;
      readonly command?: never;
      readonly script: { readonly interpreter: string; readonly source: () => Promise<string> };
      readonly wasm?: never;
      readonly maxDownloadBytes?: never;
      readonly source?: never;
      readonly prepared?: never;
    }
  | {
      readonly command: HostCommandDefinition;
      readonly wasm?: never;
      readonly maxDownloadBytes?: never;
      readonly source?: never;
      readonly prepared?: never;
      readonly script?: never;
      readonly launch?: never;
    }
);

export interface InstallProgramsOptions {
  /** Cancels new loads and launches immediately, including while marker writes are pending. */
  readonly signal?: AbortSignal;
  /** Starts a process for each exec, for example a launcher using Waffle's preview1 worker.
   * The installation registers its own adapters around it. */
  readonly launcher?: GuestLauncher;
  readonly onLoad?: (program: PackageProgram, state: ProgramLoadState) => void;
  readonly launchInterpreter?: (
    interpreter: string,
    context: Parameters<GuestLauncher>[0],
    service: Parameters<GuestLauncher>[1],
  ) => ReturnType<GuestLauncher>;
}

export interface ProgramInstallation {
  /** Directories holding the installed programs, in manifest order. Put these on PATH. */
  readonly path: readonly string[];
  /** Every installed executable path, canonical paths and aliases. */
  readonly executables: readonly string[];
  /** Uninstall. New execs fail at once: markers are removed and new loads refused. It then waits
   * for running processes of these programs to stop (it doesn't stop them), runs each package's
   * dispose hook, and only then releases the paths, so a reinstall can't race the cleanup.
   * Runtime.dispose stops the processes but doesn't run package hooks. */
  dispose(): Promise<void>;
}

export class ProgramConflictError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`Cannot install program at ${path}: ${reason}`);
    this.name = "ProgramConflictError";
  }
}

export class ProgramRollbackError extends AggregateError {
  constructor(errors: Iterable<unknown>, message = "Program rollback failed") {
    super(errors, message);
    this.name = "ProgramRollbackError";
  }
}

interface Entry {
  readonly path: string;
  readonly ownerGroupId: symbol;
  readonly initialMarker: Uint8Array;
  marker: Uint8Array;
  revision?: ProgramFileRevision;
  binding?: ExecutableBindingToken;
  readonly program: PackageProgram;
  readonly source: (() => Promise<Uint8Array>) | undefined;
  readonly command: RegisteredCommand | undefined;
  readonly argv0: string | undefined;
  readonly launch: ProgramLaunch | undefined;
  /** A script with no hook whose launch is the runtime's dispatch to its admitted interpreter. */
  readonly interpreterDispatch: boolean;
}

interface PublishedScriptRevision {
  readonly revision: ProgramFileRevision;
  readonly bytes: Uint8Array;
}

interface Installed {
  readonly runtime: Runtime;
  readonly fsOwner: ProgramFsOwner;
  readonly packages: readonly ProgramPackage[];
  readonly activity: Activity;
  readonly admission: AbortController;
  readonly leases: Array<() => void>;
  readonly created: Entry[];
  readonly borrowedMaterialized: Entry[];
  readonly publishedByFileId: Map<ProgramFileIdentity, PublishedScriptRevision>;
}

/** Loads and launched processes of one installation, and the fence that waits them out. */
class Activity {
  closing = false;
  fenced = false;
  private active = 0;
  private failure: { readonly error: unknown } | undefined;
  private readonly idle: Array<() => void> = [];

  enter(): () => void {
    this.active++;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      if (--this.active === 0) for (const resolve of this.idle.splice(0)) resolve();
    };
  }

  fail(error: unknown): never {
    this.failure ??= { error };
    for (const resolve of this.idle.splice(0)) resolve();
    throw error;
  }

  async fence(): Promise<void> {
    while (this.active && !this.failure)
      await new Promise<void>((resolve) => this.idle.push(resolve));
    if (this.failure) throw this.failure.error;
    this.fenced = true;
  }
}

const encoder = new TextEncoder();
let installs = 0;

/** Install every program of the given packages. Fails before any change when two programs
 * claim one path; rolls back fully when a path is taken or a filesystem write fails. */
export async function installPrograms(
  runtime: Runtime,
  packages: readonly ProgramPackage[],
  given: InstallProgramsOptions = {},
): Promise<ProgramInstallation> {
  if (runtime.disposed) throw new Error("Runtime is disposed");
  // Read each option once: the launcher installed is the one the trust decision saw.
  const { signal, launcher, onLoad, launchInterpreter } = given;
  const options: InstallProgramsOptions = { signal, launcher, onLoad, launchInterpreter };
  const fsOwner = getProgramFsOwner(runtime);
  const activity = new Activity();
  const admission = new AbortController();
  const entries = programEntries(packages, activity, { ...options, signal: admission.signal });
  const installed: Installed = {
    runtime,
    fsOwner,
    packages,
    activity,
    admission,
    leases: [],
    created: [],
    borrowedMaterialized: [],
    publishedByFileId: new Map(),
  };
  if (signal?.aborted) throw new Error("Program installation was cancelled");
  if (signal) {
    const close = () => {
      activity.closing = true;
      admission.abort();
    };
    signal.addEventListener("abort", close, { once: true });
    installed.leases.push(() => signal.removeEventListener("abort", close));
  }
  try {
    const adapters = registerAdapters(installed, entries, options);
    const preparations = new Map<PackageProgram, () => Promise<void>>();
    const observations = new Map<PackageProgram, (state: ProgramLoadState) => void>();
    for (const entry of entries) {
      const onLoad =
        observations.get(entry.program) ?? observeLoad(entry.program, activity, options.onLoad);
      observations.set(entry.program, onLoad);
      const definition = buildInstallDefinition(
        installed,
        entry,
        entries,
        adapters,
        preparations,
        onLoad,
      );
      const binding = reserveEntryBinding(fsOwner, entry, definition);
      entry.binding = binding;
      installed.leases.push(() => binding.dispose());
    }
    await provision(runtime, fsOwner, entries, installed.created);
    bindInstalledRevisions(entries);
  } catch (error) {
    return rollback(installed, error);
  }
  let disposal: Promise<void> | undefined;
  return {
    path: Array.from(new Set(entries.map((entry) => parentDirectory(entry.path)))),
    executables: entries.map((entry) => entry.path),
    dispose() {
      disposal ??= uninstall(installed).then((errors) => {
        if (errors.length) throw new ProgramRollbackError(errors, "Program uninstall failed");
      });
      return disposal;
    },
  };
}

function buildInstallDefinition(
  installed: Installed,
  entry: Entry,
  entries: readonly Entry[],
  adapters: Map<ProgramLaunch | undefined, Map<string | undefined, string>>,
  preparations: Map<PackageProgram, () => Promise<void>>,
  onLoad: (state: ProgramLoadState) => void,
): Parameters<Runtime["registerProgram"]>[1] {
  if (entry.command) return { command: entry.command, onLoad };
  const adapter = adapters.get(entry.launch)!.get(entry.argv0)!;
  if (entry.program.script) {
    return {
      adapter,
      script: {
        interpreter: entry.program.script.interpreter,
        prepare: scriptPreparation(installed, entry, entries, preparations),
      },
      onLoad,
    };
  }
  const prepared = entry.program.prepared;
  if (prepared === undefined) return { adapter, source: entry.source!, onLoad };
  return { adapter, source: entry.source!, prepared, onLoad };
}

function bindInstalledRevisions(entries: readonly Entry[]): void {
  for (const entry of entries) {
    if (!entry.revision || !entry.binding) {
      throw new ProgramConflictError(entry.path, "missing verified file revision");
    }
    bindOneEntryRevision(entry.path, entry.binding, entry.revision);
  }
}

function bindOneEntryRevision(
  path: string,
  binding: ExecutableBindingToken,
  revision: ProgramFileRevision,
): void {
  try {
    binding.bind(revision);
  } catch (error) {
    if (error instanceof ExecutableBindingConflictError) {
      throw new ProgramConflictError(path, error.message);
    }
    throw error;
  }
}

function programEntries(
  packages: readonly ProgramPackage[],
  activity: Activity,
  options: InstallProgramsOptions,
): Entry[] {
  const entries = packages.flatMap((pkg) =>
    pkg.programs.flatMap((program) => programPaths(pkg, program, activity, options)),
  );
  const claimed = new Set<string>();
  for (const { path } of entries) {
    if (claimed.has(path))
      throw new ProgramConflictError(path, "two programs in this install claim it");
    claimed.add(path);
  }
  return entries;
}

function programPaths(
  pkg: ProgramPackage,
  program: PackageProgram,
  activity: Activity,
  options: InstallProgramsOptions,
): Entry[] {
  if (program.argv0 !== undefined && typeof program.argv0 !== "string")
    throw new TypeError(`Program ${program.path} argv0 must be a string`);
  const source =
    program.script || program.command
      ? undefined
      : trackedSource(programLoader(program, options.signal), activity);
  const marker = encoder.encode(`waffle program: ${pkg.name} ${program.path}\n`);
  const command = program.command
    ? trackedCommand(
        program.command,
        packageIdentity(pkg),
        activity,
        options.signal,
        marker,
        program.argv0,
      )
    : undefined;
  const argv0 = program.argv0;
  // Read the hook once: the route classified here is the route that runs.
  const hook = program.launch;
  const script = program.script;
  const launch = script ? scriptLaunch(program, script, hook, options) : hook;
  const interpreterDispatch =
    script !== undefined &&
    hook === undefined &&
    options.launchInterpreter !== undefined &&
    runtimeInterpreterLaunchers.has(options.launchInterpreter);
  const ownerGroupId = Symbol(`${pkg.name}:${program.path}`);
  return [program.path].concat(program.aliases ?? []).map((path) => ({
    path,
    ownerGroupId,
    initialMarker: marker,
    marker,
    source,
    command,
    argv0,
    launch,
    interpreterDispatch,
    program,
  }));
}

function programLoader(program: PackageProgram, signal?: AbortSignal): () => Promise<Uint8Array> {
  if (program.wasm instanceof URL)
    return fetchWasm(new URL(program.wasm.href), signal, program.maxDownloadBytes);
  if (program.wasm === undefined && typeof program.source === "function") return program.source;
  throw new TypeError(`Program ${program.path} must give its wasm as a URL or a source loader`);
}

// One function per program, shared by its aliases, so the runtime compiles it once.
function trackedSource(load: () => Promise<Uint8Array>, activity: Activity) {
  return async () => {
    if (activity.closing) throw new Error("Program is being uninstalled");
    const leave = activity.enter();
    try {
      return await load();
    } finally {
      leave();
    }
  };
}

function trackedCommand(
  definition: HostCommandDefinition,
  owner: object,
  activity: Activity,
  admission: AbortSignal | undefined,
  marker: Uint8Array,
  argv0: string | undefined,
): RegisteredCommand {
  if (typeof definition.load !== "function") throw new TypeError("Command loader is required");
  return {
    owner,
    signals: definition.signals,
    admission,
    marker,
    retain: () => {
      if (activity.closing || activity.fenced) throw new Error("Program was uninstalled");
      return activity.enter();
    },
    load: async () => {
      if (activity.closing) throw new Error("Program is being uninstalled");
      const run = await definition.load();
      if (typeof run !== "function") throw new TypeError("Command loader must return a function");
      if (argv0 === undefined) return run;
      return (context) =>
        run(
          Object.freeze({
            ...context,
            request: Object.freeze({
              ...context.request,
              argv: Object.freeze([argv0].concat(context.request.argv.slice(1))),
            }),
          }),
        );
    },
  };
}

function registerAdapters(
  installed: Installed,
  entries: readonly Entry[],
  options: InstallProgramsOptions,
) {
  const custom = options.launcher;
  const launch = custom === undefined ? programLauncher(installed.runtime) : custom;
  if (typeof launch !== "function") throw new TypeError("Program launcher is required");
  const install = ++installs;
  const adapters = new Map<ProgramLaunch | undefined, Map<string | undefined, string>>();
  let serial = 0;
  for (const { argv0, launch: hook, command, interpreterDispatch } of entries) {
    if (command) continue;
    let group = adapters.get(hook);
    if (!group) adapters.set(hook, (group = new Map()));
    if (group.has(argv0)) continue;
    const name = `waffle:programs:${install}:${serial++}`;
    const launcher = trackedLauncher(launch, argv0, installed.activity, hook);
    // Waffle's own Preview 1 launch never hands the process service to embedder code.
    if (custom === undefined && hook === undefined) trustedLaunchers.add(launcher);
    if (interpreterDispatch) interpreterLaunchers.add(launcher);
    installed.leases.push(installed.runtime.registerAdapter(name, launcher));
    group.set(argv0, name);
  }
  return adapters;
}

function trackedLauncher(
  launch: GuestLauncher,
  argv0: string | undefined,
  activity: Activity,
  hook: ProgramLaunch | undefined,
): GuestLauncher {
  return async (context, service) => {
    if (activity.closing || activity.fenced) throw new Error("Program was uninstalled");
    const leave = activity.enter();
    let handle: ProcessHandle;
    try {
      const argv = argv0 === undefined ? undefined : [argv0].concat(context.request.argv.slice(1));
      const launched = argv ? { ...context, request: { ...context.request, argv } } : context;
      handle = await (hook ? hook(launched, service, launch) : launch(launched, service));
      if (!handle || typeof handle.terminate !== "function")
        throw new TypeError("Program launcher must return a process handle");
    } catch (error) {
      leave();
      throw error;
    }
    let stopping: Promise<void> | undefined;
    // The supervisor terminates every handle after the process's outcome is safe; that
    // physical stop, not the exit status, ends this process's hold on the package.
    return {
      terminate: () =>
        (stopping ??= Promise.resolve()
          .then(() => handle.terminate())
          .then(leave, (error: unknown) => activity.fail(error))),
    };
  };
}

function reserveEntryBinding(
  fsOwner: ProgramFsOwner,
  entry: Entry,
  definition: Parameters<Runtime["registerProgram"]>[1],
): ExecutableBindingToken {
  try {
    return fsOwner.reserveProgramBinding(entry.path, definition, entry.ownerGroupId);
  } catch (error) {
    if (error instanceof ExecutableBindingConflictError) {
      throw new ProgramConflictError(entry.path, error.message);
    }
    throw error;
  }
}

async function provision(
  runtime: Runtime,
  fsOwner: ProgramFsOwner,
  entries: readonly Entry[],
  created: Entry[],
) {
  const directories = new Set<string>();
  for (const entry of entries) {
    const existing = await runtime.filesystem.lookup(entry.path);
    if (existing) {
      // A matching marker survives from an earlier page on persistent storage. Reuse it,
      // but it never becomes this installation's to remove.
      const adopted =
        existing.kind === NodeKinds.FILE ? await adoptMarker(fsOwner, entry) : undefined;
      if (adopted) {
        entry.revision = adopted;
        continue;
      }
      throw new ProgramConflictError(entry.path, "another entry already exists");
    }
    const directory = parentDirectory(entry.path);
    if (!directories.has(directory)) await runtime.filesystem.mkdirp(directory);
    directories.add(directory);
    entry.revision = await fsOwner.writeFileExclusive(entry.path, entry.marker, { mode: 0o755 });
    created.push(entry);
  }
}

async function adoptMarker(
  fsOwner: ProgramFsOwner,
  entry: Entry,
): Promise<ProgramFileRevision | undefined> {
  const match = await fsOwner.matchFileContent(entry.path, entry.marker);
  if (!match.matched) return undefined;
  return { fileIdentity: match.file, contentVersion: match.contentVersion };
}

// The filesystem compares exact revision + bytes and removes in one step, so a file replaced
// or rewritten with identical bytes after the marker was written survives.
async function removeMarker(installed: Installed, entry: Entry): Promise<void> {
  if (installed.runtime.disposed || !entry.revision) return;
  await installed.fsOwner.removeFileIfMatches(entry.path, {
    ifContent: entry.marker,
    ifIdentity: entry.revision.fileIdentity,
    ifContentVersion: entry.revision.contentVersion,
  });
}

/** Shared by rollback and dispose. Paths stay registered until every step has finished. */
async function uninstall(installed: Installed): Promise<unknown[]> {
  const { runtime, activity } = installed;
  const errors: unknown[] = [];
  const collect = (failure: unknown) => {
    errors.push(failure);
  };
  activity.closing = true;
  installed.admission.abort();
  if (!runtime.disposed) {
    // Consume a failed install write's queued error before reading the tree back.
    await runtime.filesystem.drain().catch(collect);
    for (const entry of installed.created.toReversed())
      await removeMarker(installed, entry).catch(collect);
    await runtime.filesystem.drain().catch(collect);
  }
  try {
    await activity.fence();
  } catch (failure) {
    // Running loads or processes did not physically stop; skip borrowed restore, package
    // disposal and lease release so no reinstall can race live execution.
    if (!errors.length) throw failure;
    collect(failure);
    return errors;
  }
  await restoreBorrowedScripts(installed, collect);
  for (const { dispose } of installed.packages) {
    if (dispose) await Promise.resolve().then(dispose).catch(collect);
  }
  for (const lease of installed.leases.splice(0).toReversed()) {
    try {
      lease();
    } catch (failure) {
      collect(failure);
    }
  }
  return errors;
}

async function restoreBorrowedScripts(
  installed: Installed,
  collect: (failure: unknown) => void,
): Promise<void> {
  const { runtime, fsOwner, borrowedMaterialized, publishedByFileId } = installed;
  if (borrowedMaterialized.length === 0) return;
  const restoredFileIds = new Set<ProgramFileIdentity>();
  let restoredAny = false;
  for (const entry of borrowedMaterialized.toReversed()) {
    if (runtime.disposed) break;
    const current = entry.revision;
    if (!current || restoredFileIds.has(current.fileIdentity)) continue;
    const published = publishedByFileId.get(current.fileIdentity);
    const expectedBytes = published?.bytes ?? entry.marker;
    const expectedRev = published?.revision ?? current;
    restoredAny = true;
    try {
      const receipt = await fsOwner.replaceFileIfMatches(entry.path, entry.initialMarker, {
        ifContent: expectedBytes,
        ifIdentity: expectedRev.fileIdentity,
        ifContentVersion: expectedRev.contentVersion,
      });
      if (receipt) restoredFileIds.add(current.fileIdentity);
    } catch (failure) {
      collect(failure);
    }
  }
  if (restoredAny && !runtime.disposed) {
    await runtime.filesystem.drain().catch(collect);
  }
}

async function rollback(installed: Installed, error: unknown): Promise<never> {
  let cleanup: unknown[];
  try {
    cleanup = await uninstall(installed);
  } catch (failure) {
    const extra = failure === error ? [] : [failure];
    throw new ProgramRollbackError([error].concat(extra), "Program install rollback failed");
  }
  if (cleanup.length) {
    const extra = cleanup.filter((other) => other !== error);
    throw new ProgramRollbackError([error].concat(extra), "Program install rollback failed");
  }
  throw error;
}

function parentDirectory(path: string): string {
  return path.slice(0, path.lastIndexOf("/")) || "/";
}

function scriptLaunch(
  program: PackageProgram,
  script: NonNullable<PackageProgram["script"]>,
  hook: ProgramLaunch | undefined,
  options: InstallProgramsOptions,
): ProgramLaunch {
  const launchInterpreter = options.launchInterpreter;
  if (!launchInterpreter) throw new TypeError("Script programs require an interpreter launcher");
  const interpreter = script.interpreter;
  const runtimeDispatch = runtimeInterpreterLaunchers.has(launchInterpreter);
  return (context, service) => {
    const fallback = scriptFallback(launchInterpreter, interpreter, context, runtimeDispatch);
    if (!hook) return fallback(context, service);
    return reflectApply(hook, program, [context, service, fallback]);
  };
}

/**
 * The runtime's dispatch runs the interpreter admitted for this launch, whatever context a hook
 * forwards. A custom interpreter launcher receives the hook's context object unchanged.
 */
function scriptFallback(
  launchInterpreter: NonNullable<InstallProgramsOptions["launchInterpreter"]>,
  interpreter: string,
  context: Parameters<GuestLauncher>[0],
  runtimeDispatch: boolean,
): GuestLauncher {
  if (!runtimeDispatch) return (next, host) => launchInterpreter(interpreter, next, host);
  const admitted = context.interpreter;
  return (next, host) => launchInterpreter(interpreter, { ...next, interpreter: admitted }, host);
}

function trackedScript(installed: Installed, entries: readonly Entry[]): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return () => {
    if (installed.activity.closing)
      return Promise.reject(new Error("Program is being uninstalled"));
    pending ??= prepareScript(installed, entries).catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}

async function prepareScript(installed: Installed, entries: readonly Entry[]): Promise<void> {
  const script = entries[0]?.program.script;
  if (!script) throw new TypeError("Expected script program");
  const leave = installed.activity.enter();
  try {
    const text = await script.source();
    if (typeof text !== "string") throw new TypeError("Script source loader must return text");
    if (installed.activity.closing) throw new Error("Program is being uninstalled");
    const bytes = encoder.encode(`#!${script.interpreter}\n${text}`);
    const materializedByFileId = new Map<ProgramFileIdentity, ProgramFileRevision>();
    for (const entry of entries) {
      await writeScript(installed, entry, bytes, materializedByFileId, entries);
    }
  } finally {
    leave();
  }
}

async function writeScript(
  installed: Installed,
  entry: Entry,
  bytes: Uint8Array,
  materializedByFileId: Map<ProgramFileIdentity, ProgramFileRevision>,
  allEntries: readonly Entry[],
): Promise<void> {
  if (installed.activity.closing) throw new Error("Program is being uninstalled");
  const prior = entry.revision;
  if (!prior) throw new ProgramConflictError(entry.path, "script has no verified file revision");
  const finishRebind = installed.fsOwner.beginScriptRebind(prior.fileIdentity);
  let nextRevision: ProgramFileRevision | undefined;
  try {
    nextRevision = await installed.fsOwner.replaceFileIfMatches(entry.path, bytes, {
      ifContent: entry.marker,
      ifIdentity: prior.fileIdentity,
      ifContentVersion: prior.contentVersion,
    });
    if (nextRevision !== undefined) {
      installed.fsOwner.rebindScriptGroup(entry.ownerGroupId, prior, nextRevision);
      recordMaterialized(installed, entry, nextRevision, bytes, materializedByFileId, allEntries);
      return;
    }
  } finally {
    finishRebind();
  }
  const aliasRevision = await matchHardLinkedAlias(
    installed.fsOwner,
    entry,
    bytes,
    materializedByFileId,
  );
  if (aliasRevision === undefined) {
    throw new ProgramConflictError(entry.path, "script marker was replaced");
  }
  entry.revision = aliasRevision;
  entry.marker = bytes;
  recordBorrowedEntry(installed, entry);
}

function recordMaterialized(
  installed: Installed,
  entry: Entry,
  revision: ProgramFileRevision,
  bytes: Uint8Array,
  materializedByFileId: Map<ProgramFileIdentity, ProgramFileRevision>,
  allEntries: readonly Entry[],
): void {
  entry.revision = revision;
  entry.marker = bytes;
  installed.publishedByFileId.set(revision.fileIdentity, { revision, bytes });
  materializedByFileId.set(revision.fileIdentity, revision);
  recordBorrowedEntry(installed, entry);
  // Record every verified borrowed alias sharing this inode immediately so partial preparation
  // failure on an unrelated entry never omits an already-materialized hard link from restore.
  for (const other of allEntries) {
    if (other !== entry && other.revision?.fileIdentity === revision.fileIdentity) {
      recordBorrowedEntry(installed, other);
    }
  }
}

function recordBorrowedEntry(installed: Installed, entry: Entry): void {
  if (installed.created.includes(entry)) return;
  if (installed.borrowedMaterialized.includes(entry)) return;
  installed.borrowedMaterialized.push(entry);
}

async function matchHardLinkedAlias(
  fsOwner: ProgramFsOwner,
  entry: Entry,
  bytes: Uint8Array,
  materializedByFileId: ReadonlyMap<ProgramFileIdentity, ProgramFileRevision>,
): Promise<ProgramFileRevision | undefined> {
  const expected = selectHardLinkRevisions(entry.revision, materializedByFileId);
  if (expected.length === 0) return undefined;
  const match = await fsOwner.matchFileContent(entry.path, bytes, { ifRevisions: expected });
  if (!match.matched) return undefined;
  return { fileIdentity: match.file, contentVersion: match.contentVersion };
}

function selectHardLinkRevisions(
  entryRevision: ProgramFileRevision | undefined,
  materializedByFileId: ReadonlyMap<ProgramFileIdentity, ProgramFileRevision>,
): ProgramFileRevision[] {
  if (entryRevision !== undefined) {
    const mat = materializedByFileId.get(entryRevision.fileIdentity);
    return mat ? [mat] : [];
  }
  return Array.from(materializedByFileId.values());
}

function observeLoad(
  program: PackageProgram,
  activity: Activity,
  observe: InstallProgramsOptions["onLoad"],
): (state: ProgramLoadState) => void {
  let leave: (() => void) | undefined;
  return (state) => {
    if (state.kind === ProgramLoadKind.PREPARING) leave ??= activity.enter();
    if (state.kind === ProgramLoadKind.LOADED || state.kind === ProgramLoadKind.ERROR) {
      leave?.();
      leave = undefined;
    }
    observe?.(program, state);
    if (state.kind === ProgramLoadKind.LOADED && activity.closing)
      throw new Error("Program is being uninstalled");
  };
}

function scriptPreparation(
  installed: Installed,
  entry: Entry,
  entries: readonly Entry[],
  preparations: Map<PackageProgram, () => Promise<void>>,
): () => Promise<void> {
  const existing = preparations.get(entry.program);
  if (existing) return existing;
  const prepare = trackedScript(
    installed,
    entries.filter((other) => other.program === entry.program),
  );
  preparations.set(entry.program, prepare);
  return prepare;
}
