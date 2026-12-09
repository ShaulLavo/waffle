import { WasmJsKind } from "../memory/wasm-format.js";
import {
  recordModuleMemory,
  parseModuleMemory,
  type MemoryDeclaration,
} from "../memory/declarations.js";
import {
  snapshotImage,
  type MemberImage,
  type PlanImage,
  type SelfImage,
  type SharedLinkPlan,
} from "./image.js";
import { issueGroupPlan } from "./issuance.js";
export type { SharedLinkPlan } from "./image.js";
import type { Wasi } from "../core/wasi.js";
import {
  invalid,
  inspectProfile,
  isImportedBase,
  requireSignature,
  sameSignature,
  type FunctionExport,
  type GlobalImport,
  type GlobalType,
  type ModuleProfile,
} from "./metadata.js";
import { instantiateGroup, type LinkedGroup } from "./group.js";
import { relayModule } from "./relay.js";
import { growthFree } from "./code.js";

export type { LinkedGroup } from "./group.js";
export interface LinkMemberSource {
  readonly id: string;
  readonly source: Uint8Array;
  readonly cooperative: true;
  readonly checkpoint: { readonly module: string; readonly name: string };
  /** Ordered memory and relocation stages, completed before the instance escapes. */
  readonly initializeMemory: readonly string[];
  /** Ordered constructor and registration stages, run by initialize(). */
  readonly initialize: readonly string[];
}
export interface LinkPlanSource {
  readonly core: LinkMemberSource;
  readonly libraries: readonly LinkMemberSource[];
  readonly reserve: string;
}
export interface LinkHost {
  readonly wasi: Wasi;
  readonly coreImports?: WebAssembly.Imports;
  checkActive(): void;
  enterGuest?(): void;
  bindMemory?(memory: WebAssembly.Memory): void;
}
interface OwnedMember extends LinkMemberSource {
  readonly source: Uint8Array<ArrayBuffer>;
}
interface ValidatedMember {
  readonly source: OwnedMember;
  readonly profile: ModuleProfile;
  readonly declarations: readonly MemoryDeclaration[];
  readonly automaticRelocation: boolean;
}
interface SelfPlan extends Omit<SelfImage, "targetSlots"> {
  readonly targetSlots: ReadonlyMap<string, number>;
}
export interface CompiledMember extends Omit<MemberImage, "self"> {
  readonly self: SelfPlan;
}
export interface PlanData extends Omit<PlanImage, "core" | "libraries"> {
  readonly core: CompiledMember;
  readonly libraries: readonly CompiledMember[];
}
interface ProfiledMember extends MemberImage {
  readonly profile: ModuleProfile;
}
const plans = new WeakMap<PreparedLinkPlan, PlanData>();
const NO_SELF: SelfImage = { targets: [], targetSlots: [], relay: undefined };

export class PreparedLinkPlan {
  private constructor(
    readonly entryModule: WebAssembly.Module,
    readonly shared: SharedLinkPlan,
  ) {}
  /** Return the exact compiled core or library by source id, without executing it. */
  memberModule(id: string): WebAssembly.Module {
    const data = plans.get(this);
    if (!data) invalid("plan", "expected a local prepared plan, not a clone or manifest");
    if (data.core.id === id) return data.core.module;
    const member = data.libraries.find((entry) => entry.id === id);
    if (!member) invalid(id, "unknown member id");
    return member.module;
  }
  static async prepare(source: LinkPlanSource): Promise<PreparedLinkPlan> {
    const owned = snapshotPlan(source);
    const members = [owned.core].concat(owned.libraries);
    const ids = members.map((member) => member.id);
    if (new Set(ids).size !== ids.length) invalid("plan", "duplicate member id");
    const validated = members.map((member, index) => validateMember(member, index !== 0));
    const coreInput = validated[0]!;
    if (coreInput.profile.pie)
      validated.forEach((member) => {
        if (!growthFree(member.source.source, member.source.id))
          invalid(
            member.source.id,
            "a memory group image cannot use memory.grow; grow through group_grow",
          );
      });
    requireSignature(coreInput.profile, coreInput.source.id, "_start", [], []);
    requireSignature(coreInput.profile, coreInput.source.id, owned.reserve, [0x7f, 0x7f], [0x7f]);
    // Every rejection is observed as compilation starts. All byte reads end before this await.
    const results = await Promise.allSettled(validated.map(compileMember));
    const compiled = results.map((result, index) => {
      if (result.status === "rejected") return formatError(members[index]!.id, result.reason);
      return result.value;
    });
    const core = compiled[0]!;
    if (core.profile.pie)
      compiled.forEach((member) => {
        if (
          WebAssembly.Module.exports(member.module).some(
            (entry) => entry.kind === WasmJsKind.Memory,
          )
        )
          invalid(member.id, "a memory group image cannot export the shared memory");
      });
    const libraries: MemberImage[] = [];
    for (const member of compiled.slice(1))
      libraries.push({ ...member, self: await selectProviders(core, member) });
    const importedAddresses = new Set(
      compiled
        .slice(1)
        .flatMap((member) =>
          member.profile.globalImports
            .filter((entry) => entry.module === "GOT.mem")
            .map((entry) => entry.name),
        ),
    );
    const relativeAddresses = Array.from(core.profile.relativeExports).filter((name) =>
      importedAddresses.has(name),
    );
    const image = snapshotImage({
      core,
      libraries,
      reserve: owned.reserve,
      pie: core.profile.pie,
      relativeAddresses,
    });
    const plan = Object.freeze(new PreparedLinkPlan(core.module, image));
    plans.set(plan, localData(image));
    if (image.pie)
      issueGroupPlan(image, core.module, (await import("../group/state.js")).MemoryGroups);
    return plan;
  }
  /** Synchronous receiving-side adoption. No parsing, hashing or compilation. */
  static adopt(shared: SharedLinkPlan): PreparedLinkPlan {
    const image = snapshotImage(shared);
    const plan = Object.freeze(new PreparedLinkPlan(image.core.module, image));
    plans.set(plan, localData(image));
    return plan;
  }
}

function localMember(member: MemberImage): CompiledMember {
  const targetSlots = new Map(
    member.self.targetSlots.map((entry): [string, number] => [entry.name, entry.slot]),
  );
  return { ...member, self: { ...member.self, targetSlots } };
}
function localData(image: PlanImage): PlanData {
  return { ...image, core: localMember(image.core), libraries: image.libraries.map(localMember) };
}

/**
 * wasm-ld imports a shared library's visible definitions so they stay preemptible: the same
 * member exports the definition under the import's name. A core export of that name that is not
 * a function is a conflict, and a same-side export must be a definition, not a re-exported import.
 */
function sameSideFunction(
  member: ProfiledMember,
  coreExports: ReadonlySet<string>,
  namespace: string,
  name: string,
): FunctionExport | undefined {
  if (coreExports.has(name))
    invalid(member.id, `core export ${namespace}.${name} must be a function`);
  const local = member.profile.functions.get(name);
  if (local && !local.defined)
    invalid(
      member.id,
      `${namespace}.${name} same-side export re-exports an import, not a definition`,
    );
  return local;
}

/** A PIE core imports its stack pointer; a side shares that same imported global. */
function coreGlobal(core: ModuleProfile, entry: GlobalImport): GlobalType | undefined {
  const exported = core.globalExports.get(entry.name);
  if (exported || !core.pie || entry.module !== "env") return exported;
  return core.globalImports.find((global) => global.module === "env" && global.name === entry.name);
}

function requireCoreGlobal(core: ModuleProfile, member: string, entry: GlobalImport): void {
  const mutable = entry.module !== "GOT.mem" && entry.mutable;
  const provider = coreGlobal(core, entry);
  if (provider?.value === entry.value && provider.mutable === mutable) return;
  invalid(
    member,
    `${entry.module}.${entry.name} requires a core ${mutable ? "mutable" : "immutable"} i32 global export`,
  );
}

/** Core preempts; otherwise only a defined same-member export of the exact type binds. */
async function selectProviders(core: ProfiledMember, member: ProfiledMember): Promise<SelfImage> {
  const coreExports = new Set(
    Array.from(WebAssembly.Module.exports(core.module), (entry) => entry.name),
  );
  const selfBound: string[] = [];
  for (const entry of member.profile.functionImports) {
    if (entry.module !== "env") continue;
    const coreProvider = core.profile.functions.get(entry.name);
    if (coreProvider && !sameSignature(coreProvider, entry))
      invalid(member.id, `env.${entry.name} has an incompatible core function signature`);
    if (coreProvider) continue;
    const provider = sameSideFunction(member, coreExports, "env", entry.name);
    if (!provider)
      invalid(
        member.id,
        `unresolved ${entry.binding === "weak" ? "weak direct" : "required"} function env.${entry.name}`,
      );
    if (!sameSignature(provider, entry))
      invalid(member.id, `env.${entry.name} has an incompatible same-side function signature`);
    selfBound.push(entry.name);
  }
  for (const entry of member.profile.globalImports) {
    if (entry.module === "GOT.func" || isImportedBase(entry.module, entry.name)) continue;
    requireCoreGlobal(core.profile, member.id, entry);
  }
  for (const entry of member.profile.globalImports) {
    if (entry.module !== "GOT.func" || core.profile.functions.has(entry.name)) continue;
    if (!sameSideFunction(member, coreExports, "GOT.func", entry.name))
      invalid(member.id, `GOT.func.${entry.name} requires a core or same-side function export`);
    selfBound.push(entry.name);
  }
  return selfImage(member.profile, selfBound);
}

/** One relay slot per same-side definition, shared by every name bound to it. */
async function selfImage(profile: ModuleProfile, names: readonly string[]): Promise<SelfImage> {
  if (!names.length) return NO_SELF;
  const targets: string[] = [];
  const slotByFunction = new Map<number, number>();
  const targetSlots = new Map<string, number>();
  for (const name of names) {
    const index = profile.functions.get(name)!.index;
    const slot = slotByFunction.get(index) ?? targets.push(name) - 1;
    slotByFunction.set(index, slot);
    targetSlots.set(name, slot);
  }
  const signatures = targets.map((name) => profile.functions.get(name)!);
  return {
    targets,
    targetSlots: Array.from(targetSlots, ([name, slot]) => ({ name, slot })),
    relay: await WebAssembly.compile(relayModule(signatures)),
  };
}

function snapshotPlan(source: LinkPlanSource): {
  core: OwnedMember;
  libraries: OwnedMember[];
  reserve: string;
} {
  return {
    core: snapshot(source.core),
    libraries: Array.from(source.libraries, snapshot),
    reserve: source.reserve,
  };
}

function snapshot(member: LinkMemberSource): OwnedMember {
  if (!(member.source instanceof Uint8Array)) invalid(member.id, "source must be exact bytes");
  // oxlint-disable-next-line typescript/no-unnecessary-boolean-literal-compare -- Validates untyped runtime input: only the literal `true` passes, not any truthy value.
  if (member.cooperative !== true) invalid(member.id, "explicit cooperative trust is required");
  return {
    id: member.id,
    source:
      member.source.buffer instanceof ArrayBuffer
        ? new Uint8Array(member.source.buffer, member.source.byteOffset, member.source.byteLength)
        : new Uint8Array(member.source),
    cooperative: true,
    checkpoint: { module: member.checkpoint.module, name: member.checkpoint.name },
    initializeMemory: copyStageNames(member, "initializeMemory"),
    initialize: copyStageNames(member, "initialize"),
  };
}

const RELOCATION = "__wasm_apply_data_relocs";

function copyStageNames(
  member: LinkMemberSource,
  field: "initializeMemory" | "initialize",
): readonly string[] {
  const stages = member[field];
  if (!Array.isArray(stages)) invalid(member.id, `${field} must list export names`);
  const names = Array.from(stages);
  if (!names.every((name) => typeof name === "string"))
    invalid(member.id, `${field} must list export names`);
  return names;
}

function validateStages(member: LinkMemberSource, profile: ModuleProfile, side: boolean): boolean {
  const scheduled = new Set<number>();
  const entry = profile.functions.get("_start");
  const relocation = profile.functions.get(RELOCATION);
  const memoryStages = member.initializeMemory;
  const allStages = memoryStages.concat(member.initialize);
  for (const name of allStages) {
    requireSignature(profile, member.id, name, [], []);
    const fn = profile.functions.get(name)!;
    if (fn.index === entry?.index)
      invalid(member.id, `initializer ${name} is owned by command entry`);
    if (scheduled.has(fn.index)) invalid(member.id, `duplicate initializer ${name}`);
    scheduled.add(fn.index);
    if (fn.index === relocation?.index && !memoryStages.some((stage) => stage === name))
      invalid(member.id, `relocation ${name} must be a memory stage`);
  }
  if (profile.passiveData && !memoryStages.length)
    invalid(member.id, "passive data requires declared memory stages");
  const listedRelocation = Boolean(
    relocation &&
    memoryStages.some((name) => profile.functions.get(name)?.index === relocation.index),
  );
  const firstStage = memoryStages[0];
  if (
    profile.passiveData &&
    relocation &&
    firstStage !== undefined &&
    profile.functions.get(firstStage)?.index === relocation.index
  )
    invalid(member.id, "relocation cannot precede passive memory initialization");
  if (relocation && !listedRelocation && (profile.passiveData || profile.pie))
    invalid(member.id, `${RELOCATION} must be a declared memory stage`);
  return Boolean(relocation && side && !listedRelocation);
}

function formatError(id: string, error: unknown): never {
  if (error instanceof WebAssembly.CompileError) invalid(id, error.message);
  throw error;
}

function validateMember(member: OwnedMember, side: boolean): ValidatedMember {
  const profile = inspectProfile(member.source, member.id, side);
  const automaticRelocation = validateStages(member, profile, side);
  if (profile.functions.has(RELOCATION)) requireSignature(profile, member.id, RELOCATION, [], []);
  try {
    return {
      source: member,
      profile,
      automaticRelocation,
      declarations: parseModuleMemory(member.source),
    };
  } catch (error) {
    return formatError(member.id, error);
  }
}

async function compileMember(member: ValidatedMember): Promise<ProfiledMember> {
  const source = member.source;
  const module = await WebAssembly.compile(source.source);
  recordModuleMemory(module, member.declarations);
  const checkpoint = source.checkpoint;
  if (
    !WebAssembly.Module.imports(module).some(
      (entry) =>
        entry.kind === "function" &&
        entry.module === checkpoint.module &&
        entry.name === checkpoint.name,
    )
  )
    invalid(source.id, `checkpoint import ${checkpoint.module}.${checkpoint.name} is absent`);
  return {
    id: source.id,
    module,
    profile: member.profile,
    layout: member.profile.memory,
    baseOffsets: member.profile.baseOffsets,
    initializeMemory: source.initializeMemory,
    initialize: source.initialize,
    automaticRelocation: member.automaticRelocation,
    self: NO_SELF,
  };
}

export const prepareLinkPlan = PreparedLinkPlan.prepare;
export const adoptLinkPlan = PreparedLinkPlan.adopt;
export function instantiateLinkPlan(plan: PreparedLinkPlan, host: LinkHost): LinkedGroup {
  const data = plans.get(plan);
  if (!data) invalid("plan", "expected a local prepared plan, not a clone or manifest");
  return instantiateGroup(data, host);
}
