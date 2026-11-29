import type { GuestLauncher } from "@waffle-os/runtime/programs";
import type { Runtime } from "@waffle-os/runtime";
import { installPrograms } from "@waffle-os/runtime/programs";
import { createPythonPackage, type PythonOptions } from "./index.ts";

/** Install CPython on the caller's runtime using the generic preview1 launcher. */
export function installPython(
  runtime: Runtime,
  options: PythonOptions & { readonly launcher: GuestLauncher },
) {
  return installPrograms(runtime, [createPythonPackage(runtime, options)], {
    launcher: options.launcher,
  });
}
