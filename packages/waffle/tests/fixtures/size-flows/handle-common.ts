export const handle = (kind: string): string => `${kind}:${globalThis.origin ?? "none"}`;
