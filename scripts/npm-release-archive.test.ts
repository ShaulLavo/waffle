import { expect, test } from "bun:test";
import { npmArchiveUrl, npmReadback, npmRegistry, sha256 } from "./npm-release-archive.ts";

const name = "@waffle-os/runtime";
const version = "0.0.162";
const gitHead = "0".repeat(40);
const payload = "verified bytes";
const url = npmArchiveUrl(name, version);
const receipt = { name, version, url, bytes: payload.length, sha256: sha256(payload) };
const metadataUrl = `${npmRegistry}/${encodeURIComponent(name)}/${version}`;

function metadata() {
  return Response.json({ name, version, gitHead, dist: { tarball: url } });
}

function missing() {
  return new Response("not found", { status: 404 });
}

function registry(...responses: Response[]) {
  const requests: string[] = [];
  const delays: number[] = [];
  return {
    requests,
    delays,
    fetcher: async (url: string) => {
      requests.push(url);
      const response = responses.shift();
      if (!response) throw new Error(`Unexpected request for ${url}`);
      return response;
    },
    wait: async (milliseconds: number) => {
      delays.push(milliseconds);
    },
  };
}

test("post-publish readback waits for npm metadata and the tarball", async () => {
  const npm = registry(missing(), metadata(), missing(), new Response(payload));
  const { fetcher, wait } = npm;
  expect(await npmReadback(receipt, gitHead, { fetcher, wait, afterPublish: true })).toBe(true);
  expect(npm.requests).toEqual([metadataUrl, metadataUrl, url, url]);
  expect(npm.delays).toEqual([1_000, 1_000]);
});

test("post-publish readback stops after the bounded backoff", async () => {
  const npm = registry(...Array.from({ length: 28 }, missing));
  const { fetcher, wait } = npm;
  expect(await npmReadback(receipt, gitHead, { fetcher, wait, afterPublish: true })).toBe(false);
  expect(npm.requests).toEqual(Array(28).fill(metadataUrl));
  expect(npm.delays.slice(0, 5)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
  expect(npm.delays.slice(5)).toEqual(Array(22).fill(30_000));
});

test("preflight checks once for an unpublished version", async () => {
  const unpublished = registry(missing());
  expect(await npmReadback(receipt, gitHead, unpublished)).toBe(false);
  expect(unpublished.requests).toEqual([metadataUrl]);
  expect(unpublished.delays).toEqual([]);
});

test("preflight waits for the tarball when the version already exists", async () => {
  const npm = registry(metadata(), missing(), new Response(payload));
  expect(await npmReadback(receipt, gitHead, npm)).toBe(true);
  expect(npm.requests).toEqual([metadataUrl, url, url]);
  expect(npm.delays).toEqual([1_000]);
});

test("preflight refuses to republish a version whose tarball never appears", async () => {
  const npm = registry(metadata(), ...Array.from({ length: 28 }, missing));
  await expect(npmReadback(receipt, gitHead, npm)).rejects.toThrow(/npm tarball is missing/);
  expect(npm.requests).toEqual([metadataUrl].concat(Array(28).fill(url)));
});

test("post-publish readback fails immediately on other HTTP errors", async () => {
  const npm = registry(new Response(null, { status: 503 }));
  const { fetcher, wait } = npm;
  await expect(
    npmReadback(receipt, gitHead, { fetcher, wait, afterPublish: true }),
  ).rejects.toThrow(/Cannot read/);
  expect(npm.delays).toEqual([]);
});

test("post-publish readback still rejects a tarball with the wrong hash", async () => {
  const npm = registry(missing(), metadata(), new Response("x".repeat(payload.length)));
  const { fetcher, wait } = npm;
  await expect(
    npmReadback(receipt, gitHead, { fetcher, wait, afterPublish: true }),
  ).rejects.toThrow(/archive hash differs/);
  expect(npm.delays).toEqual([1_000]);
});
