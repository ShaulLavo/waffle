import { createRuntime } from "../../index.js";
import {
  defineProgramPackage,
  ProgramRollbackError,
  type GuestLauncher,
} from "../../programs/index.js";
import { createProgramShell } from "./program-shell.js";
import { wasiCat } from "./wasi-cat.js";
import type { DescriptorTable } from "../../core/descriptors.js";

const tables: DescriptorTable[] = [];
const fenceError = new Error("worker failed to terminate");
let disposals = 0;
let guestContext: Parameters<GuestLauncher>[0] | undefined;

const pkg = defineProgramPackage({
  name: "cat",
  programs: [{ path: "/usr/bin/cat", aliases: ["/bin/cat"], source: async () => wasiCat() }],
  dispose: async () => {
    disposals++;
  },
});

const owner = createRuntime({
  workers: { fs: new URL("../../browser/fs-worker.ts", import.meta.url) },
  filesystem: { storage: "memory" },
  programs: {
    onDemand: [pkg],
    launcher: (guest) => {
      guestContext = guest;
      guest.started();
      return {
        terminate: async () => {
          throw fenceError;
        },
      };
    },
  },
});

await owner.programs.ready;
const shell = await createProgramShell(owner, tables);
const running = await shell.spawn("/bin/cat", ["cat"]);
while (!guestContext) await Bun.sleep(1);

const removal = owner.programs
  .get("cat")!
  .remove()
  .then(
    () => {
      throw new Error("expected removal failure");
    },
    (error: unknown) => error,
  );
guestContext.exit(0);
await running.exit;

const error = await removal;
if (error !== fenceError) {
  throw new Error(`Expected exact fenceError, got ${String(error)}`);
}
if (disposals !== 0) {
  throw new Error(`Expected 0 package disposals after fence failure, got ${disposals}`);
}
let coherentFailed = false;
try {
  await owner.programs.onDemand(pkg);
} catch (cause) {
  coherentFailed = cause instanceof ProgramRollbackError;
}
if (!coherentFailed) {
  throw new Error("Expected ProgramRollbackError on subsequent program admission");
}

let leaseStillHeld = false;
try {
  owner.registerProgram("/usr/bin/cat", {
    adapter: "none",
    source: async () => wasiCat(),
  });
} catch {
  leaseStillHeld = true;
}
if (!leaseStillHeld) {
  throw new Error("Expected installed program lease to remain held after failed activity.fence()");
}

let disposeRejected = false;
try {
  await owner.dispose();
} catch {
  disposeRejected = true;
}
if (!disposeRejected) {
  throw new Error("Expected runtime.dispose() to reject when physical stop failed");
}
for (const table of tables) table.dispose();
process.exit(0);
