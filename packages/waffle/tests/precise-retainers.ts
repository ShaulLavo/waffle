import { generateHeapSnapshotForDebugging } from "bun:jsc";

declare module "bun:jsc" {
  /** JSC's `GCDebugging` heap snapshot, which records each root's reason; bun-types omits it. */
  function generateHeapSnapshotForDebugging(): GcDebuggingSnapshot;
}

/** Fields per entry in JSC's `GCDebugging` heap snapshot (format version 3). */
const NODE_FIELDS = 7;
const EDGE_FIELDS = 4;
const ROOT_FIELDS = 3;
/** Offsets inside one entry. */
const NODE_ID = 0;
const NODE_CLASS = 2;
const EDGE_FROM = 0;
const EDGE_TO = 1;
const EDGE_TYPE = 2;
const EDGE_DATA = 3;
const ROOT_NODE = 0;
const ROOT_REASON = 1;
/** Edge types whose data indexes `edgeNames`. */
const NAMED_EDGE_TYPES: ReadonlySet<string> = new Set(["Property", "Variable"]);
const INDEX_EDGE_TYPE = "Index";
/** A `WeakRef` reports its target while a `deref()` keeps it for the current job: not a retainer. */
const WEAK_REF_CLASS = "WeakRef";

interface GcDebuggingSnapshot {
  readonly nodes: readonly number[];
  readonly nodeClassNames: readonly string[];
  readonly edges: readonly number[];
  readonly edgeTypes: readonly string[];
  readonly edgeNames: readonly string[];
  readonly roots: readonly number[];
  readonly labels: readonly string[];
}

interface Step {
  readonly from: number;
  readonly name: string;
}

/**
 * Finds what keeps one object alive, from a heap snapshot, without holding the object.
 *
 * JSC scans the native stack conservatively, so a stale stack word can keep a dead object alive
 * across many full collections (see `collect-garbage.ts`). The debugging snapshot records only
 * precise roots: strong handles such as timers, wrappers with pending activity such as open
 * ports and `BroadcastChannel` listeners, `Atomics.waitAsync` waiters, compiler plans not yet
 * installed (`JITWorkList`), and protected values such as the global object. Stack words are not
 * among them. A live target with no path from a root is therefore held by the stack scan alone,
 * not by any reference the code keeps.
 */
export class RetentionProbe {
  /** A property key no other object carries: the snapshot edge it names finds the target. */
  private readonly key = `retentionProbe-${crypto.randomUUID()}`;
  private readonly target: WeakRef<object>;

  constructor(target: object) {
    this.target = new WeakRef(target);
    Object.defineProperty(target, this.key, { value: {} });
  }

  /** Whether the target was collected. */
  collected(): boolean {
    return this.target.deref() === undefined;
  }

  /**
   * A shortest path from a precise root to the target, as text, or `undefined` when there is
   * none: the target was collected, or only the conservative stack scan holds it.
   *
   * The snapshot runs in a later task, while the caller is suspended in this call. The pending
   * call sits on the global object meanwhile, so everything the caller still holds, its locals
   * and temporaries included, counts as precisely held rather than as stack words.
   */
  async preciseRetainerPath(): Promise<string | undefined> {
    const holder = globalThis as Record<string, unknown>;
    const heldKey = `${this.key}-caller`;
    const pending = Promise.withResolvers<GcDebuggingSnapshot>();
    holder[heldKey] = pending.resolve;
    setTimeout(() => {
      try {
        pending.resolve(generateHeapSnapshotForDebugging());
      } catch (error) {
        pending.reject(error);
      } finally {
        Reflect.deleteProperty(holder, heldKey);
      }
    });
    const snapshot = await pending.promise;
    const target = namedEdgeSource(snapshot, this.key);
    if (target === undefined) return undefined;
    return describePath(snapshot, nodeClasses(snapshot), target);
  }
}

/** The object holding the one property edge named `name`. */
function namedEdgeSource(snapshot: GcDebuggingSnapshot, name: string): number | undefined {
  const nameIndex = snapshot.edgeNames.indexOf(name);
  if (nameIndex === -1) return undefined;
  for (let i = 0; i < snapshot.edges.length; i += EDGE_FIELDS) {
    const type = snapshot.edgeTypes[snapshot.edges[i + EDGE_TYPE]!]!;
    if (NAMED_EDGE_TYPES.has(type) && snapshot.edges[i + EDGE_DATA] === nameIndex) {
      return snapshot.edges[i + EDGE_FROM];
    }
  }
  return undefined;
}

function nodeClasses(snapshot: GcDebuggingSnapshot): Map<number, string> {
  const classOf = new Map<number, string>();
  for (let i = 0; i < snapshot.nodes.length; i += NODE_FIELDS) {
    const className = snapshot.nodeClassNames[snapshot.nodes[i + NODE_CLASS]!]!;
    classOf.set(snapshot.nodes[i + NODE_ID]!, className);
  }
  return classOf;
}

function edgeName(snapshot: GcDebuggingSnapshot, index: number): string {
  const type = snapshot.edgeTypes[snapshot.edges[index + EDGE_TYPE]!]!;
  const data = snapshot.edges[index + EDGE_DATA]!;
  if (NAMED_EDGE_TYPES.has(type)) return snapshot.edgeNames[data]!;
  return type === INDEX_EDGE_TYPE ? `[${data}]` : type;
}

/** Every retainer of each node, skipping weak references. */
function incomingEdges(
  snapshot: GcDebuggingSnapshot,
  classOf: ReadonlyMap<number, string>,
): Map<number, Step[]> {
  const incoming = new Map<number, Step[]>();
  for (let i = 0; i < snapshot.edges.length; i += EDGE_FIELDS) {
    const from = snapshot.edges[i + EDGE_FROM]!;
    if (classOf.get(from) === WEAK_REF_CLASS) continue;
    const to = snapshot.edges[i + EDGE_TO]!;
    const steps = incoming.get(to) ?? [];
    steps.push({ from, name: edgeName(snapshot, i) });
    incoming.set(to, steps);
  }
  return incoming;
}

function rootReasons(snapshot: GcDebuggingSnapshot): Map<number, string> {
  const reasons = new Map<number, string>();
  for (let i = 0; i < snapshot.roots.length; i += ROOT_FIELDS) {
    const reason = snapshot.labels[snapshot.roots[i + ROOT_REASON]!]!;
    reasons.set(snapshot.roots[i + ROOT_NODE]!, reason);
  }
  return reasons;
}

/** Walk retainers back from `target` to the nearest precise root, breadth first. */
function describePath(
  snapshot: GcDebuggingSnapshot,
  classOf: ReadonlyMap<number, string>,
  target: number,
): string | undefined {
  const incoming = incomingEdges(snapshot, classOf);
  const roots = rootReasons(snapshot);
  const toward = new Map<number, Step | undefined>([[target, undefined]]);
  const queue = [target];
  for (let head = 0; head < queue.length; head++) {
    const id = queue[head]!;
    const reason = roots.get(id);
    if (reason !== undefined) return formatPath(classOf, toward, id, reason);
    for (const step of incoming.get(id) ?? []) {
      if (toward.has(step.from)) continue;
      toward.set(step.from, { from: id, name: step.name });
      queue.push(step.from);
    }
  }
  return undefined;
}

function formatPath(
  classOf: ReadonlyMap<number, string>,
  toward: ReadonlyMap<number, Step | undefined>,
  root: number,
  reason: string,
): string {
  const parts = [`root (${reason})`];
  for (let id = root, step = toward.get(id); step; id = step.from, step = toward.get(id)) {
    parts.push(`${classOf.get(id)} -${step.name}->`);
  }
  return parts.concat("target").join(" ");
}
