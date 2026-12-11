// Python's package metadata never prepares its payload or loads its interpreter. Runs where the
// interpreter is staged: the index imports the receipt staging writes beside it.
import { afterEach, test } from "bun:test";
import { createPythonPackage } from "../src/index.ts";
import { wasiCat } from "../../waffle/tests/fixtures/wasi-cat.ts";
import { metadataOnly } from "../../waffle/tests/helpers/program-metadata.ts";
import { useGlobalWorkerRestore } from "../../waffle/tests/helpers/test-worker.ts";

useGlobalWorkerRestore(afterEach);

test("optional Python metadata never prepares payloads or loads its interpreter", async () => {
  await metadataOnly((owner, counts) =>
    createPythonPackage(owner, {
      source: async () => {
        counts.source++;
        return wasiCat();
      },
      payload: () => {
        counts.prepare++;
        throw new Error("payload must stay lazy");
      },
    }),
  );
});
