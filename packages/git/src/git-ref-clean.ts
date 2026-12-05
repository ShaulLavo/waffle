/**
 * Suggests a valid ref name for an invalid one. isomorphic-git puts the suggestion in
 * `InvalidRefNameError`; the build aliases its `clean-git-ref` import to this module.
 * Each step removes something Git v2.56.0's `check_refname_format` and
 * `check_refname_component` (`refs.c`) refuse. For string input, the steps and their
 * order give the same suggestion as clean-git-ref 2.0.1.
 */
const refusedFirst = /^[~^:?*\\-]/;
const refusedCharacters = /[~^:?*\\]/g;
const refusedLast = /[~^:?*\\-]$/;

export function cleanRefName(name: string): string {
  if (typeof name !== "string") throw new TypeError("A ref name must be a string");
  return (
    name
      // A component cannot begin with "." and a name cannot hold "..".
      .replaceAll("./", "/")
      .replaceAll("..", ".")
      // Space, ~, ^, :, ?, * and \ are refused anywhere.
      .replaceAll(" ", "-")
      .replace(refusedFirst, "")
      .replace(refusedCharacters, "-")
      .replace(refusedLast, "")
      .replaceAll("@{", "-")
      // A name cannot end with "." or "/", and a component cannot end with ".lock".
      .replace(/\.$/, "")
      .replace(/\/$/, "")
      .replace(/\.lock$/, "")
  );
}

export default { clean: cleanRefName };
