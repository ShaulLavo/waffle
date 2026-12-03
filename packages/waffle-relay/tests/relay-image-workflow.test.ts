import { YAML } from "bun";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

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
  expect(publish.steps[0]?.with?.ref).toBe("${{ github.sha }}");
});

test("smoke and publication use the same manifest digest", () => {
  const steps = publish.steps;
  const index = (name: string) => steps.findIndex((step) => step.name === name);
  const build = steps.findIndex((step) => step.id === "image");
  const smoke = index("Run the smoke rows on the image digest");
  const push = index("Push the tested OCI archive by digest");
  const attest = steps.findIndex((step) => step.uses?.startsWith("actions/attest@"));
  const readback = index("Pull anonymously and verify the published digest");
  expect(steps.filter((step) => step.run?.includes("docker buildx build"))).toHaveLength(1);
  expect(steps[build]?.run).toContain('skopeo inspect --raw "oci-archive:$STAGE/image.tar"');
  expect(steps[build]?.run).toContain('reference="$endpoint/waffle-relay@$digest"');
  expect(steps[build]?.run).toContain('docker pull --platform linux/amd64 "$reference"');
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
  expect(readback).toBeGreaterThan(attest);
  expect(steps[readback]?.env?.DIGEST).toBe("${{ steps.image.outputs.digest }}");
  expect(steps[readback]?.run).toContain("skopeo copy --src-no-creds --preserve-digests");
  expect(steps[readback]?.run).toContain(
    'cmp "$STAGE/manifest.json" "$STAGE/readback/manifest.json"',
  );
});

test("the release packages both architectures after Changesets and verifies before upload", () => {
  const steps = release.steps;
  const changesets = steps.findIndex((step) => step.uses?.startsWith("changesets/action@"));
  const tag = steps.findIndex((step) => step.id === "relay-release");
  const build = steps.findIndex((step) => step.run?.includes("scripts/stage-server.ts"));
  const attach = steps.findIndex((step) => step.run?.includes("gh release upload"));
  expect(changesets).toBeGreaterThanOrEqual(0);
  expect(tag).toBeGreaterThan(changesets);
  expect(steps[tag]?.run).toContain('git rev-parse "refs/tags/$tag^{commit}"');
  expect(steps[tag]?.run).toContain('jq -er .sourceCommit "$receipt"');
  expect(build).toBeGreaterThan(tag);
  expect(steps[build]?.run).toContain("x86_64-unknown-linux-musl");
  expect(steps[build]?.run).toContain("aarch64-unknown-linux-musl");
  expect(steps[build]?.run).toContain("waffle-relay-dependency-licenses.txt");
  expect(attach).toBeGreaterThan(build);
  expect(steps[attach]?.env?.RELAY_TAG).toBe("${{ steps.relay-release.outputs.tag }}");
  expect(steps[attach]?.run).toContain("sha256sum --check");
  expect(steps[attach]?.run).not.toContain("--clobber");
});
