import { defineProgramPackage } from "@waffle-os/runtime/programs";
import { prepared as findPrepared } from "#prepared/find";
import { prepared as xargsPrepared } from "#prepared/xargs";

export const findutils = defineProgramPackage({
  name: "findutils",
  programs: [
    {
      path: "/usr/bin/find",
      aliases: ["/bin/find"],
      wasm: new URL("../dist/find.wasm", import.meta.url),
      prepared: findPrepared,
    },
    {
      path: "/usr/bin/xargs",
      aliases: ["/bin/xargs"],
      wasm: new URL("../dist/xargs.wasm", import.meta.url),
      prepared: xargsPrepared,
    },
  ],
});
