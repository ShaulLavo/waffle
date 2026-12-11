import { defineProgramPackage } from "@waffle-os/runtime/programs";
import { prepared as sedPrepared } from "#prepared/sed";

export const sed = defineProgramPackage({
  name: "sed",
  programs: [
    {
      path: "/usr/bin/sed",
      aliases: ["/bin/sed"],
      wasm: new URL("../dist/sed.wasm", import.meta.url),
      prepared: sedPrepared,
    },
  ],
});
