import { defineProgramPackage } from "@waffle-os/runtime/programs";
import { prepared as gitPrepared } from "#prepared/git";

/** Unmodified upstream Git 2.56.0 (NO_PTHREADS) built against Waffle's C fork-to-exec profile. */
export const gitWasi = defineProgramPackage({
  name: "git-wasi",
  programs: [
    {
      path: "/usr/bin/git",
      aliases: ["/bin/git"],
      wasm: new URL("../dist/git.wasm", import.meta.url),
      prepared: gitPrepared,
    },
  ],
});
