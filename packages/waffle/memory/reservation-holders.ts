import type { Holder } from "./charges.js"

type Publisher = (reservedBytes: number) => void

/** The ledger's live holders and their exact charge, including debt and pending collection. */
export class ReservationHolders {
  private readonly active = new Map<number, Holder>()
  private balance: number | bigint = 0
  private readonly publishers = new Map<Publisher, symbol>()
  private transferring = false

  get reservedBytes(): number {
    return Number(this.balance)
  }

  values() {
    return this.active.values()
  }

  get(id: number): Holder | undefined {
    return this.active.get(id)
  }

  has(id: number): boolean {
    return this.active.has(id)
  }

  add(holder: Holder): void {
    this.active.set(holder.id, holder)
    this.change(holder.chargedBytes)
  }

  delete(holder: Holder): void {
    if (this.active.delete(holder.id)) this.change(-holder.chargedBytes)
  }

  /** Hold publication across a synchronous change of ownership, including a refused conversion. */
  transfer<T>(move: () => T): T {
    if (!this.publishers.size || this.transferring) return move()
    const before = this.balance
    this.transferring = true
    try {
      return move()
    } finally {
      this.transferring = false
      if (this.balance !== before) this.publish()
    }
  }

  subscribe(runtime: symbol, publish: Publisher): () => void {
    publish(this.reportedBytes())
    this.publishers.set(publish, runtime)
    return () => this.publishers.delete(publish)
  }

  detach(runtime: symbol): void {
    for (const [publish, owner] of this.publishers) {
      if (owner === runtime) this.publishers.delete(publish)
    }
  }

  private change(delta: number): void {
    if (!delta) return
    const balance = this.balance
    if (typeof balance === "number" && Number.isSafeInteger(balance + delta)) {
      this.balance = balance + delta
    } else {
      // Several unbounded capacity promises can exceed safe precision. Preserve every refund.
      const exact = BigInt(balance) + BigInt(delta)
      this.balance = exact > Number.MAX_SAFE_INTEGER ? exact : Number(exact)
    }
    if (this.publishers.size && !this.transferring) this.publish()
  }

  private reportedBytes(): number {
    // An overflow exhausts every valid budget. Never wrap the kernel's unsigned word.
    return typeof this.balance === "number" ? this.balance : Number.MAX_SAFE_INTEGER
  }

  private publish(): void {
    const reserved = this.reportedBytes()
    for (const publish of this.publishers.keys()) publish(reserved)
  }
}
