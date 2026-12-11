import { defineProgramPackage } from "@waffle-os/runtime/programs";
import { prepared as tarPrepared } from "#prepared/tar";

/** Optional upstream libarchive bsdtar with built-in gzip and capability-scoped mode handling. */
export const tar = defineProgramPackage({
  name: "tar",
  programs: [
    {
      path: "/usr/bin/tar",
      aliases: ["/bin/tar"],
      wasm: new URL("../dist/tar.wasm", import.meta.url),
      prepared: tarPrepared,
    },
  ],
});
