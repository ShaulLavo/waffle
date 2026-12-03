import { ProcessErrno, ProcessError } from "../../proc/types.js";
import {
  isFilesystemDescriptorToken,
  isFilesystemKernelFdToken,
} from "../../proc/filesystem-codec.js";
import type { WorkerProcessTransport } from "../../proc/worker-client.js";
import type { WorkerPipeBroker } from "../../proc/worker-pipes.js";
import type { ProcessFilesystem, StagedSuccessor } from "./contracts.js";
import { filesystemIdentity, type DescriptorTransport } from "./descriptor-transport.js";

/**
 * Exec admission on the page. Before the exec commits, the successor gets its own identity and
 * attached lane, kernel clones of the kept files and directories, and its own references to
 * the kept pipe and PTY ends, so the source image can dispose its table safely. Until the
 * commit these are the only holds an exec takes, and a failed exec releases exactly these.
 */
export class ExecStaging {
  private readonly successors = new WeakMap<WorkerProcessTransport, StagedSuccessor>();

  constructor(
    private readonly filesystem: ProcessFilesystem,
    private readonly pipes: WorkerPipeBroker,
    private readonly descriptors: Pick<DescriptorTransport, "discard">,
  ) {}

  /** Returns the successor's descriptor tokens, in the order of the guest's descriptions. */
  async stage(
    transport: WorkerProcessTransport,
    source: WorkerProcessTransport,
    described: readonly unknown[],
    active: () => boolean,
  ): Promise<unknown[]> {
    if (!this.filesystem.stageSuccessor)
      throw new ProcessError(ProcessErrno.NOTSUP, "filesystem cannot stage an exec successor");
    const kept: number[] = [];
    for (const token of described) {
      if (isFilesystemDescriptorToken(token))
        throw new ProcessError(ProcessErrno.INVAL, "exec descriptors carry no transfer tokens");
      if (isFilesystemKernelFdToken(token)) kept.push(token.kernelFd);
    }
    const staged = await this.filesystem.stageSuccessor(filesystemIdentity(source), kept);
    const tokens: unknown[] = [];
    try {
      if (!active()) throw new ProcessError(ProcessErrno.SRCH, "exec sender has exited");
      let clone = 0;
      for (const token of described) {
        if (isFilesystemKernelFdToken(token)) {
          tokens.push({ ...token, kernelFd: staged.kernelFds[clone++] });
          continue;
        }
        tokens.push(this.pipes.retainSuccessor(token, transport.pid) ?? token);
      }
    } catch (error) {
      this.release(tokens);
      await staged.rollback();
      throw error;
    }
    transport.data = { ...(transport.data as object | undefined), filesystem: staged.identity };
    this.successors.set(transport, staged);
    return tokens;
  }

  publish(transport: WorkerProcessTransport): void {
    this.successors.get(transport)?.publish();
  }

  /**
   * The exec did not commit: drop the successor's kernel record and lane. A command's cleanup
   * joins the release; any other process reaps it in the background, as a reaped exit does.
   */
  discard(transport: WorkerProcessTransport, joined: boolean): Promise<void> | undefined {
    const staged = this.successors.get(transport);
    this.successors.delete(transport);
    const rollback = staged?.rollback();
    if (joined) return rollback;
    void rollback?.catch(() => {});
  }

  /** Close the successor references already retained; borrowed tokens discard as no-ops. */
  private release(tokens: readonly unknown[]): void {
    const codec = this.descriptors.discard();
    for (const token of tokens) {
      try {
        codec.discard(token);
      } catch {
        // A token this page cannot discard holds nothing the successor retained.
      }
    }
  }
}
