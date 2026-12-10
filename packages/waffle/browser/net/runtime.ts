import {
  NetHelper,
  NetNamespace,
  type ConnectionSink,
  type NetFetch,
  type NetHelperHooks,
  type PreviewConnection,
} from "./helper.js";
import type { DnsService } from "./namespace.js";
import type { NameHints } from "./name-hints.js";
import { KernelSocketTable } from "./endpoints.js";
import { newSocketSource } from "./datagram.js";
import { IpFamily, LookupFamily } from "./net-constants.js";
import { KernelSocketRouter, type SocketKernelBridge } from "./socket-router.js";
import { CAPACITY } from "./ring.js";
import type { FileHandle } from "../../core/filesystem.js";
import type { VfsIdentity as FilesystemIdentity } from "../../vfs/runtime-bridge.js";
import {
  errnoOf,
  filesystemScope,
  PathCleanup,
  type AttachedSocketScope,
  type HelperPaths,
  type SocketScope,
} from "./unix-paths.js";
import { ECANCELED, ENOTCAPABLE } from "./unix-status.js";
import {
  lookupRequest,
  type LookupRequest,
  type RuntimeNetworkLookupOptions,
  type RuntimeNetworkLookupResult,
} from "./address.js";
import { snapshotEgress, type NetworkEgress } from "./outbound.js";
import type { LookupSources } from "./lookup/name-lookup.js";
import { settleGate } from "./lookup/lookup-gate.js";
import type {
  RuntimeNetworkListener,
  RuntimeNetworkListenerHandle,
  RuntimeNetworkListenerOwner,
  RuntimeNetworkListenerRoute,
  RuntimeNetworkProcessOwner,
} from "./listeners.js";

export type RuntimeNetworkHelper = Pick<
  NetHelper,
  "handle" | "dispose" | "listenerFor" | "notifyFileChanged" | "changeFile"
> & {
  request(port: number, ...args: Parameters<RuntimeNetworkListenerRoute["request"]>): boolean;
  connect(port: number, sink: ConnectionSink, host?: string): PreviewConnection | null;
};
/** A guest's filesystem identity and a directory its own capability table holds. Pathname
 * sockets resolve inside that directory. Authenticated on the helper's first path request. */
export interface RuntimeNetworkPathScope {
  readonly filesystem: FilesystemIdentity;
  readonly directory: FileHandle;
}
export interface RuntimeNetwork {
  readonly runtimeId: string;
  /**
   * Resolve `hostname` as a guest's `getaddrinfo` does: an IP literal, the runtime root's
   * `/etc/hosts`, then DNS through the kernel forwarder under `options.egress`.
   */
  lookup(
    hostname: string,
    options?: RuntimeNetworkLookupOptions,
  ): Promise<RuntimeNetworkLookupResult[]>;
  getListenerSnapshot(): readonly RuntimeNetworkListener[];
  subscribeListeners(callback: () => void): () => void;
  resolveListener(handle: RuntimeNetworkListenerHandle): RuntimeNetworkListenerRoute | undefined;
  createHelper(options: {
    readonly ring: SharedArrayBuffer;
    readonly fetch: NetFetch;
    /** The helper's outbound authority: `connect` for outbound TCP, `resolve` for its lookups. */
    readonly egress?: NetworkEgress;
    readonly hooks?: NetHelperHooks;
    /** The admitted process image that owns this helper. Omit for manually managed helpers. */
    readonly owner?: RuntimeNetworkProcessOwner;
    /** Without a scope, every pathname socket call fails with ENOTCAPABLE. */
    readonly pathScope?: RuntimeNetworkPathScope;
  }): RuntimeNetworkHelper;
}
/** Trusted page-side attach. Rejects with a FilesystemError errno for a pair it cannot authenticate. */
export type AttachSocketScope = (
  guest: FilesystemIdentity,
  directory: FileHandle,
) => Promise<AttachedSocketScope>;

function snapshot(options: Parameters<RuntimeNetwork["createHelper"]>[0]) {
  const ring = options.ring;
  const fetch = options.fetch;
  const egress = options.egress;
  const hooks = options.hooks;
  const listening = hooks?.listening;
  const stopped = hooks?.stopped;
  if (!(ring instanceof SharedArrayBuffer) || ring.byteLength < CAPACITY + 32)
    throw new TypeError("Networking requires a Waffle ring");
  if (typeof fetch !== "function") throw new TypeError("Network fetch policy is required");
  if (listening !== undefined && typeof listening !== "function")
    throw new TypeError("Network listening hook must be a function");
  if (stopped !== undefined && typeof stopped !== "function")
    throw new TypeError("Network stopped hook must be a function");
  return {
    ring,
    fetch,
    egress: egress === undefined ? undefined : snapshotEgress(egress),
    hooks: { listening, stopped },
    pathScope: snapshotScope(options.pathScope),
    owner: snapshotOwner(options.owner),
  };
}

function snapshotOwner(owner: RuntimeNetworkProcessOwner | undefined) {
  if (owner === undefined) return undefined;
  const { pid, job, cgroup, registerRevocation } = owner;
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(job) || job <= 0)
    throw new TypeError("Network process owner requires a positive pid and job");
  if (cgroup !== undefined && (typeof cgroup !== "string" || cgroup.length === 0))
    throw new TypeError("Network process owner cgroup must be a non-empty string");
  if (typeof registerRevocation !== "function")
    throw new TypeError("Network process owner requires an image revocation hook");
  const identity: RuntimeNetworkListenerOwner = { kind: "process", pid, job };
  return {
    identity: Object.freeze(cgroup === undefined ? identity : { ...identity, cgroup }),
    register: registerRevocation.bind(owner),
  };
}

function snapshotScope(scope: RuntimeNetworkPathScope | undefined) {
  if (scope === undefined) return undefined;
  if (!scope || typeof scope !== "object")
    throw new TypeError("Network path scope must be an object");
  const filesystem = scope.filesystem;
  const directory = scope.directory;
  if (!filesystem || typeof filesystem !== "object")
    throw new TypeError("Network path scope requires a filesystem identity");
  if (!Number.isSafeInteger(directory) || directory < 0)
    throw new TypeError("Network path scope requires a directory handle");
  return Object.freeze({ filesystem, directory });
}

/** One helper's lazily attached scope. Attach failures are final for that helper. */
function helperPaths(
  cleanup: PathCleanup,
  scope: RuntimeNetworkPathScope | undefined,
  attach: AttachSocketScope | undefined,
): HelperPaths {
  let attached: Promise<SocketScope | number> | undefined;
  let retired = false;
  return {
    cleanup,
    scope() {
      if (retired) return Promise.resolve(ECANCELED);
      if (!scope || !attach) return Promise.resolve(ENOTCAPABLE);
      // Not joined by disposal. The filesystem may already have admitted the scope session
      // and its root reservation when the reply is late; the filesystem service owns that
      // undelivered session, cancels the pending attach and tears the session down when it
      // closes after the network. A reply that does arrive is closed through retire().
      attached ??= attach(scope.filesystem, scope.directory).then(filesystemScope, errnoOf);
      return attached;
    },
    retire() {
      if (retired) return;
      retired = true;
      void attached?.then((value) => {
        if (typeof value !== "number") cleanup.retire(value);
      });
    },
  };
}

function project(
  helper: NetHelper,
  assertLive: () => void,
  release: () => void,
): RuntimeNetworkHelper {
  let closed = false;
  const live = () => {
    assertLive();
    if (closed) throw new Error("Network helper is disposed");
  };
  return Object.freeze({
    handle(request) {
      live();
      helper.handle(request);
    },
    dispose() {
      if (closed) return;
      closed = true;
      try {
        helper.dispose();
      } finally {
        release();
      }
    },
    listenerFor(port) {
      live();
      return helper.listenerFor(port);
    },
    request(port, request, sink, options) {
      live();
      return helper.request(port, request, sink, options);
    },
    connect(port, sink) {
      live();
      return helper.connect(port, sink);
    },
    notifyFileChanged(path) {
      live();
      return helper.notifyFileChanged(path);
    },
    changeFile(path, contents) {
      live();
      return helper.changeFile(path, contents);
    },
  } satisfies RuntimeNetworkHelper);
}

interface OwnedHelper {
  readonly identity: RuntimeNetworkListenerOwner;
  readonly capability: RuntimeNetworkHelper;
}

const manual = Object.freeze({ kind: "manual" } satisfies RuntimeNetworkListenerOwner);
const empty: readonly RuntimeNetworkListener[] = Object.freeze([]);

function releaseHelpers(helpers: ReadonlyMap<object, OwnedHelper>): void {
  const failures: unknown[] = [];
  for (const { capability } of Array.from(helpers.values())) {
    try {
      capability.dispose();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, "Network disposal failed");
}

/** Trusted fs-kernel and memory-ledger hooks for creating `KernelSocketRouter`. */
export interface RuntimeNetworkSocketHost {
  readonly fs: SocketKernelBridge;
  allocatePinTable(length: number): SharedArrayBuffer;
  releasePinTable(buffer: SharedArrayBuffer): void;
  /**
   * Loads the DNS forwarder the first lane installs, writing into the namespace's `hints`; the
   * lazy `dns-forwarder.js` chunk by default.
   */
  loadDns?(hints: NameHints): Promise<DnsService>;
  /**
   * The bytes of the runtime root's `/etc/hosts` as a guest open reads them. Without this hook,
   * lookups read the synthetic file.
   */
  readHosts?(signal: AbortSignal): Promise<Uint8Array>;
}

const loadDnsForwarder = (hints: NameHints): Promise<DnsService> =>
  import("./dns-forwarder.js").then((dns) => new dns.DnsForwarder(hints));

const syntheticHosts = (): Promise<Uint8Array> =>
  import("../../core/synthetic-files.js").then((files) =>
    new TextEncoder().encode(files.syntheticFileText(files.SyntheticFile.HOSTS, undefined) ?? ""),
  );

/** Read a lookup's caller values once: the request, a frozen egress record and the signal. */
function snapshotLookup(hostname: string, options: RuntimeNetworkLookupOptions | undefined) {
  if (options !== undefined && (options === null || typeof options !== "object"))
    throw new TypeError("Lookup options must be an object");
  const { egress, signal } = options ?? {};
  const request = lookupRequest(hostname, options ?? {});
  if (egress !== undefined && (egress === null || typeof egress !== "object"))
    throw new TypeError("Lookup egress must be an object");
  if (signal !== undefined && !(signal instanceof AbortSignal))
    throw new TypeError("Lookup signal must be an AbortSignal");
  return {
    request,
    egress: egress === undefined ? undefined : snapshotEgress(egress),
    signal: signal ?? new AbortController().signal,
  };
}

/** Runtime-only owner. Consumers receive just the frozen network/helper projections. */
export async function createRuntimeNetwork(
  assertLive: () => void,
  attach?: AttachSocketScope,
  socketHost?: RuntimeNetworkSocketHost,
) {
  const namespace = await NetNamespace.create(assertLive);
  const sockets = new KernelSocketTable(namespace);
  let router: KernelSocketRouter | undefined;
  let routerPromise: Promise<KernelSocketRouter | undefined> | undefined;
  let disposed = false;
  const loadDns = socketHost?.loadDns ?? loadDnsForwarder;
  const readHosts = socketHost?.readHosts ?? syntheticHosts;
  let dnsPromise: Promise<DnsService | undefined> | undefined;
  /** Load and install the forwarder once; undefined once the network is disposed. */
  const ensureDns = (): Promise<DnsService | undefined> => {
    if (disposed) return Promise.resolve(undefined);
    dnsPromise ??= loadDns(namespace.nameHints)
      .then((dns) => {
        if (disposed) {
          dns.dispose();
          return undefined;
        }
        namespace.installDns(dns);
        return dns;
      })
      .catch((error: unknown) => {
        dnsPromise = undefined;
        throw error;
      });
    return dnsPromise;
  };
  const lookupSources = (egress: NetworkEgress | undefined): LookupSources => ({
    hosts: readHosts,
    async exchange(query, signal) {
      const dns = await ensureDns();
      if (!dns) throw new Error("Network is disposed");
      return dns.query(query, egress, signal);
    },
    source: (family, address) =>
      newSocketSource(family === LookupFamily.V4 ? IpFamily.V4 : IpFamily.V6, address, egress),
  });
  /** Aborts as disposal begins, so pending lookups settle with the disposal error at once. */
  const closing = new AbortController();
  const beginDisposal = () => closing.abort(new Error("Runtime is disposed"));
  const lookup = (
    request: LookupRequest,
    egress: NetworkEgress | undefined,
    signal: AbortSignal,
  ): Promise<RuntimeNetworkLookupResult[]> =>
    settleGate(signal, closing.signal, async (stop) => {
      const { lookupName } = await import("./lookup/name-lookup.js");
      return lookupName(request, lookupSources(egress), stop);
    });
  const ensureSocketRouter = (): Promise<KernelSocketRouter | undefined> => {
    if (disposed || !socketHost) return Promise.resolve(undefined);
    const host = socketHost;
    if (router) return Promise.resolve(router);
    // The DNS forwarder loads with the first lane and serves before the router does. It loads
    // first, so a failed load leaves no router (and no charged pin table) behind.
    routerPromise ??= ensureDns()
      .then(async (dns) => {
        if (!dns || disposed) return undefined;
        const created = await KernelSocketRouter.create({
          sockets,
          fs: host.fs,
          allocatePinTable: host.allocatePinTable,
          releasePinTable: host.releasePinTable,
        });
        if (disposed) {
          await created.dispose();
          return undefined;
        }
        router = created;
        return created;
      })
      .catch((error: unknown) => {
        routerPromise = undefined;
        throw error;
      });
    return routerPromise;
  };
  const cleanup = new PathCleanup();
  const helpers = new Map<object, OwnedHelper>();
  const runtimeId = crypto.randomUUID();
  let revision = -1;
  let listeners = empty;
  const network: RuntimeNetwork = Object.freeze({
    runtimeId,
    createHelper(options: Parameters<RuntimeNetwork["createHelper"]>[0]) {
      assertLive();
      const captured = snapshot(options);
      assertLive();
      const helper = new NetHelper(
        captured.ring,
        captured.fetch,
        captured.hooks,
        namespace,
        assertLive,
        (hostname, options, signal) => {
          assertLive();
          return lookup(lookupRequest(hostname, options), captured.egress, signal);
        },
        helperPaths(cleanup, captured.pathScope, attach),
        captured.egress?.connect,
      );
      let unregister: (() => void) | undefined;
      const capability = project(helper, assertLive, () => {
        helpers.delete(helper);
        const release = unregister;
        unregister = undefined;
        release?.();
      });
      const owner = captured.owner;
      helpers.set(helper, { identity: owner?.identity ?? manual, capability });
      try {
        unregister = owner?.register(capability.dispose);
        if (!helpers.has(helper)) {
          unregister?.();
          throw new Error("Network process owner is revoked");
        }
        assertLive();
      } catch (error) {
        capability.dispose();
        throw error;
      }
      return capability;
    },
    // Not async: the gate's promise is the one the caller gets, with no wrapper after it.
    lookup(hostname: string, options?: RuntimeNetworkLookupOptions) {
      try {
        assertLive();
        const { request, egress, signal } = snapshotLookup(hostname, options);
        assertLive();
        return lookup(request, egress, signal);
      } catch (error) {
        return Promise.reject(error);
      }
    },
    getListenerSnapshot() {
      if (revision === namespace.revision) return listeners;
      const active: RuntimeNetworkListener[] = [];
      for (const { owner, local, generation } of namespace.activeListeners()) {
        const registration = helpers.get(owner);
        if (!registration) continue;
        active.push(
          Object.freeze({
            route: Object.freeze({ runtimeId, port: local.port, generation }),
            owner: registration.identity,
            address: local.address,
            family: local.family,
          }),
        );
      }
      revision = namespace.revision;
      listeners = active.length ? Object.freeze(active) : empty;
      return listeners;
    },
    subscribeListeners(callback: () => void) {
      assertLive();
      return namespace.subscribeListeners(callback);
    },
    resolveListener(handle: RuntimeNetworkListenerHandle) {
      const { runtimeId: id, port, generation } = handle;
      if (id !== runtimeId) return undefined;
      const listener = namespace.activeListener(port);
      if (!listener || listener.generation !== generation) return undefined;
      const { owner, local } = listener;
      if (!(owner instanceof NetHelper)) return undefined;
      const route: RuntimeNetworkListenerRoute = {
        request(req, sink, options) {
          if (namespace.activeListener(port)?.local !== local) return false;
          return owner.request(port, req, sink, options, local);
        },
        connect(sink) {
          if (namespace.activeListener(port)?.local !== local) return null;
          return owner.connect(port, sink, undefined, local);
        },
      };
      return Object.freeze(route);
    },
  });
  return {
    network,
    sockets,
    ensureSocketRouter,
    currentSocketRouter: () => router,
    /** Disposal has begun: settle pending lookups with its error and stop listener observation. */
    fence() {
      beginDisposal();
      namespace.stopListenerObservation();
    },
    /** Socket cleanup still needs the filesystem after a failed dispose. */
    retained: () => cleanup.retained(),
    /** Rejects while socket cleanup is unsettled; the caller must keep the filesystem alive.
     * Retained cleanup is retried by the next call. */
    async dispose(): Promise<void> {
      disposed = true;
      beginDisposal();
      namespace.stopListenerObservation();
      const failures: unknown[] = [];
      const activeRouter =
        router ?? (routerPromise ? await routerPromise.catch(() => undefined) : undefined);
      if (activeRouter) {
        try {
          await activeRouter.dispose();
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        sockets.dispose();
      } catch (error) {
        failures.push(error);
      }
      try {
        releaseHelpers(helpers);
      } catch (error) {
        failures.push(error);
      }
      try {
        await cleanup.dispose();
      } catch (error) {
        failures.push(error);
      }
      try {
        namespace.dispose();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, "Network disposal failed");
    },
  };
}
