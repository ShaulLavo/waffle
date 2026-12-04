import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [command, directory, remote] = process.argv.slice(2);
if (!directory) throw new Error("Usage: ci-relay-oci.ts build|readback|cleanup STAGE [REFERENCE]");

const stage = resolve(directory);
const name = `relay-oci-${createHash("sha256").update(stage).digest("hex").slice(0, 12)}`;
const registryContainer = `${name}-registry`;
const archive = join(stage, "image.tar");
const manifest = join(stage, "manifest.json");
const localReference = join(stage, "local-reference");

function run(program: string, args: readonly string[]): void {
  execFileSync(program, args, { stdio: "inherit" });
}

function output(program: string, args: readonly string[]): string {
  return execFileSync(program, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function build(): void {
  const source = process.env.GITHUB_SHA;
  const outputs = process.env.GITHUB_OUTPUT;
  if (!source || !outputs)
    throw new Error("Set GITHUB_SHA and GITHUB_OUTPUT to build the OCI image");

  run("docker", ["buildx", "create", "--name", name, "--driver", "docker-container"]);
  run("docker", [
    "buildx",
    "build",
    "--builder",
    name,
    "--platform",
    "linux/amd64",
    "--provenance=false",
    "--sbom=false",
    "--build-arg",
    `SOURCE_COMMIT=${source}`,
    "--output",
    `type=oci,dest=${archive}`,
    "--file",
    "packages/waffle-relay/server/Dockerfile",
    join(stage, "x86_64-unknown-linux-musl"),
  ]);
  writeFileSync(manifest, output("skopeo", ["inspect", "--raw", `oci-archive:${archive}`]));
  const digest = output("skopeo", ["manifest-digest", manifest]).trim();

  run("docker", [
    "run",
    "-d",
    "--name",
    registryContainer,
    "-p",
    "127.0.0.1::5000",
    "docker.io/library/registry:3@sha256:82f6ff4a7f982960c8aa51617fea3aabc485df6e55cce80d22deb1de36f1bc3c",
  ]);
  const registry = output("docker", ["port", registryContainer, "5000/tcp"]).trim();
  if (!/^127[.]0[.]0[.]1:[0-9]+$/.test(registry))
    throw new Error(`Unexpected registry: ${registry}`);
  run("curl", [
    "--fail",
    "--silent",
    "--show-error",
    "--retry",
    "5",
    "--retry-connrefused",
    `http://${registry}/v2/`,
  ]);
  const reference = `${registry}/waffle-relay@${digest}`;
  writeFileSync(localReference, reference);
  run("skopeo", [
    "copy",
    "--dest-tls-verify=false",
    "--preserve-digests",
    `oci-archive:${archive}`,
    `docker://${reference}`,
  ]);
  run("docker", ["pull", "--platform", "linux/amd64", reference]);
  const revision = output("docker", [
    "image",
    "inspect",
    "--format",
    '{{index .Config.Labels "org.opencontainers.image.revision"}}',
    reference,
  ]).trim();
  if (revision !== source) throw new Error(`Image revision ${revision} differs from ${source}`);
  appendFileSync(outputs, `digest=${digest}\nreference=${reference}\nregistry=${registry}\n`);
}

function readback(reference: string): void {
  const directory = join(stage, "readback");
  const transport = reference.startsWith("127.0.0.1:") ? ["--src-tls-verify=false"] : [];
  run(
    "skopeo",
    ["copy", "--src-no-creds", "--preserve-digests"].concat(transport, [
      `docker://${reference}`,
      `dir:${directory}`,
    ]),
  );
  run("cmp", [manifest, join(directory, "manifest.json")]);
  console.log(`Verified anonymous readback of ${reference}`);
}

function cleanup(): void {
  const reference = existsSync(localReference) ? readFileSync(localReference, "utf8") : "";
  const resources = [
    { name: reference, inspect: ["image", "inspect"], remove: ["image", "rm"] },
    { name: registryContainer, inspect: ["container", "inspect"], remove: ["rm", "-fv"] },
    { name, inspect: ["buildx", "inspect"], remove: ["buildx", "rm"] },
  ];
  const failed: string[] = [];
  for (const resource of resources) {
    if (!resource.name || spawnSync("docker", resource.inspect.concat(resource.name)).status !== 0)
      continue;
    const result = spawnSync("docker", resource.remove.concat(resource.name), { stdio: "inherit" });
    if (result.status !== 0) failed.push(resource.name);
  }
  if (failed.length) throw new Error(`Failed to remove: ${failed.join(", ")}`);
}

if (command === "build") build();
else if (command === "readback" && remote) readback(remote);
else if (command === "cleanup") cleanup();
else throw new Error("Usage: ci-relay-oci.ts build|readback|cleanup STAGE [REFERENCE]");
