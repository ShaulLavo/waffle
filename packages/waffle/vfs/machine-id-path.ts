import { decodePathBytes, encodePathBytes } from "../core/path-bytes.js";
import type { VfsEngine } from "./engine.js";
import type { RetainedDirRef, UnifiedResolveResult, WasiEngineHost } from "./engine-helpers.js";
import { Errno, isVfsErrnoError } from "./errno.js";
import { SYMLOOP_MAX, type CallerContext } from "./types.js";
import { NodeKinds } from "../core/node-kinds.js";
import { SyntheticName } from "../core/synthetic-names.js";

interface LookupScope {
  readonly caller: CallerContext;
  readonly cwd?: RetainedDirRef;
  readonly rooted: boolean;
}

/**
 * Whether `path`, walked with every link followed, names the guest-served virtual
 * `/etc/machine-id` (docs/host-abi.md): a missing `machine-id` entry of the physical `/etc`, or
 * the root's `etc/machine-id` when no physical `/etc` exists. A trailing slash, a component after
 * `machine-id`, an escape or a refused search does not. Only called for paths that are missing.
 */
export async function namesVirtualMachineId(
  engine: VfsEngine,
  path: Uint8Array,
  scope: LookupScope,
): Promise<boolean> {
  const host = engine.wasiOpsHost();
  const found = await lookup(host, "/etc", { caller: scope.caller, rooted: true }, true);
  const etc = found?.kind === "existing" ? found : undefined;
  let target: UnifiedResolveResult;
  try {
    target = await host.resolve(path, {
      ...host.policyFor(scope.caller, true, scope.cwd, scope.rooted),
      allowMissingLeaf: true,
    });
  } catch (err) {
    if (etc !== undefined || !isVfsErrnoError(err) || err.errno !== Errno.ENOENT) return false;
    return walkWithoutEtc(host, decodePathBytes(path), scope);
  }
  if (target.kind !== "missing" || target.trailingSlash || etc === undefined) return false;
  return (
    decodePathBytes(target.leaf) === SyntheticName.MACHINE_ID &&
    target.mount.id === etc.mount.id &&
    target.parent.ino === etc.inode.ino
  );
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
      return atRoot && syntheticTail(part, pending.slice(offset));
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

/** After the root's missing `etc`, only `machine-id`, possibly after `.` or empty parts, may follow. */
function syntheticTail(part: string, rest: readonly string[]): boolean {
  if (part !== "etc") return false;
  const name = rest.findIndex((next) => next !== "" && next !== ".");
  return name !== -1 && rest[name] === SyntheticName.MACHINE_ID && name === rest.length - 1;
}
