/**
 * Suggests a valid ref name for an invalid one. isomorphic-git puts the suggestion in
 * `InvalidRefNameError`; scripts/patch-git-source.ts points its import here.
 *
 * Each component is rewritten as Git v2.56.0's `sanitize_refname_component` rewrites it
 * (`check_or_sanitize_refname` and `check_refname_component` in `refs.c`): characters
 * `refname_disposition` refuses become "-", ".." becomes ".", "@{" becomes "@-", a leading "."
 * becomes "-", ".lock" endings are removed and empty components are dropped. Git's sanitizer
 * keeps a final "." and a leading "-", so those ends are trimmed too: `check_refname_format`
 * refuses the first and `git branch` and `git tag` refuse the second. Every name it returns passes
 * `git check-ref-format --allow-onelevel`, the check isomorphic-git's callers apply.
 */

/** `refname_disposition` 4 and 5: ASCII controls, DEL, space, ~ ^ : ? [ \ and * outside a refspec
 * pattern. Git stops at NUL; a JavaScript string can hold one, and it is refused too. */
const refused = /[\x00-\x20\x7f~^:?*[\\]/g;
/** Returned when nothing of the name survives, such as for "", "." or "@". */
const fallback = "unnamed";

export function cleanRefName(name: string): string {
  if (typeof name !== "string") throw new TypeError("A ref name must be a string");
  const sanitized = name.split("/").map(sanitizeComponent).filter(Boolean).join("/");
  const trimmed = sanitized.replace(/^[-./]+/, "").replace(/(?:\.lock|[./])+$/, "");
  return trimmed === "" || trimmed === "@" ? fallback : trimmed;
}

function sanitizeComponent(component: string): string {
  return component
    .replace(refused, "-")
    .replace(/\.{2,}/g, ".")
    .replaceAll("@{", "@-")
    .replace(/^\./, "-")
    .replace(/(?:\.lock)+$/, "");
}

export default { clean: cleanRefName };
