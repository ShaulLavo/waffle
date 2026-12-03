// Worker-shaped entry for the size-flow fixture: one eager dependency and four lazy requests.
import { eager } from "./eager.ts";

export { eager };
export const openDisk = async () => (await import("./disk-bootstrap.ts")).open();
export const openOther = async () => (await import("./other.ts")).other();
export const openRoot = async () => (await import("./root.ts")).root();
export const openView = async () => (await import("./view.ts")).view();
