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

export function execSuccessor() {
  return guestModule({ imports, initial: i32(successorCode).concat(call(EXIT)) })
}

/** A returned exec always exits with its errno. Only the new image can report success. */
export function threadExec(secondary: boolean) {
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
  const replace = write.concat(i32(REQUEST), i32(request.length), call(EXEC), call(EXIT))
  const spawn = i32(0).concat(call(SPAWN), [DROP])
  const ready = store(READY, i32(1)).concat(notify(READY))
  return guestModule({
    imports,
    initial: spawn.concat(secondary ? ready.concat(wait64(PARKED)) : wait32(READY).concat(replace)),
    secondary: secondary ? wait32(READY).concat(replace) : ready.concat(wait32(PARKED)),
  })
}
