// Verifies that every quality gate actually fails on fresh synthetic violations. Each probe family
// lives in its own module here; see docs/quality.md.
import {
  sharedReservationFindings,
  unaccountedSharedConstruction,
  unaccountedSharedMessage,
} from "../shared-reservations.js";
import { gateProbes } from "./gate-probes.ts";
import { gitBaseProbes } from "./git-base-probes.ts";
import { checkStopped, root, stopProbes } from "./harness.ts";
import { operationProbes } from "./operation-probes.ts";
import { ownershipProbes } from "./ownership-probes.ts";
import { sessionParityProbes } from "./session-parity-probes.ts";
import { createProbeWorkspace, removeProbeWorkspace } from "./workspace.ts";

const sharedFindings = sharedReservationFindings(root);
if (sharedFindings.length) throw new Error(unaccountedSharedMessage(sharedFindings));
if (
  !unaccountedSharedConstruction(
    "browser/quality-seed.ts",
    "new SharedArrayBuffer(0, { maxByteLength: 1024 })",
  )
)
  throw new Error("Shared reservation guard accepted its seeded violation");
process.once("SIGINT", stopProbes);
process.once("SIGTERM", stopProbes);

// Each invocation owns only its workspace's fresh paths. Cleanup also runs when a child fails or
// times out.
const workspace = await createProbeWorkspace();
try {
  await gateProbes(workspace);
  await ownershipProbes(workspace);
  await gitBaseProbes(workspace);
  await operationProbes(workspace);
  await sessionParityProbes(workspace);
} finally {
  await removeProbeWorkspace(workspace);
  process.removeListener("SIGINT", stopProbes);
  process.removeListener("SIGTERM", stopProbes);
}
checkStopped();
