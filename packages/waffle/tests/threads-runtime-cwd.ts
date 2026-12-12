import type { RuntimeFilesystem } from "../runtime/capabilities.js"
import type { SpawnCommandOptions } from "../proc/start-command.js"

const READY = "R"
const GO = "G"
const ORIGINAL = "original"
const REPLACEMENT = "replacement"
const decode = new TextDecoder()

/** Both linked pairs pause in thread B after reading the note in thread A's cwd. */
export async function cwdHandshake(fs: RuntimeFilesystem): Promise<SpawnCommandOptions> {
  await fs.mkdirp("/before")
  await fs.writeFile("/before/note", ORIGINAL)
  const ready = Promise.withResolvers<void>()
  return {
    stderr: {
      onChunk(bytes) {
        if (decode.decode(bytes) === READY) ready.resolve()
      },
    },
    stdin: new ReadableStream<Uint8Array>({
      async pull(controller) {
        await ready.promise
        await fs.move("/before", "/after")
        await fs.mkdirp("/before")
        await fs.writeFile("/before/note", REPLACEMENT)
        controller.enqueue(new TextEncoder().encode(GO))
        controller.close()
      },
      cancel() {
        ready.reject(new Error("thread pair cancelled"))
      },
    }),
  }
}

export async function checkMovedNote(fs: RuntimeFilesystem): Promise<void> {
  const moved = decode.decode(await fs.readFile("/after/read"))
  const replacement = decode.decode(await fs.readFile("/before/note"))
  if (moved !== ORIGINAL || replacement !== REPLACEMENT)
    throw new Error("relative rename did not follow the original directory")
}
