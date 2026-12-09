import type { GuestLauncher, ProgramLoadState, Runtime } from "../runtime.js";
import { ProgramLoadKind } from "../proc/types.js";
import {
  installPrograms,
  ProgramConflictError,
  ProgramRollbackError,
  type PackageProgram,
  type ProgramInstallation,
  type InstallProgramsOptions,
  type ProgramPackage,
} from "./index.js";
import { packageIdentity, selectProgramPackage } from "./catalog.js";

/** Whether a program's owner still runs it (`active`) or is draining it (`retiring`). */
const ProgramOwnerKind = Object.freeze({ ACTIVE: "active", RETIRING: "retiring" });
type ProgramOwnerKind = (typeof ProgramOwnerKind)[keyof typeof ProgramOwnerKind];

export type ProgramMode = "onDemand" | "preload";
export type ProgramState = ProgramLoadState | { readonly kind: typeof ProgramLoadKind.REMOVED };
export interface ProgramHandle {
  readonly name: string;
  readonly path: string;
  readonly aliases: readonly string[];
  readonly mode: ProgramMode;
  readonly state: ProgramState;
  preload(): Promise<void>;
  remove(): Promise<void>;
}
export interface ProgramsOptions {
  readonly preload?: readonly ProgramPackage[];
  readonly onDemand?: readonly ProgramPackage[];
  readonly launcher?: GuestLauncher;
}
export interface RuntimePrograms extends Iterable<ProgramHandle> {
  readonly ready: Promise<void>;
  readonly path: readonly string[];
  onDemand(...packages: ProgramPackage[]): Promise<void>;
  preload(...targets: (ProgramPackage | string)[]): Promise<void>;
  get(name: string): ProgramHandle | undefined;
  status(): readonly ProgramHandle[];
  forEach(callback: (program: ProgramHandle) => void): void;
}
interface Member {
  readonly admission: AbortController;
  readonly package: ProgramPackage;
  readonly program: PackageProgram;
  readonly handle: ProgramHandle;
  mode: ProgramMode;
  state: ProgramState;
  installation?: ProgramInstallation;
  installing?: Promise<ProgramInstallation>;
  removal?: Promise<void>;
}
interface PackageOwner {
  readonly identity: object;
  kind: ProgramOwnerKind;
  readonly members: Set<Member>;
  readonly dispose: ProgramPackage["dispose"];
}
export interface ProgramHost {
  load(path: string): Promise<unknown>;
  path(): readonly string[];
  launchInterpreter: NonNullable<InstallProgramsOptions["launchInterpreter"]>;
}

interface LookupNode {
  readonly member: Member;
  prev?: LookupNode;
  next?: LookupNode;
}

interface LookupBucket {
  head?: LookupNode;
  tail?: LookupNode;
  readonly nodes: Map<Member, LookupNode>;
}

/** Page-owned metadata and installation lifetimes. Module promises remain in the registry. */
export class ProgramCollection implements RuntimePrograms {
  readonly view: RuntimePrograms;
  ready: Promise<void> = Promise.resolve();
  private registration: Promise<void> = Promise.resolve();
  private startupRegistration: Promise<void> = Promise.resolve();
  private readonly members = new Map<string, Member>();
  private readonly byAliasOrBareName = new Map<string, LookupBucket>();
  private readonly owners = new Map<string, PackageOwner>();
  private dirtyFailure: { readonly error: unknown } | undefined;
  private closed = false;

  constructor(
    private readonly runtime: Runtime,
    private readonly host: ProgramHost,
    private readonly options: ProgramsOptions = {},
  ) {
    this.view = programView(this);
  }

  initialize(): void {
    const onDemand = this.options.onDemand ?? [];
    const preload = this.options.preload ?? [];
    if (!onDemand.length && !preload.length) return;
    this.startupRegistration = this.enqueue(onDemand.concat(preload));
    this.ready = this.startupRegistration.then(async () => {
      const selected = new Set<Member>();
      for (const pkg of preload) this.select(pkg, selected);
      await Promise.all(Array.from(selected, (member) => this.load(member)));
    });
    void this.ready.catch(() => {});
  }

  async awaitStartupSettled(): Promise<void> {
    await this.startupRegistration.catch(() => {});
  }

  assertCoherent(): void {
    if (this.dirtyFailure) throw this.dirtyFailure.error;
  }
  get path(): readonly string[] {
    return this.host.path();
  }

  onDemand(...packages: ProgramPackage[]): Promise<void> {
    return this.enqueue(packages).then(() => {
      const selected = new Set<Member>();
      for (const pkg of packages) this.select(pkg, selected);
      for (const member of selected) member.mode = "onDemand";
    });
  }

  async preload(...targets: (ProgramPackage | string)[]): Promise<void> {
    const packages = targets.filter(
      (target): target is ProgramPackage => typeof target !== "string",
    );
    await this.enqueue(packages);
    const selected = new Set<Member>();
    for (const target of targets) this.select(target, selected);
    await Promise.all(Array.from(selected, (member) => this.load(member)));
  }

  get(name: string): ProgramHandle | undefined {
    return this.find(name)?.handle;
  }

  status(): readonly ProgramHandle[] {
    return Array.from(this.members.values(), (member) => member.handle);
  }
  [Symbol.iterator](): Iterator<ProgramHandle> {
    return this.status()[Symbol.iterator]();
  }
  forEach(callback: (program: ProgramHandle) => void): void {
    this.status().forEach(callback);
  }

  close(): Promise<void> {
    this.closed = true;
    const removals = Array.from(this.members.values(), (member) => this.remove(member));
    return Promise.allSettled(removals).then((results) => {
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length) throw new AggregateError(failures, "Program removal failed");
    });
  }

  private assertLive(): void {
    if (this.closed || this.runtime.disposed) throw new Error("Runtime is disposed");
  }

  private latchDirty(error: unknown): void {
    const rollbackError =
      error instanceof ProgramRollbackError
        ? error
        : new ProgramRollbackError([error], "Program rollback failed");
    this.dirtyFailure ??= { error: rollbackError };
  }

  private enqueue(packages: readonly ProgramPackage[]): Promise<void> {
    this.assertLive();
    this.assertCoherent();
    const pending = this.registration.then(() => this.add(packages));
    this.registration = pending.catch(() => {});
    return pending;
  }

  private find(name: string): Member | undefined {
    const direct = this.members.get(name);
    if (direct) return direct;
    return this.byAliasOrBareName.get(name)?.head?.member;
  }

  private indexMember(member: Member): void {
    this.members.set(member.program.path, member);
    this.addLookupKey(bareName(member.program.path), member);
    for (const alias of member.program.aliases ?? []) this.addLookupKey(alias, member);
  }

  private unindexMember(member: Member): void {
    if (this.members.get(member.program.path) === member) this.members.delete(member.program.path);
    this.removeLookupKey(bareName(member.program.path), member);
    for (const alias of member.program.aliases ?? []) this.removeLookupKey(alias, member);
  }

  private addLookupKey(key: string, member: Member): void {
    let bucket = this.byAliasOrBareName.get(key);
    if (!bucket) {
      bucket = { nodes: new Map() };
      this.byAliasOrBareName.set(key, bucket);
    }
    if (bucket.nodes.has(member)) return;
    const node: LookupNode = { member, prev: bucket.tail };
    if (bucket.tail) bucket.tail.next = node;
    else bucket.head = node;
    bucket.tail = node;
    bucket.nodes.set(member, node);
  }

  private removeLookupKey(key: string, member: Member): void {
    const bucket = this.byAliasOrBareName.get(key);
    const node = bucket?.nodes.get(member);
    if (!bucket || !node) return;
    if (node.prev) node.prev.next = node.next;
    else bucket.head = node.next;
    if (node.next) node.next.prev = node.prev;
    else bucket.tail = node.prev;
    node.prev = undefined;
    node.next = undefined;
    bucket.nodes.delete(member);
    if (bucket.nodes.size === 0) this.byAliasOrBareName.delete(key);
  }

  private select(target: ProgramPackage | string, selected: Set<Member>): void {
    if (typeof target !== "string") {
      for (const program of target.programs) {
        const member = this.members.get(program.path);
        if (member) selected.add(member);
      }
      return;
    }
    const member = this.find(target);
    if (!member) throw new Error(`Program is not installed: ${target}`);
    selected.add(member);
  }

  private async add(packages: readonly ProgramPackage[]): Promise<void> {
    this.assertLive();
    this.assertCoherent();
    const fresh = this.plan(packages);
    try {
      for (const member of fresh) {
        await this.install(member);
      }
    } catch (error) {
      await this.rollbackMembers(fresh, error);
    }
  }

  private async rollbackMembers(fresh: readonly Member[], error: unknown): Promise<never> {
    const settled = await Promise.allSettled(fresh.map((member) => this.remove(member)));
    const cleanupErrors = settled.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (!cleanupErrors.length) throw error;
    const extra = cleanupErrors.filter((other) => other !== error);
    const rollbackError =
      error instanceof ProgramRollbackError && !extra.length
        ? error
        : new ProgramRollbackError([error].concat(extra), "Program collection rollback failed");
    this.latchDirty(rollbackError);
    throw rollbackError;
  }

  private plan(packages: readonly ProgramPackage[]): Member[] {
    const fresh: Member[] = [];
    const claimed = new Map<string, Member>();
    const stagedPackages = new Map<string, object>();
    for (const pkg of packages) this.planPackage(pkg, fresh, claimed, stagedPackages);
    for (const member of fresh) {
      this.indexMember(member);
      const owner = this.owners.get(member.package.name) ?? {
        identity: packageIdentity(member.package),
        kind: ProgramOwnerKind.ACTIVE,
        members: new Set<Member>(),
        dispose: member.package.dispose,
      };
      owner.members.add(member);
      this.owners.set(member.package.name, owner);
    }
    return fresh;
  }

  private planPackage(
    pkg: ProgramPackage,
    fresh: Member[],
    claimed: Map<string, Member>,
    stagedPackages: Map<string, object>,
    selection: readonly PackageProgram[] = pkg.programs,
  ): void {
    if (!selection.length) return;
    if (pkg.packages) {
      const selected = new Set(selection);
      for (const family of pkg.packages) {
        const matched = family.programs.filter((program) => selected.has(program));
        this.planPackage(family, fresh, claimed, stagedPackages, matched);
      }
      return;
    }
    const identity = packageIdentity(pkg);
    const staged = stagedPackages.get(pkg.name);
    if (staged !== undefined && staged !== identity)
      throw new ProgramConflictError(pkg.name, "different package identity");
    const owner = this.owners.get(pkg.name);
    if (owner && (owner.identity !== identity || owner.kind === ProgramOwnerKind.RETIRING))
      throw new ProgramConflictError(pkg.name, "different package owner");
    stagedPackages.set(pkg.name, identity);
    for (const program of selection) this.planProgram(pkg, program, fresh, claimed);
  }

  private planProgram(
    pkg: ProgramPackage,
    program: PackageProgram,
    fresh: Member[],
    claimed: Map<string, Member>,
  ): void {
    const existing = claimed.get(program.path) ?? this.members.get(program.path);
    if (existing?.program === program && existing.package.name === pkg.name && !existing.removal)
      return;
    const paths = [program.path].concat(program.aliases ?? []);
    for (const path of paths) {
      if (claimed.has(path) || this.find(path))
        throw new ProgramConflictError(path, "different or retiring program already owns it");
    }
    const member = this.member(pkg, program);
    for (const path of paths) claimed.set(path, member);
    fresh.push(member);
  }

  private member(pkg: ProgramPackage, program: PackageProgram): Member {
    const member: Member = {
      admission: new AbortController(),
      package: pkg,
      program,
      mode: "onDemand",
      state: { kind: ProgramLoadKind.REGISTERED },
      handle: Object.freeze({
        name: bareName(program.path),
        path: program.path,
        aliases: Object.freeze((program.aliases ?? []).slice()),
        get mode() {
          return member.mode;
        },
        get state() {
          return member.state;
        },
        preload: () => this.load(member),
        remove: () => this.remove(member),
      }),
    };
    return member;
  }

  private async install(member: Member): Promise<void> {
    this.assertLive();
    if (member.removal) return;
    member.installing = installPrograms(
      this.runtime,
      [selectProgramPackage(member.package, member.program)],
      {
        signal: member.admission.signal,
        launcher: this.options.launcher,
        launchInterpreter: this.host.launchInterpreter,
        onLoad: (_program, state) => {
          if (!member.removal) member.state = Object.freeze(state);
        },
      },
    );
    member.installation = await member.installing;
    if (this.closed || member.removal) await member.installation.dispose();
  }

  private async load(member: Member): Promise<void> {
    this.assertLive();
    this.assertCoherent();
    if (member.removal || this.members.get(member.program.path) !== member)
      throw new Error("Program was removed");
    member.mode = "preload";
    await this.registration;
    try {
      await this.host.load(member.program.path);
      if (member.removal) throw new Error("Program was removed");
    } catch (error) {
      if (!member.removal) member.state = Object.freeze({ kind: ProgramLoadKind.ERROR, error });
      throw error;
    }
  }

  private remove(member: Member): Promise<void> {
    if (member.removal) return member.removal;
    member.admission.abort();
    member.state = Object.freeze({ kind: ProgramLoadKind.REMOVED });
    member.removal = this.retire(member);
    return member.removal;
  }

  private async retire(member: Member): Promise<void> {
    try {
      await this.disposeMemberInstallation(member);
      const owner = this.owners.get(member.package.name);
      owner?.members.delete(member);
      if (owner && !owner.members.size) {
        owner.kind = ProgramOwnerKind.RETIRING;
        await owner.dispose?.();
        this.owners.delete(member.package.name);
      }
      this.unindexMember(member);
    } catch (error) {
      this.latchDirty(error);
      throw error;
    }
  }

  private async disposeMemberInstallation(member: Member): Promise<void> {
    // Calling dispose before yielding closes admission synchronously for installed members.
    const disposal = member.installation?.dispose();
    await disposal;
    if (!member.installing) return;
    let installation: ProgramInstallation | undefined;
    try {
      installation = await member.installing;
    } catch (error) {
      if (error instanceof ProgramRollbackError) throw error;
      return;
    }
    if (installation !== member.installation) await installation.dispose();
  }
}

function bareName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function programView(owner: ProgramCollection): RuntimePrograms {
  return Object.freeze({
    get ready() {
      return owner.ready;
    },
    get path() {
      return owner.path;
    },
    onDemand: (...packages: ProgramPackage[]) => owner.onDemand(...packages),
    preload: (...targets: (ProgramPackage | string)[]) => owner.preload(...targets),
    get: (name: string) => owner.get(name),
    status: () => owner.status(),
    forEach: (callback: (program: ProgramHandle) => void) => owner.forEach(callback),
    [Symbol.iterator]: () => owner[Symbol.iterator](),
  });
}
