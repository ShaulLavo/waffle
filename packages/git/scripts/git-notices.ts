import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Buffer } from "buffer/index.js";
import { installedPackage, patchedCopies } from "./patch-git-source.ts";
const inputs: unknown = JSON.parse(await readFile(".build/git-inputs.json", "utf8"));
assert.ok(Array.isArray(inputs), "Build Git before generating its notices");
const packages = new Set<string>();
for (const input of inputs) {
  assert.equal(typeof input, "string");
  // The patched copy carries the installed package's notices.
  if (input.startsWith(`${patchedCopies}/`)) {
    packages.add(installedPackage("."));
    continue;
  }
  const marker = input.lastIndexOf("node_modules/");
  if (marker < 0) continue;
  const segments = input.slice(marker + 13).split("/");
  const packagePath = segments.slice(0, segments[0].startsWith("@") ? 2 : 1).join("/");
  packages.add(resolve(input.slice(0, marker + 13), packagePath));
}
let notices = `${await readFile("NOTICE", "utf8")}\n# Local Git dependency notices\n\nGenerated from the browser bundle by npm run notices:git.\n`;
// Ordered by package name and version, byte by byte, so the notices do not depend on where the
// packages are installed.
const identified = await Promise.all(Array.from(packages, identify));
identified.sort((a, b) => Buffer.compare(Buffer.from(a.identity), Buffer.from(b.identity)));
for (const { directory, manifest } of identified) {
  const files = (await readdir(directory))
    .filter((name) => /^(license|licence|copying|notice)([.-]|$)/i.test(name))
    .sort();
  if (files.length === 0) {
    notices += await embeddedNotices(directory, manifest.name);
    continue;
  }
  for (const file of files)
    notices += `\n## ${manifest.name} ${manifest.version} / ${file}\n\n${await readFile(resolve(directory, file), "utf8")}\n`;
}
await mkdir("dist", { recursive: true });
await writeFile("dist/git.NOTICES.txt", notices);
console.log(
  `Git browser dependency notices: ${packages.size} packages, ${Buffer.byteLength(notices)} bytes`,
);

async function identify(directory: string) {
  const manifest: unknown = JSON.parse(await readFile(resolve(directory, "package.json"), "utf8"));
  assert.ok(
    manifest && typeof manifest === "object" && "name" in manifest && "version" in manifest,
  );
  assert.ok(typeof manifest.name === "string" && typeof manifest.version === "string");
  const { name, version } = manifest;
  return { directory, manifest: { name, version }, identity: `${name}@${version}` };
}

async function embeddedNotices(directory: string, packageName: string) {
  assert.equal(packageName, "diff3", `No license found: ${packageName}`);
  let output = "";
  for (const file of ["diff3.js", "onp.js"]) {
    const source = await readFile(resolve(directory, file), "utf8");
    const prefix = source.match(/^(?:\/\/[^\n]*\n)+|^\/\*[\s\S]*?\*\//)?.[0];
    assert.ok(prefix?.includes("Permission is hereby granted"), `No embedded license in ${file}`);
    output += `\n## diff3 0.0.3 / ${file} source license\n\n${prefix}\n`;
  }
  return output;
}
