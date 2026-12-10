import { atomicsLoad, atomicsStore } from "../../proc/intrinsics/core.js";
import {
  GRANT_REQUIREMENT_SLOTS,
  GRANT_RIGHT_ANY_OF,
  GRANT_RIGHT_NONE,
  GrantRequirementWord,
  VfsOpcode,
  WORD_GRANT_REQUIREMENTS,
  loadU64,
  storeI64,
} from "./lane-layout.js";

/**
 * A WASI right a request runs under: slot `fd` (at `incarnation`, `0`: any) must hold `right` in
 * its exact grant (all of its bits, or with `anyOf` any one) when the kernel starts the request.
 */
export interface GrantRequirement {
  readonly fd: number;
  readonly incarnation: number;
  readonly right: bigint;
  readonly anyOf: boolean;
}

export const NO_GRANT_REQUIREMENTS: readonly GrantRequirement[] = [];

/**
 * Whether a request with `opcode` runs under the enclosing scope's requirements. Slot bookkeeping
 * (describing or narrowing a grant, closing or reserving a slot) may touch another slot inside a scope, so it
 * never does.
 */
export function carriesGrantRequirements(opcode: number): boolean {
  return (
    opcode !== VfsOpcode.DESCRIBE_SLOT &&
    opcode !== VfsOpcode.NARROW_GRANT &&
    opcode !== VfsOpcode.CLOSE &&
    opcode !== VfsOpcode.CLOSE_MANY &&
    opcode !== VfsOpcode.RESERVE_FD
  );
}

function requirementWord(slot: number, word: number): number {
  return WORD_GRANT_REQUIREMENTS + slot * GrantRequirementWord.STRIDE + word;
}

/** Publish `requirements` into a lane header, clearing the unused slots. */
export function storeGrantRequirements(
  ctrl: Int32Array,
  requirements: readonly GrantRequirement[],
): void {
  for (let slot = 0; slot < GRANT_REQUIREMENT_SLOTS; slot++) {
    const requirement = requirements[slot];
    const rights = requirement === undefined ? GRANT_RIGHT_NONE : encodedRights(requirement);
    atomicsStore(ctrl, requirementWord(slot, GrantRequirementWord.FD), requirement?.fd ?? 0);
    atomicsStore(
      ctrl,
      requirementWord(slot, GrantRequirementWord.INCARNATION),
      requirement?.incarnation ?? 0,
    );
    storeI64(
      ctrl,
      requirementWord(slot, GrantRequirementWord.RIGHT_LO),
      requirementWord(slot, GrantRequirementWord.RIGHT_HI),
      rights,
    );
  }
}

function encodedRights(requirement: GrantRequirement): bigint {
  return requirement.anyOf ? requirement.right | GRANT_RIGHT_ANY_OF : requirement.right;
}

/** The requirements a lane header names. */
export function loadGrantRequirements(ctrl: Int32Array): readonly GrantRequirement[] {
  let requirements = NO_GRANT_REQUIREMENTS;
  for (let slot = 0; slot < GRANT_REQUIREMENT_SLOTS; slot++) {
    const rights = loadU64(
      ctrl,
      requirementWord(slot, GrantRequirementWord.RIGHT_LO),
      requirementWord(slot, GrantRequirementWord.RIGHT_HI),
    );
    if (rights === GRANT_RIGHT_NONE) continue;
    requirements = requirements.concat({
      fd: atomicsLoad(ctrl, requirementWord(slot, GrantRequirementWord.FD)),
      incarnation: atomicsLoad(ctrl, requirementWord(slot, GrantRequirementWord.INCARNATION)) >>> 0,
      right: rights & ~GRANT_RIGHT_ANY_OF,
      anyOf: (rights & GRANT_RIGHT_ANY_OF) !== 0n,
    });
  }
  return requirements;
}
