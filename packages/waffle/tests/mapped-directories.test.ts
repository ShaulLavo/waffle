import { expect, test } from "bun:test";
import { MappedDirectories } from "../browser/process-broker/mapped-directories.js";

test("a directory is unmapped once every image that mapped it stopped with proof", async () => {
  const directories = new MappedDirectories();
  const first = {};
  const second = {};
  directories.mapped("root", first);
  directories.mapped("root", second);
  let unmapped: boolean | undefined;
  void directories.unmapped("root").then((result) => {
    unmapped = result;
  });
  directories.stopped("root", first, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(unmapped).toBeUndefined();
  directories.stopped("root", second, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(unmapped).toBe(true);
  // A directory no image mapped has nothing to wait for.
  expect(await directories.unmapped("other")).toBe(true);
});

test("a stop that proves nothing leaves its directory possibly mapped", async () => {
  const directories = new MappedDirectories();
  const member = {};
  directories.mapped("root", member);
  directories.stopped("root", member, false);
  expect(await directories.unmapped("root")).toBe(false);
});
