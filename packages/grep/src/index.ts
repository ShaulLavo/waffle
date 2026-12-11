import { defineProgramPackage } from "@waffle-os/runtime/programs";
import { prepared as grepPrepared } from "#prepared/grep";

export const grep = defineProgramPackage({
  name: "grep",
  programs: [
    {
      path: "/usr/bin/grep",
      aliases: ["/bin/grep"],
      wasm: new URL("../dist/grep.wasm", import.meta.url),
      prepared: grepPrepared,
    },
  ],
});
