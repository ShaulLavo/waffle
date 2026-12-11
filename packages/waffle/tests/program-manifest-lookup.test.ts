// Script packages. The built program families run the same checks where they are staged:
// tools/family-metadata.test.ts for the base families and packages/python/test/metadata.test.ts.
import { afterEach, test } from "bun:test";
import { createGitPackage } from "../../git/src/program.js";
import { wasiCat } from "./fixtures/wasi-cat.js";
import { metadataOnly } from "./helpers/program-metadata.js";
import { useGlobalWorkerRestore } from "./helpers/test-worker.js";

useGlobalWorkerRestore(afterEach);

test("optional Git metadata requires an explicitly registered interpreter and never fetches either payload", async () => {
  await metadataOnly(async (owner, counts) => {
    owner.registerAdapter("explicit:bun", () => {
      counts.launch++;
      throw new Error("must not launch");
    });
    await owner.filesystem.writeFile("/bin/bun", "explicit interpreter\n", { mode: 0o755 });
    owner.registerProgram("/bin/bun", {
      adapter: "explicit:bun",
      source: async () => {
        counts.source++;
        return wasiCat();
      },
    });
    return createGitPackage({
      interpreter: "/bin/bun",
      source: async () => {
        counts.prepare++;
        return "process.exit(0)";
      },
    });
  });
});

test("Git without its declared interpreter stays unavailable without creating or fetching one", async () => {
  await metadataOnly(() => createGitPackage({ interpreter: "/bin/not-installed" }), -44);
});
