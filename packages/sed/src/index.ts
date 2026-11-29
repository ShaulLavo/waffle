import { defineProgramPackage } from "@waffle-os/runtime/programs";

export const sed = defineProgramPackage({
  name: "sed",
  programs: [
    {
      path: "/usr/bin/sed",
      aliases: ["/bin/sed"],
      wasm: new URL("../dist/sed.wasm", import.meta.url),
    },
  ],
});
