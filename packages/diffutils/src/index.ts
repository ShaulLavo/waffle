import { defineProgramPackage, type ProgramCatalog } from "@waffle-os/runtime/programs";
import { prepared as diffPrepared } from "#prepared/diff";
import { prepared as cmpPrepared } from "#prepared/cmp";

export const diffutils: ProgramCatalog = defineProgramPackage({
  name: "diffutils",
  programs: [
    {
      path: "/usr/bin/diff",
      aliases: ["/bin/diff"],
      wasm: new URL("../dist/diff.wasm", import.meta.url),
      prepared: diffPrepared,
    },
    {
      path: "/usr/bin/cmp",
      aliases: ["/bin/cmp"],
      wasm: new URL("../dist/cmp.wasm", import.meta.url),
      prepared: cmpPrepared,
    },
  ],
});
