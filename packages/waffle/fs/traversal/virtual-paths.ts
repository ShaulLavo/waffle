import {
  FilesystemError,
  type CooperativePath,
  type CooperativeResolveOptions,
} from "../../core/filesystem.js";
import type { FileHandle } from "../../core/index.js";
import type { DirNode, Node, nodeTimes, walkTree } from "../memory.js";

type WalkTree = typeof walkTree;
type MakeNodeTimes = typeof nodeTimes;
type TreePath = ReturnType<WalkTree>;
type RootedWalk = NonNullable<Parameters<WalkTree>[2]["rooted"]>;

interface CooperativeLookupContext {
  root(): DirNode;
  rootedWalk(): RootedWalk;
  handle(node: Node): FileHandle;
}

function stdioAlias(name: string): number | undefined {
  if (name === "stdin") return 0;
  if (name === "stdout") return 1;
  if (name === "stderr") return 2;
}

function directLogicalAlias(path: string): number | undefined {
  const parts = path.split("/");
  const last = parts[parts.length - 1];
  if (!last || last === "." || last === "..") return;
  const normalized = parts.filter((part) => part && part !== ".").join("/");
  if (normalized === "dev/" + last) return stdioAlias(last);
  if (normalized === "dev/fd/" + last || normalized === "proc/self/fd/" + last)
    return /^[0-9]+$/.test(last) ? Number(last) : undefined;
}

type CooperativeEndpoint = Exclude<CooperativePath, { kind: "inode" }>;

interface CooperativeParents {
  dev?: DirNode;
  devFd?: DirNode;
  procFd?: DirNode;
  etc?: DirNode;
}

function sameCooperativeParents(a: CooperativeParents, b: CooperativeParents): boolean {
  return a.dev === b.dev && a.devFd === b.devFd && a.procFd === b.procFd && a.etc === b.etc;
}

class CooperativeWalk {
  private readonly parents: CooperativeParents;
  private readonly ambiguousParents: CooperativeParents | undefined;
  private readonly synthetic = new Set<DirNode>();
  result?: CooperativeEndpoint;

  constructor(
    private readonly walkTree: WalkTree,
    private readonly nodeTimes: MakeNodeTimes,
    root: DirNode,
    private readonly options: CooperativeResolveOptions,
    private readonly direct: number | undefined,
  ) {
    const { confirmed, ambiguous } = this.classifyParents(root);
    this.parents = confirmed;
    this.ambiguousParents = ambiguous;
  }

  private classifyParents(root: DirNode): {
    confirmed: CooperativeParents;
    ambiguous?: CooperativeParents;
  } {
    // An endpoint can only remove routes. Using all possible parents finds
    // the confirmed ones. Using only confirmed parents shrinks the possible
    // set. Stop when no more of the four parent candidates can be eliminated.
    let possible = this.discoverParents(root, {});
    while (true) {
      const confirmed = this.discoverParents(root, possible);
      if (sameCooperativeParents(confirmed, possible)) return { confirmed };
      const remaining = this.discoverParents(root, confirmed);
      if (sameCooperativeParents(remaining, possible)) return { confirmed, ambiguous: possible };
      possible = remaining;
    }
  }

  private discoverParents(root: DirNode, candidates: CooperativeParents): CooperativeParents {
    return {
      dev: this.reservedDirectory(root, "dev", candidates),
      devFd: this.reservedDirectory(root, "dev/fd", candidates),
      procFd: this.reservedDirectory(root, "proc/self/fd", candidates),
      etc: this.options.machineId ? this.reservedDirectory(root, "etc", candidates) : undefined,
    };
  }

  private reservedDirectory(
    root: DirNode,
    path: string,
    candidates: CooperativeParents,
  ): DirNode | undefined {
    const result = this.walkTree(root, path, {
      clampRoot: true,
      followFinal: true,
      search() {},
      child: (parent, name, _origin, ancestors, currentPath, next) => {
        const prefix = ancestors.join("/");
        if (this.endpoint(candidates, parent, prefix, name)) return;
        const physical = parent.children.get(name);
        return physical ?? this.virtualChild(prefix, name, currentPath, next);
      },
    });
    if (
      typeof result !== "number" &&
      result.node?.kind === "dir" &&
      !this.hasSynthetic(result.node)
    )
      return result.node;
  }

  child(
    parent: DirNode,
    name: string,
    _origin: "input" | "target",
    ancestors: readonly string[],
    path: string,
    next: number,
    expandedLink: boolean,
  ): Node | undefined {
    const prefix = ancestors.join("/");
    const endpoint = this.endpoint(this.parents, parent, prefix, name);
    if (endpoint === undefined) {
      if (this.ambiguousParents && this.endpoint(this.ambiguousParents, parent, prefix, name))
        throw new FilesystemError(76);
      return parent.children.get(name) ?? this.virtualChild(prefix, name, path, next);
    }
    if (/[^/]/.test(path.slice(next)) || path.endsWith("/")) throw new FilesystemError(54);
    if (endpoint.kind === "alias") this.confirmAlias(endpoint.logical, expandedLink);
    this.result = endpoint;
  }

  private confirmAlias(logical: number, expandedLink: boolean): void {
    if (logical > 0xffff_ffff) throw new FilesystemError(44);
    if (expandedLink || logical !== this.direct || logical !== this.options.expectedAlias)
      throw new FilesystemError(76);
  }

  private virtualChild(prefix: string, name: string, path: string, next: number) {
    if (!/[^/]/.test(path.slice(next))) return;
    return this.virtualDirectory(prefix ? prefix + "/" + name : name);
  }

  private endpoint(
    parents: CooperativeParents,
    parent: DirNode,
    prefix: string,
    name: string,
  ): CooperativeEndpoint | undefined {
    if (prefix === "dev" || parent === parents.dev) {
      if (name === "null") return { kind: "null" };
      const stdio = stdioAlias(name);
      if (stdio !== undefined) return { kind: "alias", logical: stdio };
    }
    if (
      (prefix === "dev/fd" ||
        prefix === "proc/self/fd" ||
        parent === parents.devFd ||
        parent === parents.procFd) &&
      /^[0-9]+$/.test(name)
    )
      return { kind: "alias", logical: Number(name) };
    if (
      this.options.machineId &&
      name === "machine-id" &&
      (prefix === "etc" || parent === parents.etc) &&
      !parent.children.has(name)
    )
      return { kind: "machine-id" };
  }

  private virtualDirectory(path: string): DirNode | undefined {
    if (
      path !== "dev" &&
      path !== "dev/fd" &&
      path !== "proc" &&
      path !== "proc/self" &&
      path !== "proc/self/fd" &&
      !(this.options.machineId && path === "etc")
    )
      return;
    const entry: DirNode = {
      kind: "dir",
      mode: 0o100,
      children: new Map(),
      ...this.nodeTimes(),
      ino: 0,
    };
    this.synthetic.add(entry);
    return entry;
  }

  hasSynthetic(entry: Node | undefined): boolean {
    return entry?.kind === "dir" && this.synthetic.has(entry);
  }
}

export function lookupCooperativePath(
  walkTree: WalkTree,
  nodeTimes: MakeNodeTimes,
  path: string,
  followFinal: boolean,
  options: CooperativeResolveOptions,
  context: CooperativeLookupContext,
): CooperativePath | number {
  const guard = new CooperativeWalk(
    walkTree,
    nodeTimes,
    context.root(),
    options,
    directLogicalAlias(path),
  );
  try {
    const pathResult = walkTree(context.root(), path, {
      clampRoot: true,
      followFinal,
      rooted: context.rootedWalk(),
      child: guard.child.bind(guard),
    });
    if (typeof pathResult === "number") return pathResult;
    if (guard.result) return guard.result;
    if (options.expectedAlias !== null) return 76;
    if (guard.hasSynthetic(pathResult.parent) || guard.hasSynthetic(pathResult.node)) return 44;
    return {
      kind: "inode",
      parent: pathResult.parent ? context.handle(pathResult.parent) : undefined,
      node: pathResult.node ? context.handle(pathResult.node) : undefined,
      name: pathResult.name,
      trailingSlash: pathResult.trailingSlash,
      terminalDot: pathResult.terminalDot,
    };
  } catch (error) {
    if (error instanceof FilesystemError) return error.errno;
    throw error;
  }
}

export interface MachineIdProbeContext {
  root(): DirNode;
  walkRootedEtc(): TreePath;
  observeParent(child: DirNode, parent: DirNode): void;
  stepParent(current: DirNode, start: DirNode, rooted: boolean): DirNode | null;
}

export function matchesVirtualMachineId(
  start: DirNode,
  path: string,
  resolved: TreePath | number,
  rooted: boolean,
  context: MachineIdProbeContext,
): boolean {
  if (typeof resolved !== "number") {
    if (resolved.node !== undefined || resolved.trailingSlash || resolved.name !== "machine-id")
      return false;
    const etc = context.walkRootedEtc();
    return typeof etc !== "number" && etc.node?.kind === "dir" && resolved.parent === etc.node;
  }
  if (resolved !== 44) return false;
  return walkSyntheticMachineId(start, path, rooted, context);
}

function walkSyntheticMachineId(
  start: DirNode,
  path: string,
  rooted: boolean,
  context: MachineIdProbeContext,
): boolean {
  if (path.endsWith("/")) return false;
  let current: DirNode = start;
  let pending = path.split("/");
  let offset = 0;
  let expansions = 0;
  while (offset < pending.length) {
    const part = pending[offset++]!;
    if (!part || part === ".") continue;
    if (!(current.mode & 0o100)) return false;
    if (part === "..") {
      const parent = context.stepParent(current, start, rooted);
      if (!parent) return false;
      current = parent;
      continue;
    }
    const child = current.children.get(part);
    if (!child) return isSyntheticMachineIdTail(current, part, pending, offset, context);
    if (child.kind === "dir") {
      context.observeParent(child, current);
      current = child;
      continue;
    }
    if (child.kind !== "symlink" || ++expansions > 40 || !child.target) return false;
    if (child.target.startsWith("/")) {
      if (!rooted) return false;
      current = context.root();
    }
    pending = child.target.split("/").concat(pending.slice(offset));
    offset = 0;
  }
  return false;
}

function isSyntheticMachineIdTail(
  current: DirNode,
  part: string,
  pending: readonly string[],
  offset: number,
  context: MachineIdProbeContext,
): boolean {
  if (current !== context.root() || part !== "etc") return false;
  let sawMachineId = false;
  for (let i = offset; i < pending.length; i++) {
    const next = pending[i]!;
    if (sawMachineId) return false;
    if (!next || next === ".") continue;
    if (next === "machine-id") {
      sawMachineId = true;
      continue;
    }
    return false;
  }
  return sawMachineId;
}
