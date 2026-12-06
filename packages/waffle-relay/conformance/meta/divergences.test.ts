import { expect, test } from "bun:test";
import ledger from "../divergences.json" with { type: "json" };

test("conformance has no server divergences", () => {
  expect(ledger.divergences).toEqual([]);
});
