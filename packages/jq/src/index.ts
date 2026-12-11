import { defineProgramPackage, type ProgramCatalog } from "@waffle-os/runtime/programs";
import { prepared as jqPrepared } from "#prepared/jq";

export const jq: ProgramCatalog = defineProgramPackage({
  name: "jq",
  programs: [
    {
      path: "/usr/bin/jq",
      aliases: ["/bin/jq"],
      wasm: new URL("../dist/jq.wasm", import.meta.url),
      prepared: jqPrepared,
    },
  ],
});
