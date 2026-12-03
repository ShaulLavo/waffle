import { Errno, VfsErrnoError } from "../errno.js";
import { RuntimeViewClient } from "../ownership/runtime-view.js";
import type { RootedFilesystem, RuntimeView } from "./types.js";

/** Connect a `MessagePort` issued by `runtime.createViewPort()` into a `RuntimeView`. */
export function connectRuntimeView(port: MessagePort): Promise<RuntimeView> {
  return new Promise<RuntimeView>((resolve, reject) => {
    const onMessage = (ev: MessageEvent): void => {
      const msg = ev.data as
        | {
            readonly kind: "view-init";
            readonly terminals: readonly { readonly id: string }[];
            readonly surfaces: readonly { readonly id: string }[];
            readonly hasFs: boolean;
            readonly fsPort?: MessagePort;
          }
        | { readonly kind: "view-error"; readonly message: string };
      port.onmessage = null;
      if (msg.kind === "view-error") {
        port.close();
        reject(new VfsErrnoError(Errno.EACCES, msg.message));
        return;
      }
      const fsClient = msg.hasFs && msg.fsPort ? new RuntimeViewClient(msg.fsPort) : undefined;
      const fsView = fsClient ? createRemoteViewRootedFilesystem(fsClient) : undefined;
      resolve({
        ...(fsView ? { filesystem: fsView } : {}),
        terminals: msg.terminals,
        surfaces: msg.surfaces,
        disconnect(): void {
          fsClient?.close();
          port.close();
        },
      });
    };
    port.onmessage = onMessage;
  });
}

function createRemoteViewRootedFilesystem(client: RuntimeViewClient): RootedFilesystem {
  const unsupported = (name: string): Promise<never> =>
    Promise.reject(
      new VfsErrnoError(Errno.ENOTSUP, `${name} is not exposed on scoped RuntimeView`),
    );

  return {
    volume: "runtime-view",
    stat: (path, opts) => client.stat(path, opts?.follow ?? true),
    open: () => unsupported("open"),
    openRevision: () => unsupported("openRevision"),
    readFile: (path, opts) => client.readFile(path, opts?.maxBytes),
    mkdir: async (path, opts) => {
      await client.mkdir(path, opts?.mode);
    },
    link: () => unsupported("link"),
    linkFrom: () => unsupported("linkFrom"),
    symlink: () => unsupported("symlink"),
    readlink: () => unsupported("readlink"),
    chmod: () => unsupported("chmod"),
    setTimes: () => unsupported("setTimes"),
    stageFile: () => unsupported("stageFile"),
    stageTree: () => unsupported("stageTree"),
    replaceFile: () => unsupported("replaceFile"),
    replaceContent: () => unsupported("replaceContent"),
    replaceSymlink: () => unsupported("replaceSymlink"),
    publishTree: () => unsupported("publishTree"),
    unpublishTree: () => unsupported("unpublishTree"),
    rename: () => unsupported("rename"),
    unlink: (path, options) => client.unlink(path, options),
    rmdir: () => unsupported("rmdir"),
    async *readdir(path, opts) {
      const entries = await client.readdir(path, opts?.pageEntries);
      if (entries.length > 0) yield entries;
    },
    watch() {
      return {
        [Symbol.asyncIterator]() {
          return {
            next: () => unsupported("watch"),
          };
        },
      };
    },
    reconcile: () => unsupported("reconcile"),
    sync: () => unsupported("sync"),
    close: async () => {
      client.close();
    },
  };
}
