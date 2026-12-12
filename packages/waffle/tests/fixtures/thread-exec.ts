import { call, guestModule, i32, notify, store, wait32, wait64 } from "../threads-guest-module.js"

const SPAWN = 0
const EXIT = 1
const EXEC = 2
const DROP = 0x1a
const REQUEST = 512
const READY = 32
const PARKED = 64
const imports = [
  { module: "wasi", name: "thread-spawn", params: [0x7f] },
  { name: "proc_exit", params: [0x7f], result: false },
  { module: "runtime_proc", name: "exec", params: [0x7f, 0x7f] },
]
export const successorCode = 47
export const successorPath = "/bin/after"

export const execGate = 112
export const successorEntered = 116

export function execSuccessor() {
  const entered = store(successorEntered, i32(1)).concat(notify(successorEntered))
  return guestModule({ imports, initial: entered.concat(i32(successorCode), call(EXIT)) })
}

/** A returned exec always exits with its errno. Only the new image can report success. */
function replacement() {
  const request = new TextEncoder().encode(
    JSON.stringify({
      executable: successorPath,
      argv: [successorPath],
      env: {},
      cwd: "/",
      exactDescriptors: true,
    }),
  )
  const bytes = new Uint8Array(request.length + 3)
  bytes.set(request)
  const view = new DataView(bytes.buffer)
  const write: number[] = []
  for (let offset = 0; offset < request.length; offset += 4)
    write.push(...store(REQUEST + offset, i32(view.getInt32(offset, true))))
  return { write, invoke: i32(REQUEST).concat(i32(request.length), call(EXEC), call(EXIT)) }
}

export function threadExec(secondary: boolean) {
  const { write, invoke } = replacement()
  const replace = write.concat(invoke)
  const spawn = i32(0).concat(call(SPAWN), [DROP])
  const ready = store(READY, i32(1)).concat(notify(READY))
  return guestModule({
    imports,
    initial: spawn.concat(secondary ? ready.concat(wait64(PARKED)) : wait32(READY).concat(replace)),
    secondary: secondary ? wait32(READY).concat(replace) : ready.concat(wait32(PARKED)),
  })
}

/** The same module for every sibling count. The page supplies the count before entry. */
export const siblingCount = 108
export function parkedExecSource() {
  const { write, invoke } = replacement()
  const loadCount = i32(siblingCount).concat([0x28, 2, 0])
  const spawn = (index: number) =>
    loadCount.concat(i32(index), [0x4b, 0x04, 0x40], i32(index), call(SPAWN), [DROP, 0x0b])
  return guestModule({
    imports,
    initial: spawn(0).concat(spawn(1), spawn(2), write, wait32(execGate), invoke),
    secondary: wait64(PARKED),
  })
}
