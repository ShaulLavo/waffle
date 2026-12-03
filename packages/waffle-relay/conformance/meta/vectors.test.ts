// The checked-in vectors match what the TypeScript implementation produces, and the suite's own
// spec-level token minting agrees with the package helper on every valid vector.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { vectors } from "../vectors/generate.ts";
import { mint } from "../support/token.ts";

test("checked-in vectors are current (bun conformance/vectors/generate.ts rewrites them)", async () => {
  for (const [name, value] of Object.entries(await vectors()))
    expect(readFileSync(new URL(`../vectors/${name}`, import.meta.url), "utf8"), name).toBe(
      JSON.stringify(value, null, 2) + "\n",
    );
});

test("the suite's token minting matches the vectors byte for byte", () => {
  const tokens = JSON.parse(
    readFileSync(new URL("../vectors/tokens.json", import.meta.url), "utf8"),
  );
  for (const entry of tokens.valid) {
    // The package canonicalizes claims before signing; the signed claims are the token's payload.
    const signed = JSON.parse(Buffer.from(entry.token.split(".")[1], "base64url").toString("utf8"));
    expect(mint(tokens.secret, signed)).toBe(entry.token);
  }
});
