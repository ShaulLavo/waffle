// The base families' metadata queries do no program work. Runs after the families are staged:
// their indexes import the receipts staging writes.
import { afterEach, test } from "bun:test";
import { base, basePackages } from "@waffle-os/base";
import { metadataOnly } from "../packages/waffle/tests/helpers/program-metadata.ts";
import { useGlobalWorkerRestore } from "../packages/waffle/tests/helpers/test-worker.ts";

useGlobalWorkerRestore(afterEach);

for (const family of basePackages.concat([base])) {
  test(`${family.name} positive, alias and missing metadata queries do no program work`, async () => {
    await metadataOnly(() => family);
  });
}
