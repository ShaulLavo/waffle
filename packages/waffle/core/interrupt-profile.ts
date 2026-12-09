/** Rewrite profiles: ordinary guests, or supervised threads whose native waits become host waits. */
export const InterruptProfile = Object.freeze({
  Ordinary: "ordinary",
  Supervised: "supervised-thread",
} as const);
export type InterruptRewriteProfile = (typeof InterruptProfile)[keyof typeof InterruptProfile];
