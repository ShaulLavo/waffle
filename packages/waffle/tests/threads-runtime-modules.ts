import { guestModule, wait64, notify, i32, call, store, wait32 } from "./threads-guest-module.js"
import type { BrowserRuntimeThreadCase, StockThreadCase } from "./threads-runtime-cases.js"
import {
  admissionThreadModule,
  descriptorReadModule,
  descriptorWriteModule,
  fatalThreadModule,
  killModule,
  overlappingWaitModule,
  receivingGrowthModule,
  spawnImport,
  threadIdModule,
} from "./threads-runtime-regression-modules.js"

const JOIN_WORD = 0
const JOIN_ARG = 0x12345678
const DROP = [0x1a]
const writeImport = { name: "fd_write", params: [0x7f, 0x7f, 0x7f, 0x7f] }
const exitImport = { name: "proc_exit", params: [0x7f], result: false }

/** A thread writes "c" and wakes main, which waits for it. */
function joinModule() {
  return guestModule({
    imports: [spawnImport, writeImport],
    initial: i32(JOIN_ARG).concat(call(0), DROP, wait32(JOIN_WORD)),
    secondary: store(256, i32(99)).concat(
      store(128, i32(256)),
      store(132, i32(1)),
      i32(1),
      i32(128),
      i32(1),
      i32(160),
      call(1),
      DROP,
      store(JOIN_WORD, i32(1)),
      notify(JOIN_WORD),
    ),
  })
}

/** A thread calls `proc_exit(0)` while main waits for good. */
function childExitModule() {
  return guestModule({
    imports: [spawnImport, exitImport],
    initial: i32(0).concat(call(0), DROP, wait64(JOIN_WORD)),
    secondary: i32(0).concat(call(1)),
  })
}

const generated: Record<
  Exclude<BrowserRuntimeThreadCase, StockThreadCase>,
  () => Uint8Array<ArrayBuffer>
> = {
  join: joinModule,
  "child-exit": childExitModule,
  "kill-start": () => killModule("start"),
  cpu: () => killModule("cpu"),
  wait32: () => killModule("wait32"),
  wait64: () => killModule("wait64"),
  "fd-read": descriptorReadModule,
  "fd-write": descriptorWriteModule,
  "fatal-exit": fatalThreadModule,
  admission: admissionThreadModule,
  "tid-boundaries": threadIdModule,
  growth: receivingGrowthModule,
  "overlapping-waits": overlappingWaitModule,
}

export function generatedRuntimeThreadModule(
  selected: keyof typeof generated,
): Uint8Array<ArrayBuffer> {
  return generated[selected]()
}
