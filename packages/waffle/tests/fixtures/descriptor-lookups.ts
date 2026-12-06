/* Counts the descriptor table's numeric Map lookups for one allocation workload. The table
 * captures Map.prototype.has at import, so the counter is installed before the dynamic import.
 * Prints the lookups per allocation; exits nonzero when an allocation returns the wrong descriptor. */
import assert from "node:assert/strict";

const has = Map.prototype.has;
let lookups = 0;
let allocations = 0;
Map.prototype.has = function (this: Map<unknown, unknown>, key: unknown): boolean {
  if (typeof key === "number") lookups++;
  return Reflect.apply(has, this, [key]);
};
const { DescriptorTable, OpenDescription } = await import("../../core/descriptors.ts");

const [workload, sizeText] = process.argv.slice(2);
const size = Number(sizeText);
const rights = { rightsBase: 7n, rightsInheriting: 3n };
const table = new DescriptorTable();
const description = () =>
  new OpenDescription({
    kind: "pipe",
    read: () => 0,
    write: () => 0,
    readiness: () => ({ readable: false, writable: false, hangup: true }),
  });

if (workload === "sequential") {
  // `size` dups after an exact bind of fd 1 and a lowest-free add of fd 0.
  table.addAt(1, description(), rights);
  const source = table.add(description(), rights);
  assert.equal(source, 0);
  lookups = 0;
  allocations = size;
  for (let expected = 2; expected < size + 2; expected++) assert.equal(table.dup(source), expected);
} else if (workload === "reuse") {
  // 1,000 close and dup cycles on fd 1 with fds 0 through `size` open.
  const source = table.add(description(), rights);
  for (let fd = 1; fd <= size; fd++) table.dup(source);
  lookups = 0;
  allocations = 1000;
  for (let cycle = 0; cycle < 1000; cycle++) {
    table.close(1);
    assert.equal(table.dup(source), 1);
  }
} else {
  throw new Error(`unknown workload ${workload}`);
}
process.stdout.write(`${lookups / allocations}`);
