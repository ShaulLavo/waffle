/**
 * An in-memory OPFS root for `navigator.storage.getDirectory()`: nested directories, files and
 * the synchronous access handles the OPFS I/O worker reads and writes through.
 */
interface FakeFile {
  bytes: Uint8Array;
}

interface CreateOption {
  readonly create?: boolean;
}

function notFound(name: string): DOMException {
  return new DOMException(`${name} not found`, "NotFoundError");
}

function syncAccessHandle(file: FakeFile) {
  return {
    getSize: (): number => file.bytes.byteLength,
    read(into: Uint8Array, options?: { readonly at?: number }): number {
      const at = options?.at ?? 0;
      const count = Math.max(0, Math.min(into.byteLength, file.bytes.byteLength - at));
      into.set(file.bytes.subarray(at, at + count));
      return count;
    },
    write(bytes: Uint8Array, options?: { readonly at?: number }): number {
      const at = options?.at ?? 0;
      const end = Math.max(file.bytes.byteLength, at + bytes.byteLength);
      const next = new Uint8Array(end);
      next.set(file.bytes);
      next.set(bytes, at);
      file.bytes = next;
      return bytes.byteLength;
    },
    truncate(size: number): void {
      const next = new Uint8Array(size);
      next.set(file.bytes.subarray(0, Math.min(size, file.bytes.byteLength)));
      file.bytes = next;
    },
    flush(): void {},
    close(): void {},
  };
}

export class FakeOpfsDirectory {
  readonly kind = "directory";
  private readonly directories = new Map<string, FakeOpfsDirectory>();
  private readonly files = new Map<string, FakeFile>();

  async getDirectoryHandle(name: string, options?: CreateOption): Promise<FakeOpfsDirectory> {
    const found = this.directories.get(name);
    if (found) return found;
    if (!options?.create) throw notFound(name);
    const created = new FakeOpfsDirectory();
    this.directories.set(name, created);
    return created;
  }

  async getFileHandle(name: string, options?: CreateOption) {
    let file = this.files.get(name);
    if (!file && !options?.create) throw notFound(name);
    if (!file) {
      file = { bytes: new Uint8Array() };
      this.files.set(name, file);
    }
    const opened = file;
    return { kind: "file", createSyncAccessHandle: async () => syncAccessHandle(opened) };
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name) && !this.directories.delete(name)) throw notFound(name);
  }
}
