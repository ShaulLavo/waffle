import { impl } from "./disk-impl.ts";

export const open = (): string => impl("bootstrap");
