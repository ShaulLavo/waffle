import { handle } from "./handle-common.ts";

export const view = (): string => `${handle("view")}:${String(globalThis.isSecureContext)}`;
