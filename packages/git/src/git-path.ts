/**
 * POSIX `join` for the patched isomorphic-git, in place of the `join` its entry files copy from
 * ZenFS (LGPL-3.0-or-later), which cannot be combined with GPL-2.0-only. It gives what Node's
 * `path.posix.join` gives. Waffle's paths are POSIX paths, so a backslash is a filename character,
 * as it is for native Git on Linux; the copied `join` read it as a separator and kept Windows
 * drive letters.
 */
export function join(...parts: readonly string[]): string {
  for (const part of parts)
    if (typeof part !== "string") throw new TypeError("A path must be a string");
  const joined = parts.filter((part) => part.length > 0).join("/");
  return joined === "" ? "." : normalize(joined);
}

/** Drop empty and `.` segments, and fold each `..` into the segment before it. */
function normalize(path: string): string {
  const absolute = path.startsWith("/");
  const trailing = path.endsWith("/");
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") segments.push(segment);
    else if (segments.length > 0 && segments.at(-1) !== "..") segments.pop();
    else if (!absolute) segments.push("..");
  }
  const body = segments.join("/");
  if (absolute) return `/${body}${body && trailing ? "/" : ""}`;
  if (body === "") return trailing ? "./" : ".";
  return trailing ? `${body}/` : body;
}
