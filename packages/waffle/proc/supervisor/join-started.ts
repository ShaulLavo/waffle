/** A part of a fence or cleanup: the work it began, or nothing when it began none. */
export type StartedPart = void | Promise<void>

/**
 * Join the work `start` begins. `start` pushes each part onto `pending` as it begins it. A
 * synchronous throw joins as one more rejection, so the joined promise fails as it would for an
 * asynchronous failure, and every part begun before the throw stays joined: its own rejection is
 * observed instead of surfacing as unhandled. `undefined` when nothing began and nothing threw.
 */
export function joinStarted(start: (pending: StartedPart[]) => void): Promise<void> | undefined {
  const pending: StartedPart[] = []
  try {
    start(pending)
  } catch (error) {
    pending.push(Promise.reject(error))
  }
  const started = pending.filter((part) => part !== undefined)
  return started.length > 0 ? Promise.all(started).then(() => {}) : undefined
}
