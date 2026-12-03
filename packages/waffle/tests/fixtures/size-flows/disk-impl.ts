// Shared by two dynamic entries, so the bundler moves it into a shared chunk.
export function impl(tag: string): string {
  return `${tag}:${globalThis.navigator?.userAgent ?? "none"}`;
}
