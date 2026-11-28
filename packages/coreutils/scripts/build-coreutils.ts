import { buildChecksums } from "./build-checksums.ts";
import { buildUtilities } from "./build-utilities.ts";
import { buildEcho } from "./build-echo.ts";
import { buildDate } from "./build-date.ts";

if (!process.env.COREUTILS_ARTIFACTS) {
  buildEcho();
  buildDate();
  buildUtilities();
  buildChecksums();
}
await import("./build.ts");
