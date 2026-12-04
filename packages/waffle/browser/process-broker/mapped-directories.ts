/**
 * The launched images that may still map each process directory. An image leaves once its
 * physical stop is proven. A stop that proves nothing, such as a memory group member's, leaves
 * the directory possibly mapped for good.
 */
export class MappedDirectories {
  private readonly images = new Map<string, Set<object>>();
  private readonly unproven = new Set<string>();
  private readonly waiters = new Map<string, (() => void)[]>();

  mapped(directory: string, image: object): void {
    const images = this.images.get(directory) ?? new Set<object>();
    this.images.set(directory, images);
    images.add(image);
  }

  stopped(directory: string, image: object, proven: boolean): void {
    const images = this.images.get(directory);
    if (!images?.delete(image)) return;
    if (!proven) this.unproven.add(directory);
    if (images.size) return;
    this.images.delete(directory);
    for (const wake of this.waiters.get(directory) ?? []) wake();
    this.waiters.delete(directory);
  }

  /** A retired root nobody asks about: drop what is left of its record. */
  forget(directory: string): void {
    this.unproven.delete(directory);
  }

  /**
   * Resolves `true` once no image of `directory` may still map it, or `false` when a stop proved
   * nothing. Never settles while a stop is outstanding, such as one that failed.
   */
  async unmapped(directory: string): Promise<boolean> {
    if (this.images.has(directory)) {
      const stopped = Promise.withResolvers<void>();
      const waiters = this.waiters.get(directory) ?? [];
      this.waiters.set(directory, waiters);
      waiters.push(stopped.resolve);
      await stopped.promise;
    }
    return !this.unproven.delete(directory);
  }
}
