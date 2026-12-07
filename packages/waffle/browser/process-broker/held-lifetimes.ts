import { bytes, type BufferCharge, type RuntimeReservations } from "../../memory/reservations.js";
import { initializeDirectoryLifetime } from "../../proc/directory.js";

const LIFETIME_BYTES = 16;

interface HeldLifetime {
  readonly buffer: SharedArrayBuffer;
  readonly pid: number;
  readonly charge: BufferCharge;
  exposed: boolean;
  activeWorkers: number;
  unproven: boolean;
  transportLive: boolean;
}

/**
 * Tracks page-ticketed 16-byte process `lifetime` SAB charges against `RuntimeReservations`.
 * Keeps each charge held across Worker execution (`defer`), external exposure (`expose`), and
 * unproven exits (`unproven`), releasing only once every Worker unmapped, the transport dropped,
 * and no external alias can still reach it.
 */
export class HeldLifetimes {
  private readonly entries = new Map<SharedArrayBuffer, HeldLifetime>();
  private readonly byPid = new Map<number, SharedArrayBuffer>();

  constructor(
    private readonly reservations: RuntimeReservations,
    private readonly processesPrivate: () => boolean,
  ) {}

  allocate(directory: SharedArrayBuffer, pid: number): SharedArrayBuffer {
    const buffer = this.reservations.buffer("control", {
      kind: "fixed-buffer",
      length: bytes(LIFETIME_BYTES),
    });
    try {
      initializeDirectoryLifetime(directory, pid, buffer);
    } catch (error) {
      this.reservations.release("control", buffer);
      throw error;
    }
    const charge = this.reservations.charge("control", buffer);
    if (!charge) return buffer;
    const exposed = !this.processesPrivate();
    if (exposed) charge.expose();
    this.entries.set(buffer, {
      buffer,
      pid,
      charge,
      exposed,
      activeWorkers: 0,
      unproven: false,
      transportLive: true,
    });
    this.byPid.set(pid, buffer);
    return buffer;
  }

  expose(buffer: SharedArrayBuffer): void {
    const entry = this.entries.get(buffer);
    if (!entry) return;
    entry.exposed = true;
    entry.charge.expose();
  }

  exposeAll(): void {
    for (const entry of this.entries.values()) {
      entry.exposed = true;
      entry.charge.expose();
    }
  }

  workerMapped(buffer: SharedArrayBuffer): void {
    const entry = this.entries.get(buffer);
    if (!entry || entry.unproven) return;
    entry.activeWorkers++;
    entry.charge.defer();
  }

  workerStopped(buffer: SharedArrayBuffer, unmapped: boolean): void {
    const entry = this.entries.get(buffer);
    if (!entry) return;
    if (entry.activeWorkers > 0) entry.activeWorkers--;
    if (!unmapped) {
      entry.unproven = true;
      entry.charge.unproven();
      this.forget(entry);
      return;
    }
    if (entry.activeWorkers === 0) {
      entry.charge.undefer();
      this.maybeRelease(entry);
    }
  }

  transportChanged(pid: number, currentLifetime: SharedArrayBuffer | undefined): void {
    const buffer = this.byPid.get(pid);
    if (!buffer || buffer === currentLifetime) return;
    this.byPid.delete(pid);
    const entry = this.entries.get(buffer);
    if (!entry) return;
    entry.transportLive = false;
    this.maybeRelease(entry);
  }

  releaseUnused(buffer: SharedArrayBuffer): void {
    const entry = this.entries.get(buffer);
    if (!entry) return;
    entry.transportLive = false;
    this.maybeRelease(entry);
  }

  private maybeRelease(entry: HeldLifetime): void {
    if (entry.activeWorkers > 0 || entry.transportLive || entry.unproven) return;
    this.forget(entry);
    if (!entry.exposed && this.processesPrivate()) entry.charge.release();
    else entry.charge.undefer();
  }

  private forget(entry: HeldLifetime): void {
    this.entries.delete(entry.buffer);
    if (this.byPid.get(entry.pid) === entry.buffer) this.byPid.delete(entry.pid);
  }
}
