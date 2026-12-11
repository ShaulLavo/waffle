import { availableParallelism } from "node:os"
import { installVfsKernelWorker } from "../vfs/worker/kernel-worker.js"

const scope = self as unknown as Parameters<typeof installVfsKernelWorker>[0]
installVfsKernelWorker(scope, { cpus: availableParallelism() })
