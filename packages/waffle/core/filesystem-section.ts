import { FilesystemError } from "./filesystem.js";
import {
  Int32ArrayConstructor,
  atomicsAdd,
  atomicsLoad,
  atomicsNotify,
  typedArrayLength,
} from "../proc/intrinsics/core.ts";
import type { VfsIdentity } from "../vfs/runtime-bridge.js";
import { claimBootstrap } from "./control/bootstrap-claim.ts";
import {
  OwnerState,
  RevocationState,
  REVOCATION_WORD,
  SECTION_COUNT_WORD,
} from "./shared-fs-cells.ts";

// Must match vfs/transport/lane-layout.ts. Core imports only vfs types, never vfs runtime code.
const LANE_WORD_STATE = 0;
const LANE_WORD_OWNER_EPOCH = 3;
const LANE_STATE_OWNER_LOST = 4;

export function isRevoked(connection: VfsIdentity): boolean {
  const ctrl = new Int32ArrayConstructor(connection.sab, 0, 64);
  if (
    atomicsLoad(ctrl, LANE_WORD_OWNER_EPOCH) !== connection.ownerEpoch ||
    atomicsLoad(ctrl, LANE_WORD_STATE) === LANE_STATE_OWNER_LOST
  ) {
    return true;
  }
  const states = new Int32ArrayConstructor(connection.ownerStates);
  if (
    connection.owner < typedArrayLength(states) &&
    atomicsLoad(states, connection.owner) === OwnerState.REVOKED
  )
    return true;
  for (let i = 0; i < connection.revocations.length; i++) {
    const revocation = new Int32ArrayConstructor(connection.revocations[i]!);
    if (atomicsLoad(revocation, REVOCATION_WORD) !== RevocationState.LIVE) return true;
  }
  return false;
}

/** Admission must precede every client lock, pin change or page write. The shared count handles
 * nested synchronous operations and multiple users of one identity. Never hold a section across
 * an await or a call into guest Wasm. Revocation is checked AFTER admission: the supervisor's
 * revoke-then-zero observation proves that any later entrant will abort before touching storage. */
export class FilesystemSection {
  private readonly cells: Int32Array;
  constructor(
    connection: VfsIdentity,
    private readonly revoked: () => boolean = () => isRevoked(connection),
  ) {
    // A bootstrap's own identity admits nothing once the broker retired its Worker image.
    if (!claimBootstrap(connection))
      throw new FilesystemError(11, "Filesystem image was retired before it started");
    this.cells = new Int32ArrayConstructor(connection.sections);
  }
  enter(): void {
    atomicsAdd(this.cells, SECTION_COUNT_WORD, 1);
    if (!this.revoked()) return;
    this.exit();
    throw new FilesystemError(11);
  }
  exit(): void {
    if (atomicsAdd(this.cells, SECTION_COUNT_WORD, -1) === 1)
      atomicsNotify(this.cells, SECTION_COUNT_WORD);
  }
}
