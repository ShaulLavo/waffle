import { WaitIdOptions, WaitIdType } from "../../proc/types.js"
import { answer, bytes, keep, loaded } from "./sibling-guests.js"

const REQUEST = 3072
const WAIT = 512
export const CHILD_STATUS = WAIT + 8

/** Spawn from a sibling and record the returned pid and waitid result in adjacent answers. */
export function spawnAndWait(child: string, slot: number, exact = false): string {
  const request = JSON.stringify({
    executable: child,
    argv: [child],
    env: {},
    cwd: "/",
    job: -1,
    ...(exact ? { exactDescriptors: true, observeStart: true } : { fds: [] }),
  })
  const pid = loaded(answer(slot))
  return [
    bytes(REQUEST, request),
    keep(slot, `(call $spawn (i32.const ${REQUEST}) (i32.const ${request.length}))`),
    `(if (i32.gt_s ${pid} (i32.const 0)) (then
      ${keep(slot + 1, `(call $waitid (i32.const ${WaitIdType.P_PID}) ${pid} (i32.const ${WaitIdOptions.WEXITED}) (i32.const ${WAIT}))`)}))`,
  ].join("\n")
}
