import { YAML } from "bun";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface Step {
  id?: string;
  name?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
}

interface Workflow {
  on: Record<string, unknown>;
  env: Record<string, string>;
  jobs: Record<string, { if: string; permissions?: Record<string, string>; steps: Step[] }>;
}

function workflow(file: string): Workflow {
  return YAML.parse(
    readFileSync(new URL(`../../../.github/workflows/${file}`, import.meta.url), "utf8"),
  ) as Workflow;
}

const image = workflow("relay-image.yml");
const publish = image.jobs.publish!;
const release = workflow("release.yml").jobs.release!;

test("only a dispatch on canonical main can run the image publisher", () => {
  expect(Object.keys(image.on)).toEqual(["workflow_dispatch"]);
  expect(Object.keys(image.jobs)).toEqual(["publish"]);
  expect(publish.if).toBe(
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.repository == 'ShaulLavo/waffle'",
  );
  expect(publish.permissions).toEqual({
    contents: "read",
    packages: "write",
    "id-token": "write",
    attestations: "write",
  });
  const guard = publish.steps[0];
  expect(guard?.name).toBe("Require the exact canonical ref and repository");
  expect(publish.steps[1]?.with?.ref).toBe("${{ github.sha }}");
  for (const [ref, repository, allowed] of [
    ["refs/heads/main", "ShaulLavo/waffle", true],
    ["refs/heads/Main", "ShaulLavo/waffle", false],
    ["refs/heads/main", "fork/waffle", false],
    ["refs/heads/main", "shaullavo/waffle", false],
  ] as const) {
    const result = Bun.spawnSync(["bash", "-e", "-c", String(guard?.run)], {
      env: { ...process.env, GITHUB_REF: ref, GITHUB_REPOSITORY: repository },
    });
    expect(result.exitCode === 0, `${ref} in ${repository}`).toBe(allowed);
  }
});

test("smoke and publication use the same manifest digest", () => {
  const steps = publish.steps;
  const index = (name: string) => steps.findIndex((step) => step.name === name);
  const build = steps.findIndex((step) => step.id === "image");
  const smoke = index("Run the smoke rows on the image digest");
  const push = index("Push the tested OCI archive by digest");
  const attest = steps.findIndex((step) => step.uses?.startsWith("actions/attest@"));
  const readback = index("Pull anonymously and verify the published digest");
  expect(steps.filter((step) => step.run?.includes("scripts/stage-server.ts"))).toHaveLength(1);
  expect(steps[build]?.run).toContain('bun tools/ci-relay-oci.ts build "$STAGE"');
  expect(smoke).toBeGreaterThan(build);
  expect(steps[smoke]?.env?.WAFFLE_RELAY_SERVER_IMAGE).toBe("${{ steps.image.outputs.reference }}");
  expect(steps[smoke]?.run).toContain("bun conformance/run.ts");
  expect(push).toBeGreaterThan(smoke);
  expect(steps[push]?.env?.DIGEST).toBe("${{ steps.image.outputs.digest }}");
  expect(steps[push]?.run).toContain("skopeo copy --preserve-digests");
  expect(steps[push]?.run).toContain('"oci-archive:$STAGE/image.tar" "docker://$IMAGE@$DIGEST"');
  expect(attest).toBeGreaterThan(push);
  expect(steps[attest]?.with).toMatchObject({
    "subject-name": "${{ env.IMAGE }}",
    "subject-digest": "${{ steps.image.outputs.digest }}",
    "push-to-registry": true,
  });
  // actions/attest reads registry credentials only from $HOME/.docker/config.json, never from
  // DOCKER_CONFIG, so its HOME must hold the push step's login; the readback stays anonymous.
  expect(steps[attest]?.env?.HOME).toBe("${{ env.STAGE }}/home");
  expect(steps[push]?.env?.DOCKER_CONFIG).toBe(`${steps[attest]?.env?.HOME}/.docker`);
  expect(steps[readback]?.env?.HOME).toBeUndefined();
  expect(steps[readback]?.env?.DOCKER_CONFIG).toBeUndefined();
  expect(readback).toBeGreaterThan(attest);
  expect(steps[readback]?.env?.DIGEST).toBe("${{ steps.image.outputs.digest }}");
  expect(steps[readback]?.run).toContain(
    'bun tools/ci-relay-oci.ts readback "$STAGE" "$reference"',
  );
});

test("the release packages both architectures after Changesets and verifies before upload", () => {
  const steps = release.steps;
  const changesets = steps.findIndex((step) => step.uses === "changesets/action/publish@v2");
  const tag = steps.findIndex((step) => step.id === "relay-release");
  const build = steps.findIndex((step) => step.run?.includes("scripts/stage-server.ts"));
  const attach = steps.findIndex((step) => step.run?.includes("gh release upload"));
  expect(changesets).toBeGreaterThanOrEqual(0);
  expect(tag).toBeGreaterThan(changesets);
  expect(steps[tag]?.run).toContain('git rev-parse "FETCH_HEAD^{commit}"');
  expect(steps[tag]?.run).toContain('jq -er .sourceCommit "$receipt"');
  expect(build).toBeGreaterThan(tag);
  expect(steps[build]?.run).toContain("x86_64-unknown-linux-musl");
  expect(steps[build]?.run).toContain("aarch64-unknown-linux-musl");
  expect(steps[build]?.run).toContain("waffle-relay-dependency-licenses.txt");
  expect(steps[build]?.run).toContain('sha256sum "$inventory" > "$inventory.sha256"');
  expect(attach).toBeGreaterThan(build);
  expect(steps[attach]?.env?.RELAY_TAG).toBe("${{ steps.relay-release.outputs.tag }}");
  expect(steps[attach]?.run).toContain("sha256sum --check");
  expect(steps[attach]?.run).not.toContain("--clobber");
});

test("relay tag verification reads the remote commit without changing local tags", () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-relay-tag-"));
  try {
    const git = (cwd: string, ...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    const remote = join(scratch, "remote.git");
    const checkout = join(scratch, "checkout");
    git(scratch, "init", "--bare", remote);
    git(scratch, "clone", remote, checkout);
    git(checkout, "config", "user.name", "Test");
    git(checkout, "config", "user.email", "test@example.com");
    git(checkout, "commit", "--allow-empty", "-m", "release");
    const head = git(checkout, "rev-parse", "HEAD");
    const tag = "@waffle-os/relay@1.2.3";
    git(checkout, "tag", "-a", tag, "-m", "remote tag");
    git(checkout, "push", "origin", `refs/tags/${tag}`);
    git(checkout, "tag", "-d", tag);
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh\nprintf '%s\\n' '{"databaseId":123,"isDraft":false}'\n`,
      { mode: 0o755 },
    );
    mkdirSync(join(checkout, ".build", "runtime-npm"), { recursive: true });
    const receipt = join(checkout, ".build", "runtime-npm", "runtime-release.json");
    const output = join(scratch, "output");
    const step = release.steps.find((item) => item.id === "relay-release");
    const run = (sourceCommit: string) => {
      writeFileSync(receipt, JSON.stringify({ version: "1.2.3", sourceCommit }));
      writeFileSync(output, "");
      return Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(step?.run)], {
        cwd: checkout,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_OUTPUT: output },
      });
    };
    expect(run(head).exitCode).toBe(0);
    git(checkout, "tag", "-a", tag, "-m", "different local tag");
    const localTag = git(checkout, "rev-parse", `refs/tags/${tag}`);
    expect(run(head).exitCode).toBe(0);
    expect(git(checkout, "rev-parse", `refs/tags/${tag}`)).toBe(localTag);
    expect(run("0".repeat(40)).exitCode).not.toBe(0);
    git(checkout, "commit", "--allow-empty", "-m", "different commit");
    expect(run(head).exitCode).not.toBe(0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const localActionPrefix = "./.github/actions/";

function expectPinnedActions(steps: readonly Step[], visited = new Set<string>()): void {
  for (const { uses } of steps) {
    if (!uses) continue;
    if (!uses.startsWith(localActionPrefix)) {
      expect(uses).toMatch(/@[a-f0-9]{40}$/);
      continue;
    }
    if (visited.has(uses)) continue;
    visited.add(uses);
    const action = YAML.parse(
      readFileSync(new URL(`../../../${uses.slice(2)}/action.yml`, import.meta.url), "utf8"),
    ) as { runs: { steps?: Step[] } };
    expectPinnedActions(action.runs.steps ?? [], visited);
  }
}

test("publisher actions and release composites pin remote actions transitively", () => {
  expectPinnedActions(publish.steps);
  expectPinnedActions(release.steps.filter((step) => step.uses?.startsWith(localActionPrefix)));
});

test("all three workflows use the shared relay Cargo cache", () => {
  const ci = workflow("ci.yml").jobs["relay-server"]!;
  for (const { steps } of [publish, ci, release])
    expect(
      steps.filter((step) => step.uses === "./.github/actions/relay-cargo-cache"),
    ).toHaveLength(1);
  const cache = readFileSync(
    new URL("../../../.github/actions/relay-cargo-cache/action.yml", import.meta.url),
    "utf8",
  );
  expect(cache).toContain("packages/waffle-relay/server/target");
});

test("relay release retries replace incomplete assets and reject a mismatched completed asset", () => {
  const scratch = mkdtempSync(join(tmpdir(), "waffle-relay-attach-"));
  try {
    const assets = join(scratch, "relay-release", "assets");
    const bin = join(scratch, "bin");
    mkdirSync(assets, { recursive: true });
    mkdirSync(bin);
    const inventory = "waffle-relay-dependency-licenses.txt";
    const archive = "waffle-relay-x86_64-unknown-linux-musl.tar.gz";
    const digest = (data: string) => createHash("sha256").update(data).digest("hex");

    for (const [file, data] of [
      [inventory, "MIT\n"],
      [archive, "archive bytes"],
    ] as const) {
      writeFileSync(join(assets, file), data);
      writeFileSync(join(assets, `${file}.sha256`), `${digest(data)}  ${file}\n`);
    }

    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
set -eu
if [ "$*" = "api --paginate --slurp repos/ShaulLavo/waffle/releases/123/assets" ]; then
  printf '%s' "$REMOTE_ASSETS"
  exit
fi
printf '%s\\n' "$*" >> "$GH_WRITES"
`,
      { mode: 0o755 },
    );
    const attach = release.steps.find(
      (step) => step.name === "Attach verified relay release assets",
    );
    const uploadLog = join(scratch, "writes");
    const run = (remote: readonly Record<string, unknown>[]) => {
      writeFileSync(uploadLog, "");
      return Bun.spawnSync(["bash", "-eo", "pipefail", "-c", String(attach?.run)], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: scratch,
          GITHUB_REPOSITORY: "ShaulLavo/waffle",
          RELEASE_ID: "123",
          RELAY_TAG: "@waffle-os/relay@1.2.3",
          GH_WRITES: uploadLog,
          REMOTE_ASSETS: JSON.stringify([remote]),
        },
      });
    };
    const starter = { id: 20, name: archive, state: "starter", size: 0 };
    const empty = { id: 21, name: `${archive}.sha256`, state: "uploaded", size: 0 };
    const completed = {
      id: 22,
      name: inventory,
      state: "uploaded",
      size: 4,
      digest: `sha256:${digest("MIT\n")}`,
    };
    const retry = run([starter, empty, completed]);
    expect(retry.exitCode, retry.stderr.toString()).toBe(0);
    expect(readFileSync(uploadLog, "utf8").trim().split("\n")).toEqual([
      "api --method DELETE repos/ShaulLavo/waffle/releases/assets/20",
      "api --method DELETE repos/ShaulLavo/waffle/releases/assets/21",
      `release upload @waffle-os/relay@1.2.3 ${inventory}.sha256 ${archive} ${archive}.sha256 --repo ShaulLavo/waffle`,
    ]);

    const mismatch = run([
      { ...starter, name: inventory },
      { ...completed, name: archive, digest: "sha256:wrong" },
    ]);
    expect(mismatch.exitCode).toBe(1);
    expect(mismatch.stdout.toString()).toContain("differs from the tagged build");
    expect(readFileSync(uploadLog, "utf8")).toBe("");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
