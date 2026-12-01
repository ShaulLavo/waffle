import { isCanonicalPath, pathLogicalUnits } from "../core/path-bytes.js";
import { utf8ByteLength } from "../core/utf8-size.js";
import type { DirNode, Node } from "./memory.js";

/** What a walk's `canonicalPath` is relative to: the start directory, the rooted walk's root
 * (after an absolute link target), or neither (a rooted `..` climbed above the start). */
export type PathBase = "start" | "root" | "lost";

export interface TreePath {
  canonicalPath: string;
  base: PathBase;
  parent: DirNode | undefined;
  node: Node | undefined;
  name: string;
  trailingSlash: boolean;
  terminalDot: boolean;
}

export interface RootedWalk {
  readonly root: DirNode;
  /** The directory holding `dir`, or a WASI errno when it has none. */
  parentOf(dir: DirNode): DirNode | number;
}

export interface TreeWalk {
  followFinal?: boolean;
  clampRoot: boolean;
  child?: (
    parent: DirNode,
    name: string,
    origin: "input" | "target",
    ancestors: readonly string[],
    path: string,
    next: number,
    expandedLink: boolean,
    viaSymlink: boolean,
  ) => Node | undefined;
  search?: (node: DirNode) => void;
  depth?: number;
  pathUnits?: number;
  pathBytes?: number;
  /** A lookup in the guest's root namespace, as Linux does it: absolute link targets restart at
   * `root`, and `..` climbs above the start directory through `parentOf`, stopping at `root`. */
  rooted?: RootedWalk;
  /** Canonical path segments of a bound root (empty for `/`). Absolute symlink targets under this
   * prefix restart at the bound root; targets outside return `63`. */
  confinedRoot?: readonly string[];
}

export function rootPathSegments(rootPath: string): readonly string[] {
  return rootPath === "/" ? [] : rootPath.slice(1).split("/");
}

/** Where `..` leads when the walk has no directory of its own left to pop. */
function climbAbove(node: DirNode, start: DirNode, options: TreeWalk): DirNode | number {
  const rooted = options.rooted;
  if (rooted) return node === rooted.root ? node : rooted.parentOf(node);
  return options.clampRoot ? start : 63;
}

export function treePathError(path: string, limit: number | undefined, bytes?: number): number {
  if (!path) return 44;
  if (path.includes("\0") || !isCanonicalPath(path)) return 28;
  if (bytes !== undefined && /\p{Surrogate}/u.test(path)) return 28;
  if (bytes !== undefined && utf8ByteLength(path) > bytes) return 37;
  return limit !== undefined && pathLogicalUnits(path) > limit ? 37 : 0;
}

function nextNonDotSegment(
  target: string,
  from: number,
): { seg: string; next: number } | undefined {
  let pos = from;
  while (pos < target.length) {
    while (pos < target.length && target.charCodeAt(pos) === 47) pos++;
    if (pos >= target.length) return undefined;
    const slash = target.indexOf("/", pos);
    const end = slash < 0 ? target.length : slash;
    const seg = target.slice(pos, end);
    pos = end;
    if (seg !== ".") return { seg, next: pos };
  }
  return undefined;
}

function stripConfinedRootPrefix(
  target: string,
  rootSegments: readonly string[],
): string | undefined {
  if (rootSegments.length === 0) return target.replace(/^\/+/, "") || ".";
  let pos = 0;
  for (const expected of rootSegments) {
    const step = nextNonDotSegment(target, pos);
    if (!step || step.seg !== expected) return undefined;
    pos = step.next;
  }
  while (pos < target.length && target.charCodeAt(pos) === 47) pos++;
  return pos < target.length ? target.slice(pos) : ".";
}

function expandTreeLink(
  child: Node,
  path: string,
  start: number,
  options: TreeWalk,
  expansions: number,
  targetEnd: number,
):
  | { readonly path: string; readonly absolute: boolean; readonly targetEnd: number }
  | number
  | undefined {
  if (child.kind !== "symlink") return;
  if (!options.followFinal && !/[^/]/.test(path.slice(start))) return;
  if (expansions >= 40) return 32;
  const target = child.target;
  if (!target) return 44;
  const absolute = target.startsWith("/");
  let effectiveTarget = target;
  if (absolute && options.confinedRoot) {
    const stripped = stripConfinedRootPrefix(target, options.confinedRoot);
    if (stripped === undefined) return 63;
    effectiveTarget = stripped;
  } else if (absolute && !options.clampRoot && !options.rooted) {
    return 63;
  }
  const suffix = path.slice(start);
  const expanded = effectiveTarget + (suffix || path.endsWith("/") ? "/" + suffix : "");
  const error = treePathError(expanded, options.pathUnits, options.pathBytes);
  return (
    error || {
      path: expanded,
      absolute,
      targetEnd: effectiveTarget.length + (targetEnd > start ? 1 + targetEnd - start : 0),
    }
  );
}

/** A rooted `..` above the start leaves names that no longer start anywhere known. */
function climbedBase(base: PathBase, aboveStart: boolean): PathBase {
  return aboveStart && base === "start" ? "lost" : base;
}

/** An absolute link target restarts the names at the rooted walk's root. */
function restartedBase(base: PathBase, options: TreeWalk): PathBase {
  return options.rooted ? "root" : base;
}

function checkWalkDirectory(node: Node, options: TreeWalk): number {
  if (node.kind !== "dir") return 54;
  if (options.search) options.search(node);
  else if (!(node.mode & 0o100)) return 2;
  return 0;
}

/** Expand links against actual parent edges, never a lexically normalized pathname. */
export function walkTree(root: DirNode, path: string, options: TreeWalk): TreePath | number {
  const error = treePathError(path, options.pathUnits, options.pathBytes);
  if (error) return error;
  const dirs: DirNode[] = [];
  const names: string[] = [];
  let node: Node = root;
  let parent: DirNode | undefined;
  let base: PathBase = "start";
  let name = "",
    terminalDot = false,
    expansions = 0,
    targetEnd = 0,
    start = 0,
    viaSymlink = false;
  while (start < path.length) {
    let end = path.indexOf("/", start);
    if (end < 0) end = path.length;
    const origin = start < targetEnd ? "target" : "input";
    const part = path.slice(start, end);
    start = end + 1;
    if (!part) continue;
    const dirError = checkWalkDirectory(node, options);
    if (dirError) return dirError;
    terminalDot = part === "." || part === "..";
    if (part === ".") continue;
    if (part === "..") {
      const popped = dirs.pop();
      const up: DirNode | number = popped ?? climbAbove(node as DirNode, root, options);
      if (typeof up === "number") return up;
      base = climbedBase(base, popped === undefined && up !== node);
      node = up;
      names.pop();
      parent = undefined;
      name = "";
      viaSymlink = viaSymlink && origin === "target";
      continue;
    }
    parent = node as DirNode;
    name = part;
    const child: Node | undefined = options.child
      ? options.child(parent, part, origin, names, path, start, expansions > 0, viaSymlink)
      : parent.children.get(part);
    if (!child && /[^/]/.test(path.slice(start))) return 44;
    if (!child)
      return {
        canonicalPath: "/" + names.concat(part).join("/"),
        base,
        parent,
        name,
        node: undefined,
        trailingSlash: path.endsWith("/"),
        terminalDot: false,
      };
    const link = expandTreeLink(child, path, start, options, expansions, targetEnd);
    if (typeof link === "number") return link;
    if (link) {
      if (link.absolute) {
        dirs.length = 0;
        names.length = 0;
        base = restartedBase(base, options);
        node = options.rooted?.root ?? root;
      }
      expansions++;
      viaSymlink = true;
      path = link.path;
      targetEnd = link.targetEnd;
      start = 0;
      continue;
    }
    if (options.depth !== undefined && dirs.length >= options.depth) return 6;
    viaSymlink = viaSymlink && origin === "target";
    dirs.push(parent);
    names.push(part);
    node = child;
  }
  const trailingSlash = path.endsWith("/");
  if (trailingSlash && node.kind !== "dir") return 54;
  return {
    parent,
    name,
    node,
    trailingSlash,
    terminalDot,
    canonicalPath: "/" + names.join("/"),
    base,
  };
}
