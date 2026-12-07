import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { controlLoad, packedControl } from "../proc/control.js";
import {
  activateDirectoryTerminalCredit,
  collectDirectoryJob,
  collectDirectoryProcess,
  confirmDirectoryProcess,
  directoryControls,
  directoryJob,
  directoryState,
  findDirectoryJob,
  publishReservedDirectoryRow,
  releaseDirectoryStampUnit,
  reserveDirectoryForkRow,
  reserveDirectoryProcess,
  reserveDirectorySpawn,
  reserveDirectoryTerminalCredit,
  returnDirectoryProcess,
  settleDirectoryJobLifetimes,
  stampDirectoryAdmission,
  type DirectoryHandle,
} from "../proc/directory.js";
import { ProcessIdentityAllocator } from "../proc/identity.js";
import { claimOutcome, readOutcome } from "../proc/outcome.js";
import { initializeSpawnSignals } from "../proc/signals.js";
import { START_DIAGNOSTIC_WORDS } from "../proc/start-diagnostic.js";
import { startFailure } from "../proc/start-failure.js";
import { ProcessErrno, ProcessError, type ProcessExit } from "../proc/types.js";
import { createWorkerProcessTransport, workerProcessState } from "../proc/worker-client.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const procDir = fileURLToPath(new URL("../proc", import.meta.url));
const PROCESS_WORDS = 87 + START_DIAGNOSTIC_WORDS;

function processRow(directory: SharedArrayBuffer, slot: number): BigInt64Array {
  return new BigInt64Array(directory, 32 + slot * PROCESS_WORDS * 8, PROCESS_WORDS);
}

function jobRow(directory: SharedArrayBuffer, capacity: number, slot: number): BigInt64Array {
  return new BigInt64Array(directory, 32 + (capacity * PROCESS_WORDS + slot * 10) * 8, 10);
}

function exitAndConfirm(handle: DirectoryHandle, outcome: ProcessExit): void {
  const state = directoryState(handle);
  claimOutcome(state.signals.outcome, outcome);
  returnDirectoryProcess(handle);
  confirmDirectoryProcess(handle);
}

test("Gate 5: individual and bulk job collection forward phase-2 process and phase-2 new-job edges so ancestor H retains full control", () => {
  const root = createWorkerProcessTransport({ capacity: 8 });
  const ids = new ProcessIdentityAllocator(root.identity);
  // Hierarchy: H (root) -> G (jobG) -> P (jobP) -> C (phase-2 child in jobP) AND D (phase-2 child in new jobD).
  const gPid = ids.pid();
  const gJob = ids.job();
  const g = reserveDirectoryProcess(root, gPid, root.pid, gJob, root.pid);

  const pPid = ids.pid();
  const pJob = ids.job();
  const p = reserveDirectoryProcess(g, pPid, g.pid, pJob, g.pid);

  // Sibling S keeps pJob pending while P exits and is individually reaped.
  const sPid = ids.pid();
  const pState = directoryState(p);
  const s = reserveDirectoryProcess(g, sPid, g.pid, pJob, g.pid, pState.jobSlot);

  // Child C enters phase 2 under P in pJob (paused right before publication).
  const cPid = ids.pid();
  let dPublished!: DirectoryHandle & { stamp?: Parameters<typeof releaseDirectoryStampUnit>[0] };

  // Create phase-2 child C (in pJob) and phase-2 child D (creating new jobD) via nested beforePublish hooks.
  const dPid = ids.pid();
  const dJob = ids.job();
  stampDirectoryAdmission(root.directory);
  const cPublished = reserveDirectorySpawn(
    p,
    cPid,
    pJob,
    g.pid,
    pState.jobSlot,
    false,
    "independent",
    "process",
    undefined,
    {
      armWitness: true,
      beforePublish: () => {
        // While C is phase 2 under P, also stage D + new jobD in phase 2 under P!
        stampDirectoryAdmission(root.directory);
        dPublished = reserveDirectorySpawn(
          p,
          dPid,
          dJob,
          p.pid,
          undefined,
          false,
          "independent",
          "process",
          undefined,
          {
            armWitness: true,
            beforePublish: () => {
              // Step 1: P exits and is INDIVIDUALLY reaped while both C and D+jobD are phase 2!
              // Individual collector forwards C.raw[73] -> G and jobD.raw[6] -> G!
              exitAndConfirm(p, { kind: "exited", code: 0, status: 0 });
              collectDirectoryProcess(p);

              // Step 2: G exits and H BULK-COLLECTS G's job while C and D+jobD are STILL phase 2!
              // Bulk collector forwards C.raw[73] -> H and jobD.raw[6] -> H!
              exitAndConfirm(g, { kind: "exited", code: 0, status: 0 });
              const gSlot = directoryState(g).jobSlot;
              collectDirectoryJob(root.directory, gSlot, gJob);
            },
          },
        );
      },
    },
  );
  releaseDirectoryStampUnit(
    (cPublished as { stamp: Parameters<typeof releaseDirectoryStampUnit>[0] }).stamp,
  );
  releaseDirectoryStampUnit(dPublished.stamp!);

  // After both publish, H (root) MUST control both C and D and jobD!
  const cState = directoryState(cPublished);
  const dState = directoryState(dPublished);
  expect(directoryControls(root.directory, () => controlLoad(cState.controlParent), root.pid)).toBe(
    true,
  );
  expect(directoryControls(root.directory, () => controlLoad(dState.controlParent), root.pid)).toBe(
    true,
  );
  expect(controlLoad(cState.controlParent)).toBe(root.pid);
  const jobDHeader = findDirectoryJob(root.directory, dJob);
  expect(jobDHeader).toBeDefined();
  expect(controlLoad(jobDHeader!.controlParent)).toBe(root.pid);
  // Clean up sibling S (its parent G is dead, so confirmation synchronously retires orphan S).
  exitAndConfirm(s, { kind: "exited", code: 0, status: 0 });
});

test("Gate 5: racing 2 -> 1 -> 3 freeze between collector slotToken and slotWord(73) loads helps frozen descendant", () => {
  // Run with a pre-import Atomics.load interceptor so captured atomicsLoad sees the exact 2 -> 1 -> 3 race.
  const script = `
    const realLoad = Atomics.load;
    let targetBuf = null;
    let targetOffset = -1;
    let targetPid = 0;
    let targetParentPid = 0;
    let injected = false;
    Atomics.load = function (arr, idx) {
      const value = realLoad.call(Atomics, arr, idx);
      if (
        !injected &&
        targetBuf &&
        arr instanceof BigInt64Array &&
        arr.buffer === targetBuf &&
        arr.byteOffset + idx * 8 === targetOffset &&
        value === ((BigInt(targetPid) << 32n) | 1n)
      ) {
        injected = true;
        // Simulate racing collector transitioning C: phase 2 -> 1 -> 3 and freezing raw[73] to -(parentPid + 1).
        Atomics.store(arr, idx, (BigInt(targetPid) << 32n) | 3n);
        Atomics.store(
          arr,
          idx + 73,
          (BigInt(targetPid) << 32n) | (BigInt(-(targetParentPid + 1)) & 0xffffffffn),
        );
        return (BigInt(targetPid) << 32n) | 2n;
      }
      return value;
    };

    const {
      collectDirectoryProcess,
      confirmDirectoryProcess,
      directoryState,
      reserveDirectoryProcess,
      returnDirectoryProcess,
    } = await import(${JSON.stringify(`${procDir}/directory.ts`)});
    const { ProcessIdentityAllocator } = await import(${JSON.stringify(`${procDir}/identity.ts`)});
    const { claimOutcome } = await import(${JSON.stringify(`${procDir}/outcome.ts`)});
    const { START_DIAGNOSTIC_WORDS } = await import(${JSON.stringify(`${procDir}/start-diagnostic.ts`)});
    const { createWorkerProcessTransport } = await import(${JSON.stringify(`${procDir}/worker-client.ts`)});

    const words = 87 + START_DIAGNOSTIC_WORDS;
    const root = createWorkerProcessTransport({ capacity: 6 });
    const ids = new ProcessIdentityAllocator(root.identity);
    const p = reserveDirectoryProcess(root, ids.pid(), root.pid, ids.job(), root.pid);
    const c = reserveDirectoryProcess(p, ids.pid(), p.pid, ids.job(), p.pid);

    // Exit and confirm ONLY p; mark c returned so once helped to phase 4 it frees to 0n.
    returnDirectoryProcess(c);
    claimOutcome(directoryState(p).signals.outcome, { kind: "exited", code: 0 });
    returnDirectoryProcess(p);
    confirmDirectoryProcess(p);

    const cRaw = new BigInt64Array(root.directory, 32 + c.slot * words * 8, words);
    targetBuf = root.directory;
    targetOffset = cRaw.byteOffset;
    targetPid = c.pid;
    targetParentPid = p.pid;

    collectDirectoryProcess(p);
    const finalWord0 = realLoad.call(Atomics, cRaw, 0);
    if (!injected || finalWord0 !== 0n) {
      throw new Error("race failed: " + JSON.stringify({ injected, finalWord0: finalWord0.toString() }));
    }
    console.log(JSON.stringify({ ok: true }));
  `;
  const proc = Bun.spawnSync(["bun", "-e", script], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `subprocess failed (${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString()}\nSTDERR:\n${proc.stderr.toString()}`,
    );
  }
  expect(JSON.parse(proc.stdout.toString().trim())).toEqual({ ok: true });
});

for (const callerOutcome of [
  { label: "exited", outcome: { kind: "exited", code: 0 } as ProcessExit, expectedLifetime: 2 },
  {
    label: "start-failed",
    outcome: startFailure(new ProcessError(ProcessErrno.SRCH, "missing")),
    expectedLifetime: 2,
  },
  {
    label: "signaled",
    outcome: { kind: "signaled", code: 9 } as ProcessExit,
    expectedLifetime: 3,
  },
] as const) {
  test(`Gate 5: stable phase-2 caller-fatal barrier (${callerOutcome.label}) settles cleanly on individual & bulk collection`, () => {
    for (const mode of ["individual", "bulk"] as const) {
      const root = createWorkerProcessTransport({ capacity: 6 });
      const ids = new ProcessIdentityAllocator(root.identity);
      const pPid = ids.pid();
      const pJob = ids.job();
      const p = reserveDirectoryProcess(root, pPid, root.pid, pJob, root.pid);

      const cPid = ids.pid();
      const cJob = ids.job();
      stampDirectoryAdmission(root.directory);
      const child = reserveDirectorySpawn(
        p,
        cPid,
        cJob,
        p.pid,
        undefined,
        false,
        "caller-fatal",
        "process",
        undefined,
        {
          armWitness: true,
          beforePublish: () => {
            exitAndConfirm(p, callerOutcome.outcome);
            if (mode === "individual") {
              collectDirectoryProcess(p);
            } else {
              const pJobSlot = directoryState(p).jobSlot;
              collectDirectoryJob(root.directory, pJobSlot, pJob);
            }
          },
        },
      );
      releaseDirectoryStampUnit(child.stamp);

      const group = findDirectoryJob(root.directory, cJob)!;
      expect(controlLoad(group.lifetime)).toBe(callerOutcome.expectedLifetime);
      const childOutcome = readOutcome(directoryState(child).signals.outcome);
      if (callerOutcome.expectedLifetime === 3) {
        expect(childOutcome).toMatchObject({ kind: "signaled", code: 9 });
      } else {
        expect(childOutcome).toBeNull();
      }
      // Subsequent sweep never throws "owned job lost its owner identity".
      expect(() => settleDirectoryJobLifetimes(root.directory)).not.toThrow();
    }
  });

  test(`Gate 5: crossing-publication (2 -> 1) and post-freeze phase-3 caller-fatal barrier (${callerOutcome.label})`, () => {
    const capacity = 6;
    const root = createWorkerProcessTransport({ capacity });
    const ids = new ProcessIdentityAllocator(root.identity);
    const pPid = ids.pid();
    const pJob = ids.job();
    const p = reserveDirectoryProcess(root, pPid, root.pid, pJob, root.pid);
    const pRaw = processRow(root.directory, p.slot);

    const cPid = ids.pid();
    const cJob = ids.job();
    // 1. Crossing publication: publish C+cJob, then put P directly into actual phase 3 (frozen!)
    // before settling cJob, verifying the unified helper accepts packedControl(cJob, 1) and reads
    // P's terminal outcome in phase 3 without throwing "owned job lost its owner identity".
    const child = reserveDirectoryProcess(
      p,
      cPid,
      p.pid,
      cJob,
      p.pid,
      undefined,
      false,
      "caller-fatal",
    );
    const cJobSlot = directoryState(child).jobSlot;
    const jRaw = jobRow(root.directory, capacity, cJobSlot);
    expect(Atomics.load(jRaw, 0)).toBe(packedControl(cJob, 1));
    expect(controlLoad(directoryJob(root.directory, cJobSlot, cJob).lifetime)).toBe(1);

    // P has terminal outcome and is ALREADY frozen in actual phase 3 before settleDirectoryJobLifetimes runs!
    claimOutcome(directoryState(p).signals.outcome, callerOutcome.outcome);
    returnDirectoryProcess(p);
    confirmDirectoryProcess(p);
    Atomics.store(pRaw, 0, packedControl(pPid, 3));

    expect(() => settleDirectoryJobLifetimes(root.directory)).not.toThrow();
    expect(controlLoad(directoryJob(root.directory, cJobSlot, cJob).lifetime)).toBe(
      callerOutcome.expectedLifetime,
    );
    const childOutcome = readOutcome(directoryState(child).signals.outcome);
    if (callerOutcome.expectedLifetime === 3) {
      expect(childOutcome).toMatchObject({ kind: "signaled", code: 9 });
    } else {
      expect(childOutcome).toBeNull();
    }
  });
}

test("Gate 5: publishReservedDirectoryRow inherits pgid/sid, sets STARTED on preset-outcome, and enforces post-publish SIGKILL on closing job", () => {
  const root = createWorkerProcessTransport({ capacity: 6 });
  const ids = new ProcessIdentityAllocator(root.identity);
  const ownerPid = ids.pid();
  const owner = reserveDirectoryProcess(root, ownerPid, root.pid, ids.job(), root.pid);
  const parentJob = ids.job();
  const parentPid = ids.pid();
  const parent = reserveDirectoryProcess(
    owner,
    parentPid,
    owner.pid,
    parentJob,
    owner.pid,
    undefined,
    true,
    "caller-fatal",
  );
  const parentState = directoryState(parent);

  // 1. Preset-outcome inherits pgid/sid and sets STARTED = 4n in outcome word.
  reserveDirectoryTerminalCredit(root.directory);
  const presetPid = ids.pid();
  const presetRow = reserveDirectoryForkRow(root.directory, presetPid);
  activateDirectoryTerminalCredit(root.directory);
  const preset = publishReservedDirectoryRow(
    parent,
    presetRow.slot,
    presetPid,
    { kind: "preset-outcome", outcome: { kind: "exited", code: 7 } },
    { armWitness: true },
  );
  releaseDirectoryStampUnit(preset.stamp);
  const presetRaw = processRow(root.directory, preset.slot);
  // STARTED flag bit 2 (4n) is set in word 5.
  expect((Atomics.load(presetRaw, 5) & 4n) !== 0n).toBe(true);
  expect(readOutcome(directoryState(preset).signals.outcome)).toMatchObject({
    kind: "exited",
    code: 7,
  });
  const parentPgid = controlLoad(parentState.membership, 0);
  const parentSid = controlLoad(parentState.membership, 1);
  expect(parentPgid).toBeGreaterThan(0);
  expect(parentSid).toBeGreaterThan(0);
  expect(controlLoad(directoryState(preset).membership, 0)).toBe(parentPgid);
  expect(controlLoad(directoryState(preset).membership, 1)).toBe(parentSid);

  // 2. FORK_EXEC joining parentJob when owner dies between check and publication -> post-publish SIGKILL!
  reserveDirectoryTerminalCredit(root.directory);
  const execPid = ids.pid();
  const execRow = reserveDirectoryForkRow(root.directory, execPid);
  activateDirectoryTerminalCredit(root.directory);
  const execPublished = publishReservedDirectoryRow(
    parent,
    execRow.slot,
    execPid,
    {
      kind: "exec",
      initializeSignals: (signalCells) => {
        initializeSpawnSignals(signalCells, 0n);
        return 0;
      },
    },
    {
      armWitness: true,
      beforePublish: () => {
        // Owner dies with SIGKILL and job transitions to closing (3) right before exec row publishes!
        claimOutcome(directoryState(owner).signals.outcome, { kind: "signaled", code: 9 });
        settleDirectoryJobLifetimes(root.directory);
      },
    },
  );
  releaseDirectoryStampUnit(execPublished.stamp);
  expect(readOutcome(directoryState(execPublished).signals.outcome)).toMatchObject({
    kind: "signaled",
    code: 9,
  });
  expect(controlLoad(directoryState(execPublished).membership, 0)).toBe(parentPgid);
  expect(controlLoad(directoryState(execPublished).membership, 1)).toBe(parentSid);

  // 3. FORK_EXIT on a closing parent job refuses with ESRCH cleanly.
  reserveDirectoryTerminalCredit(root.directory);
  const exitPid = ids.pid();
  const exitRow = reserveDirectoryForkRow(root.directory, exitPid);
  activateDirectoryTerminalCredit(root.directory);
  let errno = 0;
  try {
    publishReservedDirectoryRow(
      parent,
      exitRow.slot,
      exitPid,
      { kind: "preset-outcome", outcome: { kind: "exited", code: 0 } },
      { armWitness: true },
    );
  } catch (error) {
    errno = (error as ProcessError).errno;
  }
  expect(errno).toBe(ProcessErrno.SRCH);
  expect(workerProcessState(root).pid).toBe(root.pid);
});
