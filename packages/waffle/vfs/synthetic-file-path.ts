import { decodePathBytes, encodePathBytes } from "../core/path-bytes.js";
import type { VfsEngine } from "./engine.js";
import type {
  ExistingTarget,
  RetainedDirRef,
  UnifiedResolveResult,
  WasiEngineHost,
} from "./engine-helpers.js";
import { Errno, isVfsErrnoError } from "./errno.js";
import { SYMLOOP_MAX, type CallerContext } from "./types.js";
import { NodeKinds } from "../core/node-kinds.js";
import { servedSyntheticFile, SyntheticDirectory } from "../core/synthetic-files.js";

interface LookupScope {
  readonly caller: CallerContext;
  readonly cwd?: RetainedDirRef;
  readonly rooted: boolean;
}

/**
 * Whether `path`, walked with every link followed, names a synthetic `/etc` file the root serves
 * (core/synthetic-files.ts, docs/host-abi.md): a missing served entry of the physical `/etc`, or
 * the root's `etc/<entry>` when no physical `/etc` exists. A trailing slash, a component after
 * the entry, an escape or a refused search does not. Only called for paths that are missing.
 */
export async function namesSyntheticFile(
  engine: VfsEngine,
  path: Uint8Array,
  scope: LookupScope,
  hasMachineId: boolean,
): Promise<boolean> {
  const host = engine.wasiOpsHost();
  let target: UnifiedResolveResult;
  try {
    target = await host.resolve(path, {
      ...host.policyFor(scope.caller, true, scope.cwd, scope.rooted),
      allowMissingLeaf: true,
    });
  } catch (err) {
    if (!isVfsErrnoError(err) || err.errno !== Errno.ENOENT) return false;
    if ((await physicalEtc(host, scope)) !== undefined) return false;
    return walkWithoutEtc(host, decodePathBytes(path), scope, hasMachineId);
  }
  if (target.kind !== "missing" || target.trailingSlash) return false;
  // The leaf decides first, so a missing path outside the table costs no `/etc` lookup.
  if (servedSyntheticFile(decodePathBytes(target.leaf), hasMachineId) === undefined) return false;
  const etc = await physicalEtc(host, scope);
  return (
    etc !== undefined && target.mount.id === etc.mount.id && target.parent.ino === etc.inode.ino
  );
}

async function physicalEtc(
  host: WasiEngineHost,
  scope: LookupScope,
): Promise<ExistingTarget | undefined> {
  const found = await lookup(
    host,
    SyntheticDirectory.PATH,
    { caller: scope.caller, rooted: true },
    true,
  );
  return found?.kind === "existing" ? found : undefined;
}

async function lookup(
  host: WasiEngineHost,
  path: string,
  scope: LookupScope,
  follow: boolean,
): Promise<UnifiedResolveResult | undefined> {
  try {
    return await host.resolve(encodePathBytes(path), {
      ...host.policyFor(scope.caller, follow, scope.cwd, scope.rooted),
      allowMissingLeaf: true,
    });
  } catch {
    return undefined;
  }
}

/** No physical `/etc`: expand links component by component until the root's missing `etc`. */
async function walkWithoutEtc(
  host: WasiEngineHost,
  path: string,
  start: LookupScope,
  hasMachineId: boolean,
): Promise<boolean> {
  if (path.endsWith("/")) return false;
  const root = await lookup(host, "/", { caller: start.caller, rooted: true }, false);
  if (root?.kind !== "existing") return false;
  let scope = start;
  let directory = ".";
  let pending = path.split("/");
  let offset = 0;
  let expansions = 0;
  while (offset < pending.length) {
    const part = pending[offset++]!;
    if (!part || part === ".") continue;
    const at = `${directory}/${part}`;
    const child = await lookup(host, at, scope, false);
    if (child === undefined) return false;
    if (child.kind === "missing") {
      const parent = await lookup(host, directory || "/", scope, false);
      const atRoot =
        parent?.kind === "existing" &&
        parent.mount.id === root.mount.id &&
        parent.inode.ino === root.inode.ino;
      return atRoot && syntheticTail(part, pending.slice(offset), hasMachineId);
    }
    if (child.inode.kind === NodeKinds.DIRECTORY) {
      directory = at;
      continue;
    }
    if (child.inode.kind !== NodeKinds.SYMLINK || ++expansions > SYMLOOP_MAX) return false;
    const target = decodePathBytes(
      (await child.mount.driver.readlink(scope.caller, child.inode.ino)).target,
    );
    if (!target) return false;
    if (target.startsWith("/")) {
      if (!scope.rooted) return false;
      scope = { caller: scope.caller, rooted: true };
      directory = "";
    }
    pending = target.split("/").concat(pending.slice(offset));
    offset = 0;
  }
  return false;
}

/** After the root's missing `etc`, only a served entry, possibly after `.` or empty parts, may
 * follow. */
function syntheticTail(part: string, rest: readonly string[], hasMachineId: boolean): boolean {
  if (part !== SyntheticDirectory.NAME) return false;
  const name = rest.findIndex((next) => next !== "" && next !== ".");
  if (name === -1 || name !== rest.length - 1) return false;
  return servedSyntheticFile(rest[name]!, hasMachineId) !== undefined;
}
