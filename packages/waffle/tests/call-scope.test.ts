import { expect, test } from "bun:test"
import { SLOT_CLOSED } from "../core/slot-closed.js"
import { Errno } from "../vfs/errno.js"
import { CallScope, REPLACED_CALL_ATTEMPTS } from "../vfs/transport/call-scope.js"
import { ERRNO_NONE, VfsOpcode } from "../vfs/transport/lane-layout.js"
import { RIGHT_FD_SEEK, RIGHT_FD_WRITE } from "../core/rights.js"

const FD = 5
const INCARNATION = 7
const REFUSED = -1
const DONE = 0

/** A scope whose slot `FD` is gone: every refusal of a request naming it is a replacement. */
function replacedScope(): CallScope {
  return new CallScope((fd) => (fd === FD ? SLOT_CLOSED : undefined))
}

const requirement = (right: bigint) => [{ fd: FD, incarnation: INCARNATION, right, anyOf: false }]

test("a call refused for a replaced slot before it changed anything runs again", () => {
  const scope = replacedScope()
  let runs = 0
  const answer = scope.run(() => {
    runs++
    return scope.withGrantRights(requirement(RIGHT_FD_SEEK), () => {
      if (runs === 1) {
        scope.note(VfsOpcode.SEEK, 0, Errno.EBADF)
        return REFUSED
      }
      scope.note(VfsOpcode.SEEK, 0, ERRNO_NONE)
      return DONE
    })
  }, [])
  expect({ runs, answer }).toEqual({ runs: 2, answer: DONE })
})

test("a replacement that keeps winning ends after the last attempt with its answer", () => {
  const scope = replacedScope()
  let runs = 0
  const answer = scope.run(() => {
    runs++
    scope.withGrantRights(requirement(RIGHT_FD_SEEK), () =>
      scope.note(VfsOpcode.SEEK, 0, Errno.EBADF),
    )
    return REFUSED
  }, [])
  expect({ runs, answer }).toEqual({ runs: REPLACED_CALL_ATTEMPTS, answer: REFUSED })
})

test("a call that changed state is never run again, even when a later request is refused", () => {
  const scope = replacedScope()
  let runs = 0
  scope.run(() => {
    runs++
    scope.withGrantRights(requirement(RIGHT_FD_WRITE), () => {
      scope.note(VfsOpcode.WRITE, 0, ERRNO_NONE)
      scope.note(VfsOpcode.FSTAT, 0, Errno.EBADF)
    })
    return REFUSED
  }, [])
  expect(runs).toBe(1)
})

test("a failed request changed nothing, so the refusal after it still runs the call again", () => {
  const scope = replacedScope()
  let runs = 0
  scope.run(() => {
    runs++
    scope.withGrantRights(requirement(RIGHT_FD_WRITE), () => {
      if (runs > 1) return
      scope.note(VfsOpcode.MKDIR_AT, 0, Errno.EEXIST)
      scope.note(VfsOpcode.STAT_AT, 0, Errno.EBADF)
    })
    return DONE
  }, [])
  expect(runs).toBe(2)
})

test("an EBADF for a slot that still holds its incarnation, or outside a grant, is the answer", () => {
  const scope = new CallScope(() => undefined)
  let runs = 0
  scope.run(() => {
    runs++
    scope.withGrantRights(requirement(RIGHT_FD_SEEK), () =>
      scope.note(VfsOpcode.SEEK, 0, Errno.EBADF),
    )
    scope.note(VfsOpcode.SEEK, 0, Errno.EBADF)
    return REFUSED
  }, [])
  expect(runs).toBe(1)
})

test("a call made inside an open one is its own call, and its refusal never reruns the outer", () => {
  const scope = replacedScope()
  let inner = 0
  let outer = 0
  // The outer call's effect was off the lane (a terminal write); a signal handler it ran then
  // has its first request refused. Only the handler runs again.
  const handler = () => {
    inner++
    scope.withGrantRights(requirement(RIGHT_FD_SEEK), () =>
      scope.note(VfsOpcode.SEEK, 0, inner === 1 ? Errno.EBADF : ERRNO_NONE),
    )
  }
  scope.run(() => {
    outer++
    scope.run(handler, [])
    return DONE
  }, [])
  expect({ outer, inner, open: scope.open }).toEqual({ outer: 1, inner: 2, open: false })
})

test("after a call made inside it, the outer call answers its own later refusal", () => {
  const scope = replacedScope()
  let outer = 0
  scope.run(() => {
    outer++
    scope.run(() => scope.note(VfsOpcode.FSTAT, 0, ERRNO_NONE), [])
    expect(scope.open).toBe(true)
    scope.withGrantRights(requirement(RIGHT_FD_SEEK), () =>
      scope.note(VfsOpcode.SEEK, 0, Errno.EBADF),
    )
    return REFUSED
  }, [])
  expect(outer).toBe(1)
})

test("a call made inside a grant scope runs under no requirements, and the outer's return", () => {
  const scope = replacedScope()
  const outerRights = requirement(RIGHT_FD_WRITE)
  let inner = 0
  const seen: (readonly unknown[])[] = []
  // A SIGPIPE handler run from a write: its umask names no descriptor, so the write's grant on
  // the replaced slot neither travels with its request nor turns its EBADF into a replacement.
  const handler = () => {
    inner++
    seen.push(scope.requirementsFor(VfsOpcode.SEEK))
    scope.note(VfsOpcode.SEEK, 0, Errno.EBADF)
  }
  scope.run(
    () =>
      scope.withGrantRights(outerRights, () => {
        scope.run(handler, [])
        seen.push(scope.requirementsFor(VfsOpcode.SEEK))
        return DONE
      }),
    [],
  )
  expect({ inner, seen }).toEqual({ inner: 1, seen: [[], outerRights] })
})
