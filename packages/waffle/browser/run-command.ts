import { allocateSharedControl } from "../memory/control.js";
import { commandTransferBytes } from "../proc/command-transfer.js";
import { DescriptorTable, type Stream } from "../core/descriptors.js";
import { isRuntimeTerminal, lookupRuntimeTerminal } from "../core/terminal-handle.js";
import { RIGHTS_TTY } from "../core/rights.js";
import type { Runtime } from "../runtime.js";
import {
  commandDisposalSignal,
  commandOwners,
  releaseCommandRoot,
  type CommandOwner,
} from "./command-owner.js";
import { controlLoad } from "../proc/control.js";
import { directoryJob, findDirectoryProcess } from "../proc/directory.js";
import type { PipeEndpoint } from "../proc/pipes.js";
import { atomicsWaitAsync } from "../proc/intrinsics/host.js";
import { readOutcome } from "../proc/outcome.js";
import type { CommandOptions, CommandOutput, CommandOutputOptions } from "../proc/start-command.js";
import { allocateTtyFdflags } from "../proc/tty/endpoint.js";
import {
  CommandLeaderExit,
  CommandPrograms,
  JobLifetime,
  checkedSignal,
  ProcessErrno,
  ProcessError,
  type ProcessExit,
  type ProcessSignal,
} from "../proc/types.js";
import {
  createWorkerProcessTransport,
  wakeWorkerProcess,
  WorkerProcessClient,
  workerProcessState,
  type WorkerDescriptorCodec,
  type WorkerProcessMessage,
  type WorkerProcessTransport,
} from "../proc/worker-client.js";
import { publishHostSpawn } from "../proc/owner/host-spawn.js";
import type { HostTerminalSpawnLease } from "./host-terminal.js";
import type { BrowserProcessBroker } from "./process-broker.js";
import { createRuntimeTerminalCodec, hostPipeDestination } from "./runtime-terminals.js";
import { CommandInput } from "./command-input.js";
import { yieldTask } from "./yield-task.js";
import { NodeKinds } from "../core/node-kinds.js";
import { SignalClaim } from "../proc/signals.js";

const READ = 1n << 1n;
const WRITE = 1n << 6n;
const POLL = 1n << 27n;
const FD_FILESTAT_GET = 1n << 21n;
const OUTPUT_BATCH = 32;

class Capture {
  private bytes = new Uint8Array(0);
  private readonly limit: number;
  private size = 0;
  private truncated = false;
  private onChunk?: CommandOutputOptions["onChunk"];

  constructor(options: CommandOptions["stdout"]) {
    this.limit = options === "closed" ? 0 : (options?.limitBytes ?? 64 * 1024);
    this.onChunk = options === "closed" ? undefined : options?.onChunk;
  }
  append(data: Uint8Array): void {
    const length = Math.min(data.length, this.limit - this.size);
    if (length) {
      const size = this.size + length;
      if (size > this.bytes.length) this.grow(size);
      this.bytes.set(data.subarray(0, length), this.size);
      this.size = size;
    }
    if (length < data.length) this.truncated = true;
    try {
      const onChunk = this.onChunk;
      if (!onChunk) return;
      const returned: unknown = onChunk(data.slice());
      if (returned === undefined) return;
      if (returned instanceof Promise) void returned.catch(() => {});
      throw new TypeError("Command output callbacks must return undefined synchronously");
    } catch (error) {
      this.onChunk = undefined;
      throw error;
    }
  }
  private grow(size: number): void {
    const capacity = Math.min(this.limit, Math.max(size, 4096, 2 * this.bytes.length));
    const bytes = new Uint8Array(capacity);
    bytes.set(this.bytes);
    this.bytes = bytes;
  }
  result(): CommandOutput {
    const bytes = this.bytes.length === this.size ? this.bytes : this.bytes.slice(0, this.size);
    this.bytes = new Uint8Array(0);
    return { bytes, truncated: this.truncated };
  }
}

interface Leader {
  readonly job: number;
  readonly state: ReturnType<typeof directoryJob>;
}

function createHostTerminalCodec(
  baseCodec: WorkerDescriptorCodec,
  hostTerminalSlave: Stream,
  lease: HostTerminalSpawnLease,
): WorkerDescriptorCodec {
  return {
    export(descriptor, targetPid) {
      if (descriptor.resource === hostTerminalSlave) {
        return {
          kind: "tty",
          slot: lease.slot,
          generation: lease.generation,
          endpointId: lease.masterEndpointId,
          role: "slave",
          hostTerminalSlave: true,
          fdflags: allocateTtyFdflags(0, allocateSharedControl),
        };
      }
      return baseCodec.export(descriptor, targetPid);
    },
    import: (value, targetPid) => baseCodec.import(value, targetPid),
    discard: (value) => baseCodec.discard(value),
  };
}

class Command {
  private readonly stdout: Capture;
  private readonly stderr: Capture;
  private readonly descriptors = new DescriptorTable();
  private readonly leader = Promise.withResolvers<Leader | undefined>();
  private readonly abortSetup = Promise.withResolvers<undefined>();
  private readonly disposeSignal: AbortSignal;
  private root?: WorkerProcessTransport;
  private owner?: BrowserProcessBroker;
  private terminalLease?: HostTerminalSpawnLease;
  private activeLeader?: Leader;
  private jobStopped = false;
  private input?: CommandInput;
  private outputTask?: Promise<void>;
  private outputBatch = OUTPUT_BATCH;
  private ioFailure?: { error: unknown };
  private settled = false;

  constructor(
    private readonly runtime: Runtime,
    private readonly executable: string,
    private readonly options: CommandOptions,
    private readonly stopped: AbortSignal,
  ) {
    this.stdout = new Capture(options.stdout);
    this.stderr = new Capture(options.stderr);
    this.disposeSignal = commandDisposalSignal(runtime);
  }

  private stopTerminalJob(): void {
    this.jobStopped = true;
    if (!this.root || !this.activeLeader) return;
    try {
      this.owner?.stopCommandJob(this.root, this.activeLeader.job);
      void this.owner?.killJob(this.activeLeader.job, 9).catch(() => {});
    } catch (error) {
      this.ioFailure ??= { error };
      wakeWorkerProcess(this.root);
    }
  }

  private readonly stop = () => {
    this.abortSetup.resolve(undefined);
    if (!this.root || this.runtime.disposed) return;
    this.stopInput();
    if (this.terminalLease) {
      this.stopTerminalJob();
      return;
    }
    try {
      this.owner?.stopCommandRoot(this.root);
    } catch (error) {
      this.ioFailure ??= { error };
      wakeWorkerProcess(this.root);
    }
  };

  private readonly dispose = () => {
    this.abortSetup.resolve(undefined);
    if (this.root) wakeWorkerProcess(this.root);
    this.stopInput();
  };

  private readonly failIO = (error: unknown) => {
    this.ioFailure ??= { error };
    this.stop();
  };

  private stopInput(): void {
    void this.input?.stop().catch(this.failIO);
  }

  async signal(signal: ProcessSignal): Promise<void> {
    if (this.settled) return;
    const sig = checkedSignal(signal);
    const leader = await this.leader.promise;
    if (!leader || this.settled || this.runtime.disposed || !this.root) return;
    if (leader.state.outcome.valid() && controlLoad(leader.state.pending) > 0)
      await this.owner?.killJob(leader.job, sig);
  }

  async execute() {
    this.stopped.addEventListener("abort", this.stop, { once: true });
    this.disposeSignal.addEventListener("abort", this.dispose, { once: true });
    try {
      const exit = await this.run();
      if (this.runtime.disposed) await this.disposed();
      if (this.ioFailure) throw this.ioFailure.error;
      return { exit, stdout: this.stdout.result(), stderr: this.stderr.result() };
    } finally {
      this.settled = true;
      this.leader.resolve(undefined);
      this.stopped.removeEventListener("abort", this.stop);
      this.disposeSignal.removeEventListener("abort", this.dispose);
      // Nothing here reaches the root any more: no stop, wake or output drain.
      if (this.root && !this.terminalLease) releaseCommandRoot(this.root);
      this.terminalLease = undefined;
      this.activeLeader = undefined;
      this.root = undefined;
    }
  }

  private async disposed(): Promise<never> {
    await this.runtime.dispose();
    throw new Error("Runtime was disposed while running a command");
  }

  private async run(): Promise<ProcessExit | null> {
    if (this.runtime.disposed) return this.disposed();
    if (this.stopped.aborted) return null;
    if (isRuntimeTerminal(this.options.terminal)) {
      return this.runOnHostTerminal();
    }
    const channel = commandOwners.get(this.runtime);
    if (!channel) throw new Error("Runtime has no command owner");
    const owner = await Promise.race([channel(), this.abortSetup.promise]);
    if (this.runtime.disposed) return this.disposed();
    if (!owner || this.stopped.aborted) return null;
    await Promise.race([owner.broker.ready(), this.abortSetup.promise]);
    if (this.runtime.disposed) return this.disposed();
    if (this.stopped.aborted) return null;
    return this.runInRoot(owner);
  }

  private isCancelledSpawn(error: unknown): boolean {
    return (
      error instanceof ProcessError && error.errno === ProcessErrno.CANCELED && this.stopped.aborted
    );
  }

  private async runOnHostTerminal(): Promise<ProcessExit | null> {
    const handle = lookupRuntimeTerminal(this.options.terminal);
    if (!handle || handle.runtime !== this.runtime)
      throw new TypeError("Terminal belongs to another runtime");
    if (handle.isClosed()) throw new Error("Terminal is closed");
    const leasePromise = handle.acquireLease() as Promise<HostTerminalSpawnLease>;
    const lease = await Promise.race([leasePromise, this.abortSetup.promise]);
    if (this.runtime.disposed || !lease || this.stopped.aborted) {
      if (lease) {
        lease.release();
      } else {
        void leasePromise.then(
          (late) => late.release(),
          () => {},
        );
      }
      if (this.runtime.disposed) return this.disposed();
      return null;
    }
    this.terminalLease = lease;
    this.owner = lease.broker;
    this.root = lease.root;
    let leader: Leader | undefined;
    try {
      try {
        if (!this.stopped.aborted) leader = await this.spawn(lease.broker, lease.root, lease);
      } catch (error) {
        if (this.runtime.disposed) return this.disposed();
        if (!this.isCancelledSpawn(error)) throw error;
      } finally {
        try {
          this.descriptors.dispose();
        } catch (error) {
          this.failIO(error);
        }
        this.activeLeader = leader;
        this.leader.resolve(leader);
      }
      if (!leader) return null;
      if (this.stopped.aborted || this.ioFailure || this.jobStopped) this.stop();
      const result = await this.joinJob(lease.broker, lease.root, leader);
      if (this.runtime.disposed) return this.disposed();
      await this.input?.stop();
      await this.rejectIfFaulted(lease.broker);
      return result;
    } finally {
      try {
        await this.input?.stop();
      } finally {
        lease.release();
      }
    }
  }

  private async runInRoot({ broker: owner, identity }: CommandOwner): Promise<ProcessExit | null> {
    const transport = createWorkerProcessTransport({
      identity: this.runtime.identities.buffer,
      foreground: false,
    });
    const root = {
      ...transport,
      commandTransfer: allocateSharedControl(commandTransferBytes(transport.directory)),
    };
    const filesystem = identity();
    this.owner = owner;
    this.root = root;
    let adopted = false;
    let leader: Leader | undefined;
    try {
      await owner.adoptCommandRoot(
        root,
        {
          filesystem,
          memory: [],
          tryOutput: (fd, bytes) => this.deliver(fd, bytes),
          stop: () => this.input?.stop(),
        },
        this.options.programs ?? CommandPrograms.BYTE_BACKED,
      );
      adopted = true;
      if (this.runtime.disposed) return this.disposed();
      // The source descriptors stay open until the owner's reply: they back the request.
      if (!this.stopped.aborted) leader = await this.spawn(owner, root);
    } catch (error) {
      if (this.runtime.disposed) return this.disposed();
      if (!adopted) {
        this.runtime.filesystem.revoke(filesystem);
        this.runtime.filesystem.reap(filesystem);
        // The kernel's release of the reaped pid fences any attachment the adoption made.
        owner.commandRootFailed(root.pid, filesystem);
        throw error;
      }
      if (!this.isCancelledSpawn(error)) {
        // The adopted root holds registrations, so a failure before or after the leader still
        // stops, joins and retires it; the command reports the failure once that has settled.
        this.failIO(error);
      }
    } finally {
      try {
        this.descriptors.dispose();
      } catch (error) {
        this.failIO(error);
      }
      this.leader.resolve(leader);
    }
    if (this.stopped.aborted || this.ioFailure) this.stop();
    try {
      const result = await this.join(owner, root, leader);
      if (this.runtime.disposed) return this.disposed();
      await this.input?.stop();
      await owner.retireCommandRoot(root);
      // A result is reported only if the owner had not faulted before it was final.
      await this.rejectIfFaulted(owner);
      return result;
    } catch (error) {
      if (this.runtime.disposed) return this.disposed();
      owner.stopCommandRoot(root);
      throw error;
    } finally {
      await this.input?.stop();
    }
  }

  private async spawn(
    owner: BrowserProcessBroker,
    root: WorkerProcessTransport,
    terminalLease?: HostTerminalSpawnLease,
  ): Promise<Leader> {
    let writer: PipeEndpoint | undefined;
    // The spawn itself is an owner request; the client's notices still travel as messages.
    const post = (message: WorkerProcessMessage) => {
      void owner.runtimeMessage(message, root.pid).catch((error) => this.failIO(error));
    };
    const pipes = owner.commandPipeHost(root);
    const stdin = this.options.stdin;
    let pid: number;
    try {
      if (stdin !== undefined && stdin !== "closed") {
        const [reader, input] = pipes.createPipe();
        writer = input;
        this.descriptors.openAt(0, reader, READ | POLL | FD_FILESTAT_GET, 0n);
      }
      let hostTerminalSlave: Stream | undefined;
      if (terminalLease) hostTerminalSlave = this.openHostTerminalSlave(stdin);
      else this.openTerminals(stdin);
      const baseCodec = createRuntimeTerminalCodec({
        descriptors: this.descriptors,
        fallback: pipes.codec(),
      });
      const codec =
        terminalLease && hostTerminalSlave
          ? createHostTerminalCodec(baseCodec, hostTerminalSlave, terminalLease)
          : baseCodec;
      const request = {
        executable: this.executable,
        argv: [this.executable].concat(this.options.args ?? []),
        env: { ...this.options.env },
        cwd: this.options.cwd ?? "/",
        job: -1,
        jobLifetime: JobLifetime.CALLER_FATAL,
        ...(terminalLease
          ? {
              setsid: true,
              hostTerminalMaster: terminalLease.masterEndpointId,
              hostPrograms: this.options.programs ?? CommandPrograms.BYTE_BACKED,
            }
          : {}),
        fds: this.descriptors.inheritable().map((fd) => ({ parent: fd, child: fd })),
      };
      // The page is the command image's producer: it publishes on the image's own lane and
      // waits on its directory, as a guest does. No message carries the spawn.
      pid = await owner.commandSpawn(root, (processOwner) => {
        const client = new WorkerProcessClient({
          transport: root,
          descriptors: this.descriptors,
          codec,
          postMessage: post,
          processOwner,
          // The command image is its process's main image.
          signalClaim: SignalClaim.MAIN,
        });
        return publishHostSpawn(client, root.pid, request, this.stopped);
      });
    } catch (error) {
      writer?.close();
      throw error;
    }
    if (writer && stdin !== undefined && stdin !== "closed")
      this.input = new CommandInput(writer, stdin, this.failIO);
    const state = findDirectoryProcess(root, pid);
    if (!state) throw new Error("Command leader was not published");
    return { job: state.job, state: directoryJob(root.directory, state.jobSlot, state.job) };
  }

  private openHostTerminalSlave(stdin: CommandOptions["stdin"]): Stream | undefined {
    const fds: (0 | 1 | 2)[] = [];
    if (stdin === undefined) fds.push(0);
    if (this.options.stdout !== "closed") fds.push(1);
    if (this.options.stderr !== "closed") fds.push(2);
    if (fds.length === 0) return undefined;
    const slave: Stream = {
      kind: NodeKinds.TERMINAL,
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: true, writable: true, hangup: false }),
    };
    const first = fds[0]!;
    this.descriptors.openAt(first, slave, RIGHTS_TTY, 0n);
    for (let i = 1; i < fds.length; i++) {
      this.descriptors.dupTo(first, fds[i]!, false);
    }
    return slave;
  }

  private openTerminals(stdin: CommandOptions["stdin"]): void {
    for (const fd of [0, 1, 2] as const) {
      if (
        (fd === 0 && stdin !== undefined) ||
        (fd === 1 && this.options.stdout === "closed") ||
        (fd === 2 && this.options.stderr === "closed")
      )
        continue;
      this.descriptors.openAt(
        fd,
        this.hostStdio(fd),
        (fd === 0 ? READ : WRITE) | POLL | FD_FILESTAT_GET,
        0n,
      );
    }
  }

  /** Captured stdio is a pipe, as on Unix, unless the caller asked for a terminal. */
  private hostStdio(fd: 0 | 1 | 2): Stream {
    const stream: Stream = {
      kind: this.options.terminal ? "terminal" : "pipe",
      read: () => 0,
      write: () => 0,
      readiness: () => ({ readable: fd === 0, writable: fd !== 0, hangup: fd === 0 }),
    };
    return this.options.terminal ? stream : hostPipeDestination(fd, stream);
  }

  private deliver(fd: 1 | 2, bytes: Uint8Array): number {
    if (this.outputBatch === 0) {
      this.outputTask ??= yieldTask().then(() => {
        this.outputTask = undefined;
        this.outputBatch = OUTPUT_BATCH;
        if (this.settled || !this.root || this.runtime.disposed) return;
        this.owner?.outputDrained(this.root.pid);
        wakeWorkerProcess(this.root);
      });
      return 0;
    }
    this.outputBatch--;
    if (this.settled) return bytes.length;
    try {
      (fd === 1 ? this.stdout : this.stderr).append(bytes);
    } catch (error) {
      this.failIO(error);
    }
    return bytes.length;
  }

  /** Reads the leader's outcome once it has one, stopping the rest of its tree when asked to. */
  private leaderExit(leader: Leader): ProcessExit | null {
    const exit = readOutcome(leader.state.outcome);
    if (exit && this.options.onLeaderExit === CommandLeaderExit.STOP) this.stop();
    return exit;
  }

  /**
   * A process-owner fault tears the process layer down under the command. The page latches it
   * and wakes the command's directory at once; the command rejects once teardown has settled.
   */
  private async rejectIfFaulted(owner: BrowserProcessBroker): Promise<void> {
    const fault = owner.processFault();
    if (!fault) return;
    await owner.processFaultSettled();
    throw fault.error;
  }

  private async joinJob(
    owner: BrowserProcessBroker,
    root: WorkerProcessTransport,
    leader: Leader,
  ): Promise<ProcessExit | null> {
    const wake = workerProcessState(root).wake;
    let exit: ProcessExit | null = null;
    for (;;) {
      const expected = Atomics.load(wake, 0);
      if (this.runtime.disposed) return this.disposed();
      await this.rejectIfFaulted(owner);
      if (this.stopped.aborted || this.ioFailure) this.stopInput();
      if (!exit) exit = this.leaderExit(leader);
      if (owner.checkCommandJobCleanup(root, leader.job, exit !== null, this.jobStopped)) {
        if (exit) return exit;
        throw new Error("Command leader retired without an outcome");
      }
      await atomicsWaitAsync(wake, 0, expected).value;
    }
  }

  private async join(owner: BrowserProcessBroker, root: WorkerProcessTransport, leader?: Leader) {
    const wake = workerProcessState(root).wake;
    let exit: ProcessExit | null = null;
    for (;;) {
      const expected = Atomics.load(wake, 0);
      if (this.runtime.disposed) return this.disposed();
      await this.rejectIfFaulted(owner);
      if (this.stopped.aborted || this.ioFailure) this.stopInput();
      if (leader && !exit) exit = this.leaderExit(leader);
      if (owner.checkCommandCleanup(root, !leader || exit !== null)) {
        if (!leader || exit) return exit;
        throw new Error("Command leader retired without an outcome");
      }
      await atomicsWaitAsync(wake, 0, expected).value;
    }
  }
}

export function runCommand(
  runtime: Runtime,
  executable: string,
  options: CommandOptions,
  stopped: AbortSignal,
) {
  const command = new Command(runtime, executable, options, stopped);
  return {
    result: command.execute(),
    signal: (signal: ProcessSignal) => command.signal(signal),
  };
}
