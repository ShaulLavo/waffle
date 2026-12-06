import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts";

setDefaultTimeout(SUBPROCESS_TEST_MS);

const PACKAGE_ROOT = resolve(import.meta.dir, "..");
const TYPES_PATH = resolve(PACKAGE_ROOT, "vfs/public/types.ts");

describe("VFS Public API TypeScript declaration acceptance (strict + exactOptionalPropertyTypes)", () => {
  test("verifies Publication<D> inference, EntryCondition mutual exclusion, and exactOptionalPropertyTypes", () => {
    const dir = mkdtempSync(join(tmpdir(), "waffle-vfs-types-"));
    try {
      const fixturePath = join(dir, "acceptance.ts");
      const tsconfigPath = join(dir, "tsconfig.json");

      writeFileSync(
        fixturePath,
        `import type {
  Durability,
  DurableReceipt,
  EntryVersion,
  FileStage,
  Publication,
  RetirementReceipt,
  RootedFilesystem,
  SealedTree,
  WorkspaceRemovalResult,
  WorkspacesApi,
} from ${JSON.stringify(TYPES_PATH)};

async function acceptPublicTypes(
  root: RootedFilesystem,
  stage: FileStage,
  tree: SealedTree,
  ver: EntryVersion,
  dynamicDurability: Durability,
  workspaces: WorkspacesApi,
): Promise<void> {
  // 1. Publication<D> literal durability inference
  const durablePub = await root.replaceFile("a.txt", stage, {
    operation: "op-1",
    ifVersion: ver,
    durability: "durable",
  });
  const directReceipt: DurableReceipt = durablePub.receipt;
  void directReceipt;

  const visiblePub = await root.replaceFile("b.txt", stage, {
    operation: "op-2",
    exclusive: true,
    durability: "visible",
  });
  // @ts-expect-error visible Publication must not expose receipt
  void visiblePub.receipt;

  const dynamicPub: Publication<Durability> = await root.replaceFile("c.txt", stage, {
    operation: "op-3",
    durability: dynamicDurability,
  });
  // @ts-expect-error dynamic Publication requires narrowing before accessing receipt
  void dynamicPub.receipt;
  if (dynamicPub.durability === "durable") {
    const narrowedReceipt: DurableReceipt = dynamicPub.receipt;
    void narrowedReceipt;
  }

  // 2. EntryCondition mutual exclusion on replaceFile and replaceSymlink
  await root.replaceFile("d.txt", stage, {
    operation: "op-4",
    exclusive: false,
    durability: "visible",
  });
  // @ts-expect-error cannot combine ifVersion with exclusive: true
  await root.replaceFile("e.txt", stage, {
    operation: "op-5",
    ifVersion: ver,
    exclusive: true,
    durability: "durable",
  });
  // @ts-expect-error cannot combine ifVersion with exclusive: false
  await root.replaceFile("f.txt", stage, {
    operation: "op-6",
    ifVersion: ver,
    exclusive: false,
    durability: "durable",
  });

  const symDurable = await root.replaceSymlink("current", "v2", {
    operation: "op-7",
    ifVersion: ver,
    durability: "durable",
  });
  const symReceipt: DurableReceipt = symDurable.receipt;
  void symReceipt;

  // @ts-expect-error replaceSymlink forbids combining ifVersion with exclusive
  await root.replaceSymlink("bad-sym", "v2", {
    operation: "op-8",
    ifVersion: ver,
    exclusive: true,
    durability: "durable",
  });

  // 3. replaceContent forbids exclusive
  await root.replaceContent("g.txt", stage, {
    operation: "op-9",
    ifVersion: ver,
    durability: "visible",
  });
  await root.replaceContent("h.txt", stage, {
    operation: "op-10",
    // @ts-expect-error replaceContent does not accept exclusive: true
    exclusive: true,
    durability: "visible",
  });

  // 4. publishTree requires exclusive: true; unpublishTree requires durability: "durable"
  const treePub = await root.publishTree("pkg", tree, {
    operation: "op-11",
    exclusive: true,
    durability: "durable",
  });
  const treeReceipt: DurableReceipt = treePub.receipt;
  void treeReceipt;

  await root.publishTree("pkg2", tree, {
    operation: "op-12",
    // @ts-expect-error publishTree requires exclusive: true
    exclusive: false,
    durability: "visible",
  });

  const retired: RetirementReceipt = await root.unpublishTree("pkg", {
    operation: "op-13",
    ifVersion: ver,
    durability: "durable",
  });
  void retired.retirement;

  await root.unpublishTree("pkg", {
    operation: "op-14",
    ifVersion: ver,
    // @ts-expect-error unpublishTree is always durable
    durability: "visible",
  });

  // 5. exactOptionalPropertyTypes enforcement
  // @ts-expect-error exactOptionalPropertyTypes forbids explicit undefined for optional mode
  await root.stageFile({ mode: undefined });

  // 6. Workspaces API surface
  const info = await workspaces.create({ name: "main" });
  const session = await workspaces.open(info.id, { writable: true, onBusy: "error" });
  await session.reconcile("op-1");
  await session.close();
  const removed: WorkspaceRemovalResult = await workspaces.remove(info.id, { timeoutMs: 500 });
  if (removed.status === "queued") await removed.settled;
  // @ts-expect-error exactOptionalPropertyTypes forbids explicit undefined for timeoutMs
  await workspaces.remove(info.id, { timeoutMs: undefined });
}

void acceptPublicTypes;
`,
      );

      writeFileSync(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            lib: ["ES2023", "DOM"],
            strict: true,
            exactOptionalPropertyTypes: true,
            noEmit: true,
            skipLibCheck: true,
          },
          files: [fixturePath],
        }),
      );

      const tscBin = resolve(PACKAGE_ROOT, "../../node_modules/.bin/tsc");
      const proc = Bun.spawnSync([tscBin, "-p", tsconfigPath], {
        cwd: PACKAGE_ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) {
        const out = new TextDecoder().decode(proc.stdout);
        const err = new TextDecoder().decode(proc.stderr);
        throw new Error(`Type acceptance fixture failed:\n${out}\n${err}`);
      }
      expect(proc.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
