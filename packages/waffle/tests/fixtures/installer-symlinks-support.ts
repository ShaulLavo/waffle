import type { TestVfs } from "../vfs-test-fs.js";

export function snapshot(fs: TestVfs) {
  const entries: unknown[] = [];
  const counts = new Map<number, number>();
  const visit = (path: string) => {
    const handle = fs.resolveAbsolute(path, false).node;
    if (handle === undefined) throw new Error(`missing ${path}`);
    const stat = fs.stat(handle);
    counts.set(stat.ino, (counts.get(stat.ino) ?? 0) + 1);
    let value: unknown;
    if (stat.kind === "file") value = Array.from(fs.readFile(path) ?? []);
    if (stat.kind === "symlink") value = fs.readlink(handle);
    entries.push({ path, stat, value });
    if (stat.kind !== "directory") return;
    for (const entry of fs.readdir(fs.preopen(path))) {
      if (entry.name === "." || entry.name === "..") continue;
      visit(`${path === "/" ? "" : path}/${entry.name}`);
    }
  };
  visit("/");
  return { entries, links: Array.from(counts) };
}
