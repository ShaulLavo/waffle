/** A test Worker with Bun's trusted close witness, delivered independently of terminate. */
export class GuestClose {
  withholdClose = false
  private readonly listeners = new Set<(event: Event) => void>()

  addEventListener(type: string, listener: (event: Event) => void) {
    if (type === "close") this.listeners.add(listener)
  }
  removeEventListener(type: string, listener: (event: Event) => void) {
    if (type === "close") this.listeners.delete(listener)
  }
  deliverClose() {
    for (const listener of Array.from(this.listeners)) listener({ isTrusted: true } as Event)
  }
}
