// Lab subnet arithmetic: ranges, not text, decide overlap; every route entry counts.
import { expect, test } from "bun:test";
import { overlap, routedSubnets } from "../lab/subnets.ts";

test("a supernet overlaps, a disjoint /24 in the same /16 does not, and IPv6 never does", () => {
  expect(overlap("11.250.1.0/24", "11.0.0.0/8")).toBe(true);
  expect(overlap("11.250.1.0/24", "11.250.1.7")).toBe(true);
  expect(overlap("11.250.1.0/24", "11.250.0.0/23")).toBe(true);
  expect(overlap("11.250.1.0/24", "11.250.2.0/24")).toBe(false);
  expect(overlap("11.250.1.0/24", "11.25.1.0/24")).toBe(false);
  expect(overlap("11.250.1.0/24", "fd00::/8")).toBe(false);
});

test("route destinations of every type are read; default is skipped; a bad entry throws", () => {
  const json = JSON.stringify([
    { dst: "default", gateway: "192.0.2.1" },
    { type: "local", dst: "11.250.1.1", table: "local" },
    { type: "blackhole", dst: "11.0.0.0/8", table: "200" },
  ]);
  expect(routedSubnets(json)).toEqual(["11.250.1.1", "11.0.0.0/8"]);
  expect(() => routedSubnets(JSON.stringify([{ dev: "eth0" }]))).toThrow("no usable dst");
  expect(() => routedSubnets("not json")).toThrow("not JSON");
});
