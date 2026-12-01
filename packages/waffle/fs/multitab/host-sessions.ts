import { PersistentBackend } from "../persistent.js";
import { rootedBinding, rootedPath } from "../rooted.js";
import { FilesystemError, errno as errorToErrno, pack } from "../protocol.js";
import { parseOptionalMaxBytes } from "../read-file.js";
import { WatchService } from "../watch/watch-service.js";
import type { HeldWatchBatch } from "../watch/watch-subscriptions.js";
import {
  DEFAULT_PEER_BYTES,
  DEFAULT_PEER_FRAMES,
  MAX_CONCURRENT_DOWNLOADS_PER_PEER,
  MAX_CONCURRENT_UPLOADS_PER_PEER,
  MAX_FRAME_BYTES,
  MAX_STAGED_DOWNLOAD_BYTES,
  MAX_STAGED_UPLOAD_BYTES,
  MIN_PEER_BYTES,
  MIN_PEER_FRAMES,
  SETTLEMENT_BATCH_SIZE,
  describeReason,
  formatTerm,
  isPeerMessage,
  peerAliveLockName,
  peerChannelName,
  unsharedBytes,
  type BroadcastChannelLike,
  type HostHealthState,
  type PeerCreditLimit,
  type PeerMessage,
  type WirePinnedHandle,
} from "./protocol.js";
import {
  LEASE_LAPSED,
  type LeaseRenewalBudget,
  watchLockRelease,
  type HostPeerSession,
  type PeerFileRead,
  type PeerCreditSlot,
} from "./types.js";
import { MultiTabHostLocal } from "./host-local.js";

export abstract class MultiTabHostSessions extends MultiTabHostLocal {
  // ---------------------------------------------------------------------------
  // Host-Side Peer Management, Credits, & RPC Execution
  // ---------------------------------------------------------------------------

  protected slotCreditLimit(slot: PeerCreditSlot): PeerCreditLimit {
    return {
      frames: Math.max(0, slot.reservedFrames - slot.retiredInFlightFrames),
      bytes: Math.max(0, slot.reservedBytes - slot.retiredInFlightBytes),
    };
  }

  protected sendPeerFrame(
    peerId: string,
    channel: BroadcastChannelLike,
    message: PeerMessage,
  ): boolean {
    if (this.hooks.onPeerSend?.(peerId, message) === false) return true;
    try {
      channel.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  protected handleHostAttachRequest(peerId: string, sessionId: string): void {
    const termStr = formatTerm(this.hostTerm);
    const existing = this.hostPeers.get(peerId);

    // Idempotent retry for exact same active sessionId!
    if (existing && !existing.revoked && existing.sessionId === sessionId) {
      existing.lastActivityAt = Date.now();
      const slot = this.hostCreditSlots.get(peerId);
      if (!slot || slot.deferredAttach?.sessionId === sessionId) return;
      this.sendPeerFrame(peerId, existing.channel, {
        kind: "attached",
        hostTerm: termStr,
        sessionId,
        creditLimit: this.slotCreditLimit(slot),
      });
      return;
    }

    // Revoke any previous session synchronously (moving activeInFlight -> retiredInFlight)!
    if (existing) {
      this.revokeHostPeerSessionForReset(existing);
    }

    let slot = this.hostCreditSlots.get(peerId);
    const channel = this.createChannel(peerChannelName(this.scope, this.hostTerm, peerId));

    if (!slot) {
      // Brand-new peer: must be able to grant at least (MIN_PEER_FRAMES, MIN_PEER_BYTES)
      if (
        this.hostAvailableFrames < MIN_PEER_FRAMES ||
        this.hostAvailableWireBytes < MIN_PEER_BYTES
      ) {
        this.sendPeerFrame(peerId, channel, {
          kind: "attach-rejected",
          hostTerm: termStr,
          sessionId,
          errno: 6,
          message: "host peer capacity exhausted",
        });
        channel.close();
        return;
      }
      const frames = Math.min(DEFAULT_PEER_FRAMES, this.hostAvailableFrames);
      const bytes = Math.min(DEFAULT_PEER_BYTES, this.hostAvailableWireBytes);
      this.hostAvailableFrames -= frames;
      this.hostAvailableWireBytes -= bytes;
      slot = {
        peerId,
        reservedFrames: frames,
        reservedBytes: bytes,
        activeInFlightFrames: 0,
        activeInFlightBytes: 0,
        retiredInFlightFrames: 0,
        retiredInFlightBytes: 0,
        pendingDetach: false,
      };
      this.hostCreditSlots.set(peerId, slot);
    } else if (slot.pendingDetach) {
      // Reattach while pendingDetach === true (§4.2)!
      const limit = this.slotCreditLimit(slot);
      const needFrames = Math.max(0, MIN_PEER_FRAMES - limit.frames);
      const needBytes = Math.max(0, MIN_PEER_BYTES - limit.bytes);
      if (this.hostAvailableFrames >= needFrames && this.hostAvailableWireBytes >= needBytes) {
        slot.pendingDetach = false;
        this.hostAvailableFrames -= needFrames;
        this.hostAvailableWireBytes -= needBytes;
        slot.reservedFrames += needFrames;
        slot.reservedBytes += needBytes;
      } else if (slot.reservedFrames >= MIN_PEER_FRAMES && slot.reservedBytes >= MIN_PEER_BYTES) {
        slot.pendingDetach = false;
        slot.deferredAttach = { sessionId, hostTerm: this.hostTerm };
      } else {
        // Leave pendingDetach = true so S1's bytes return to global pool on settlement!
        this.sendPeerFrame(peerId, channel, {
          kind: "attach-rejected",
          hostTerm: termStr,
          sessionId,
          errno: 6,
          message: "host peer capacity exhausted",
        });
        channel.close();
        return;
      }
    } else {
      // Session reset while !pendingDetach: keep reserved* pinned; defer if temporarily below minimum!
      const limit = this.slotCreditLimit(slot);
      if (limit.frames < MIN_PEER_FRAMES || limit.bytes < MIN_PEER_BYTES) {
        slot.deferredAttach = { sessionId, hostTerm: this.hostTerm };
      }
    }

    const session: HostPeerSession = {
      peerId,
      sessionId,
      hostTerm: this.hostTerm,
      ownerId: this.nextHostPeerOwner++,
      channel,
      pins: new Map(),
      activeReqs: new Set(),
      uploads: new Map(),
      downloads: new Map(),
      heldWatches: new Map(),
      watchIds: new Set(),
      pendingSettledUnpins: [],
      pendingSettledWatchAcks: [],
      pendingSettledWatchCloses: [],
      pendingSettledUploadAborts: [],
      latestWakeSeq: 0,
      wakeDirty: false,
      lastActivityAt: Date.now(),
      peerAliveAbort: new AbortController(),
      revoked: false,
    };

    this.hostPeers.set(peerId, session);

    channel.onmessage = (event) => {
      if (!isPeerMessage(event.data)) return;
      this.onHostReceivePeerMessage(session, event.data);
    };
    channel.onmessageerror = () => {
      this.detachHostPeer(peerId);
    };

    watchLockRelease(
      this.locks,
      peerAliveLockName(this.scope, peerId),
      session.peerAliveAbort.signal,
      () => {
        if (this.hostPeers.get(peerId) === session) {
          this.detachHostPeer(peerId);
        }
      },
    );

    if (!slot.deferredAttach) {
      this.sendPeerFrame(peerId, channel, {
        kind: "attached",
        hostTerm: termStr,
        sessionId,
        creditLimit: this.slotCreditLimit(slot),
      });
    }
  }

  protected revokeHostPeerSessionForReset(session: HostPeerSession): void {
    session.revoked = true;
    session.peerAliveAbort.abort();
    if (session.settledFlushTimer) {
      clearTimeout(session.settledFlushTimer);
      session.settledFlushTimer = undefined;
    }
    const slot = this.hostCreditSlots.get(session.peerId);
    if (slot) {
      slot.retiredInFlightFrames += slot.activeInFlightFrames;
      slot.retiredInFlightBytes += slot.activeInFlightBytes;
      slot.activeInFlightFrames = 0;
      slot.activeInFlightBytes = 0;
      slot.deferredAttach = undefined;
    }
    this.reclaimHostPeerSessionResources(session);
    session.channel.close();
  }

  protected detachHostPeer(peerId: string): void {
    const session = this.hostPeers.get(peerId);
    if (session) {
      this.hostPeers.delete(peerId);
      session.revoked = true;
      session.peerAliveAbort.abort();
      if (session.settledFlushTimer) {
        clearTimeout(session.settledFlushTimer);
        session.settledFlushTimer = undefined;
      }
      this.reclaimHostPeerSessionResources(session);
      session.channel.close();
    }
    const slot = this.hostCreditSlots.get(peerId);
    if (!slot) return;
    slot.retiredInFlightFrames += slot.activeInFlightFrames;
    slot.retiredInFlightBytes += slot.activeInFlightBytes;
    slot.activeInFlightFrames = 0;
    slot.activeInFlightBytes = 0;
    slot.pendingDetach = true;
    slot.deferredAttach = undefined;

    const availFrames = Math.max(0, slot.reservedFrames - slot.retiredInFlightFrames);
    const availBytes = Math.max(0, slot.reservedBytes - slot.retiredInFlightBytes);
    slot.reservedFrames -= availFrames;
    slot.reservedBytes -= availBytes;
    this.hostAvailableFrames += availFrames;
    this.hostAvailableWireBytes += availBytes;

    if (
      slot.reservedFrames === 0 &&
      slot.reservedBytes === 0 &&
      slot.retiredInFlightFrames === 0 &&
      slot.retiredInFlightBytes === 0
    ) {
      this.hostCreditSlots.delete(peerId);
    }
  }

  protected closeAllHostPeerSessions(): void {
    for (const peerId of Array.from(this.hostPeers.keys())) {
      this.detachHostPeer(peerId);
    }
  }

  protected reclaimHostPeerSessionResources(session: HostPeerSession): void {
    for (const [, handle] of session.pins) {
      this.persistent?.release(handle);
    }
    session.pins.clear();

    for (const upload of session.uploads.values()) {
      this.hostUsedUploadBytes = Math.max(0, this.hostUsedUploadBytes - upload.totalBytes);
    }
    session.uploads.clear();

    for (const dl of session.downloads.values()) {
      this.hostUsedDownloadBytes = Math.max(0, this.hostUsedDownloadBytes - dl.reservedBytes);
    }
    session.downloads.clear();

    for (const { held } of session.heldWatches.values()) {
      held.rollback();
    }
    session.heldWatches.clear();

    if (session.watchIds.size) {
      this.watchService?.closeOwner(session.ownerId);
      session.watchIds.clear();
    }
  }

  protected settleHostInFlightCredit(
    session: HostPeerSession,
    frames: number,
    bytes: number,
  ): void {
    const slot = this.hostCreditSlots.get(session.peerId);
    if (!slot) return;
    if (session.revoked) {
      slot.retiredInFlightFrames = Math.max(0, slot.retiredInFlightFrames - frames);
      slot.retiredInFlightBytes = Math.max(0, slot.retiredInFlightBytes - bytes);
      if (slot.pendingDetach) {
        slot.reservedFrames = Math.max(0, slot.reservedFrames - frames);
        slot.reservedBytes = Math.max(0, slot.reservedBytes - bytes);
        this.hostAvailableFrames += frames;
        this.hostAvailableWireBytes += bytes;
        if (
          slot.reservedFrames === 0 &&
          slot.reservedBytes === 0 &&
          slot.activeInFlightFrames === 0 &&
          slot.retiredInFlightFrames === 0
        ) {
          this.hostCreditSlots.delete(session.peerId);
        }
        return;
      }
      const active = this.hostPeers.get(session.peerId);
      if (!active || active.revoked) return;
      const limit = this.slotCreditLimit(slot);
      if (slot.deferredAttach && slot.deferredAttach.sessionId === active.sessionId) {
        if (limit.frames >= MIN_PEER_FRAMES && limit.bytes >= MIN_PEER_BYTES) {
          slot.deferredAttach = undefined;
          this.sendPeerFrame(active.peerId, active.channel, {
            kind: "attached",
            hostTerm: formatTerm(active.hostTerm),
            sessionId: active.sessionId,
            creditLimit: limit,
          });
        }
      } else {
        this.sendPeerFrame(active.peerId, active.channel, {
          kind: "credit-limit",
          hostTerm: formatTerm(active.hostTerm),
          sessionId: active.sessionId,
          creditLimit: limit,
        });
      }
      return;
    }
    slot.activeInFlightFrames = Math.max(0, slot.activeInFlightFrames - frames);
    slot.activeInFlightBytes = Math.max(0, slot.activeInFlightBytes - bytes);
  }

  protected hostHealthState(): HostHealthState {
    if (this.terminalFailure || this.phase === "failed" || this.persistent?.isTerminallyFailed())
      return "failed";
    if (this.steppingDown || this.disposing || this.phase === "retiring") return "draining";
    return "ready";
  }

  protected onHostReceivePeerMessage(session: HostPeerSession, msg: PeerMessage): void {
    if (session.revoked) return;
    if (msg.sessionId !== session.sessionId || msg.hostTerm !== formatTerm(session.hostTerm))
      return;
    session.lastActivityAt = Date.now();

    switch (msg.kind) {
      case "detach":
        this.detachHostPeer(session.peerId);
        return;

      case "unpin":
        this.hostProcessUnpin(session, msg.pinToken);
        return;

      case "watch-ack":
        this.hostProcessWatchAck(session, msg.ackId, msg.accepted);
        return;

      case "watch-close":
        this.hostProcessWatchClose(session, msg.hostWatchId);
        return;

      case "watch-wake-ack":
        if (session.wakeInFlightSeq !== undefined && msg.wakeSeq >= session.wakeInFlightSeq) {
          session.wakeInFlightSeq = undefined;
          if (session.wakeDirty) this.scheduleHostWatchWake(session);
        }
        return;

      case "ping": {
        // Reconcile watch-wake acks
        if (
          session.wakeInFlightSeq !== undefined &&
          msg.latestAckedWakeSeq >= session.wakeInFlightSeq
        ) {
          session.wakeInFlightSeq = undefined;
          if (session.wakeDirty) this.scheduleHostWatchWake(session);
        }
        // Idempotently process piggybacked pending settlements & confirm in pong
        const settledUnpins: number[] = [];
        const settledWatchAcks: number[] = [];
        const settledWatchCloses: number[] = [];
        const settledUploadAborts: string[] = [];
        for (const token of msg.pendingUnpins ?? []) {
          this.hostProcessUnpin(session, token, false);
          settledUnpins.push(token);
        }
        for (const [ackId, accepted] of msg.pendingWatchAcks ?? []) {
          this.hostProcessWatchAck(session, ackId, accepted, false);
          settledWatchAcks.push(ackId);
        }
        for (const watchId of msg.pendingWatchCloses ?? []) {
          this.hostProcessWatchClose(session, watchId, false);
          settledWatchCloses.push(watchId);
        }
        for (const uploadId of msg.pendingUploadAborts ?? []) {
          this.hostProcessUploadAbort(session, uploadId, false);
          settledUploadAborts.push(uploadId);
        }
        const slot = this.hostCreditSlots.get(session.peerId);
        const creditLimit = slot
          ? this.slotCreditLimit(slot)
          : { frames: MIN_PEER_FRAMES, bytes: MIN_PEER_BYTES };
        this.sendPeerFrame(session.peerId, session.channel, {
          kind: "pong",
          hostTerm: formatTerm(session.hostTerm),
          sessionId: session.sessionId,
          pingId: msg.pingId,
          activeReqIds: Array.from(session.activeReqs),
          latestWakeSeq: session.latestWakeSeq,
          ...(settledUnpins.length ? { settledUnpins } : {}),
          ...(settledWatchAcks.length ? { settledWatchAcks } : {}),
          ...(settledWatchCloses.length ? { settledWatchCloses } : {}),
          ...(settledUploadAborts.length ? { settledUploadAborts } : {}),
          creditLimit,
          hostState: this.hostHealthState(),
        });
        return;
      }

      case "chunk-put": {
        this.handleHostChunkPut(session, msg);
        return;
      }

      case "chunk-abort": {
        this.hostProcessUploadAbort(session, msg.uploadId, true);
        return;
      }

      case "chunk-get": {
        void this.handleHostChunkGet(session, msg);
        return;
      }

      case "req": {
        void this.handleHostPeerReq(session, msg);
        return;
      }
    }
  }

  protected hostProcessUnpin(session: HostPeerSession, pinToken: number, batch = true): void {
    const handle = session.pins.get(pinToken);
    if (handle !== undefined) {
      session.pins.delete(pinToken);
      this.persistent?.release(handle);
    }
    if (batch) {
      session.pendingSettledUnpins.push(pinToken);
      this.maybeScheduleHostSettledFlush(session);
    }
  }

  protected hostProcessWatchAck(
    session: HostPeerSession,
    ackId: number,
    accepted: boolean,
    batch = true,
  ): void {
    const entry = session.heldWatches.get(ackId);
    if (entry) {
      session.heldWatches.delete(ackId);
      if (accepted) {
        entry.held.release();
      } else {
        entry.held.rollback();
        // Wake re-arm on rollback (§8.3.3)!
        this.scheduleHostWatchWake(session);
      }
    }
    if (batch) {
      session.pendingSettledWatchAcks.push(ackId);
      this.maybeScheduleHostSettledFlush(session);
    }
  }

  protected hostProcessWatchClose(
    session: HostPeerSession,
    hostWatchId: number,
    batch = true,
  ): void {
    if (session.watchIds.delete(hostWatchId)) {
      this.watchService?.close(session.ownerId, hostWatchId);
      for (const [ackId, entry] of session.heldWatches) {
        if (entry.hostWatchId === hostWatchId)
          this.hostProcessWatchAck(session, ackId, true, false);
      }
    }
    if (batch) {
      session.pendingSettledWatchCloses.push(hostWatchId);
      this.maybeScheduleHostSettledFlush(session);
    }
  }

  protected hostProcessUploadAbort(session: HostPeerSession, uploadId: string, batch = true): void {
    this.discardHostStagedUpload(session, uploadId);
    if (batch) {
      session.pendingSettledUploadAborts.push(uploadId);
      this.maybeScheduleHostSettledFlush(session);
    }
  }

  protected maybeScheduleHostSettledFlush(session: HostPeerSession): void {
    const total =
      session.pendingSettledUnpins.length +
      session.pendingSettledWatchAcks.length +
      session.pendingSettledWatchCloses.length +
      session.pendingSettledUploadAborts.length;
    if (total >= SETTLEMENT_BATCH_SIZE) {
      this.flushHostSettled(session);
      return;
    }
    if (!session.settledFlushTimer) {
      session.settledFlushTimer = setTimeout(() => {
        session.settledFlushTimer = undefined;
        this.flushHostSettled(session);
      }, 0);
    }
  }

  protected flushHostSettled(session: HostPeerSession): void {
    if (session.settledFlushTimer) {
      clearTimeout(session.settledFlushTimer);
      session.settledFlushTimer = undefined;
    }
    if (session.revoked) return;
    if (
      !session.pendingSettledUnpins.length &&
      !session.pendingSettledWatchAcks.length &&
      !session.pendingSettledWatchCloses.length &&
      !session.pendingSettledUploadAborts.length
    )
      return;
    const unpins = session.pendingSettledUnpins.splice(0);
    const watchAcks = session.pendingSettledWatchAcks.splice(0);
    const watchCloses = session.pendingSettledWatchCloses.splice(0);
    const uploadAborts = session.pendingSettledUploadAborts.splice(0);
    this.sendPeerFrame(session.peerId, session.channel, {
      kind: "settled",
      hostTerm: formatTerm(session.hostTerm),
      sessionId: session.sessionId,
      ...(unpins.length ? { unpins } : {}),
      ...(watchAcks.length ? { watchAcks } : {}),
      ...(watchCloses.length ? { watchCloses } : {}),
      ...(uploadAborts.length ? { uploadAborts } : {}),
    });
  }

  protected scheduleHostWatchWake(session: HostPeerSession): void {
    if (session.revoked || !session.watchIds.size) return;
    if (session.wakeInFlightSeq !== undefined) {
      session.wakeDirty = true;
      return;
    }
    session.latestWakeSeq++;
    session.wakeInFlightSeq = session.latestWakeSeq;
    session.wakeDirty = false;
    this.sendPeerFrame(session.peerId, session.channel, {
      kind: "watch-wake",
      hostTerm: formatTerm(session.hostTerm),
      sessionId: session.sessionId,
      wakeSeq: session.latestWakeSeq,
    });
  }

  protected notifyAllPeerWatchers(): void {
    for (const session of this.hostPeers.values()) {
      if (!session.revoked && session.watchIds.size) {
        this.scheduleHostWatchWake(session);
      }
    }
  }

  protected handleHostChunkPut(
    session: HostPeerSession,
    msg: Extract<PeerMessage, { kind: "chunk-put" }>,
  ): void {
    const payloadBytes = msg.chunk.byteLength;
    const slot = this.hostCreditSlots.get(session.peerId);
    if (slot) {
      slot.activeInFlightFrames += 1;
      slot.activeInFlightBytes += payloadBytes;
    }
    session.activeReqs.add(msg.reqId);
    let ok = true;
    let errNo: number | undefined;
    let errMsg: string | undefined;
    let retry: true | undefined;

    try {
      const outcome = this.applyHostChunkPut(session, msg);
      ok = outcome.ok;
      errNo = outcome.errNo;
      errMsg = outcome.errMsg;
      retry = outcome.retry;
    } finally {
      session.activeReqs.delete(msg.reqId);
      this.settleHostInFlightCredit(session, 1, payloadBytes);
      if (!session.revoked) {
        this.sendPeerFrame(session.peerId, session.channel, {
          kind: "res",
          hostTerm: formatTerm(session.hostTerm),
          sessionId: session.sessionId,
          reqId: msg.reqId,
          ok,
          ...(retry ? { retry } : {}),
          ...(errNo !== undefined ? { errno: errNo, message: errMsg } : {}),
          creditFrames: 1,
          creditBytes: payloadBytes,
        });
      }
    }
  }

  protected discardHostStagedUpload(session: HostPeerSession, uploadId: string): void {
    const existing = session.uploads.get(uploadId);
    if (!existing) return;
    session.uploads.delete(uploadId);
    this.hostUsedUploadBytes = Math.max(0, this.hostUsedUploadBytes - existing.totalBytes);
  }

  protected applyHostChunkPut(
    session: HostPeerSession,
    msg: Extract<PeerMessage, { kind: "chunk-put" }>,
  ): { ok: boolean; errNo?: number; errMsg?: string; retry?: true } {
    if (this.terminalFailure || this.persistent?.isTerminallyFailed()) {
      this.discardHostStagedUpload(session, msg.uploadId);
      return { ok: false, errNo: 29, errMsg: "host terminally failed" };
    }
    if (this.steppingDown) {
      this.discardHostStagedUpload(session, msg.uploadId);
      return { ok: false, retry: true };
    }
    if (msg.totalBytes > MAX_STAGED_UPLOAD_BYTES || msg.totalBytes < 0) {
      this.discardHostStagedUpload(session, msg.uploadId);
      return { ok: false, errNo: 22, errMsg: "upload exceeds 32 MiB cap" };
    }
    let upload = session.uploads.get(msg.uploadId);
    if (!upload) {
      if (
        session.uploads.size >= MAX_CONCURRENT_UPLOADS_PER_PEER ||
        this.hostUsedUploadBytes + msg.totalBytes > MAX_STAGED_UPLOAD_BYTES
      ) {
        return { ok: false, errNo: 6, errMsg: "staged upload pool exhausted" };
      }
      this.hostUsedUploadBytes += msg.totalBytes;
      upload = {
        uploadId: msg.uploadId,
        totalBytes: msg.totalBytes,
        buffer: new Uint8Array(msg.totalBytes),
        receivedBytes: 0,
      };
      session.uploads.set(msg.uploadId, upload);
    }
    if (
      msg.totalBytes !== upload.totalBytes ||
      msg.offset !== upload.receivedBytes ||
      msg.offset + msg.chunk.byteLength > upload.totalBytes
    ) {
      this.discardHostStagedUpload(session, msg.uploadId);
      return { ok: false, errNo: 28, errMsg: "invalid upload chunk bounds" };
    }
    upload.buffer.set(msg.chunk, msg.offset);
    upload.receivedBytes += msg.chunk.byteLength;
    return { ok: true };
  }

  protected async ensureChunkGetLease(
    session: HostPeerSession,
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
    replyErr: (errno: number, message?: string) => void,
    publish?: () => void,
  ): Promise<boolean> {
    try {
      await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, publish ?? (() => {}));
      return true;
    } catch (error) {
      if (!session.revoked) replyErr(errorToErrno(error), describeReason(error));
      return false;
    }
  }

  protected async handleHostChunkGet(
    session: HostPeerSession,
    msg: Extract<PeerMessage, { kind: "chunk-get" }>,
  ): Promise<void> {
    const slot = this.hostCreditSlots.get(session.peerId);
    if (slot) {
      slot.activeInFlightFrames += 1;
    }
    session.activeReqs.add(msg.reqId);
    const admittedTerm = session.hostTerm;
    const budget: LeaseRenewalBudget = {};
    const reclaimDownload = () => {
      const existing = session.downloads.get(msg.downloadId);
      if (existing && session.downloads.delete(msg.downloadId)) {
        this.hostUsedDownloadBytes = Math.max(
          0,
          this.hostUsedDownloadBytes - existing.reservedBytes,
        );
      }
    };
    const replyErr = (errno: number, message?: string) => {
      reclaimDownload();
      if (session.revoked) return;
      this.sendPeerFrame(session.peerId, session.channel, {
        kind: "res",
        hostTerm: formatTerm(admittedTerm),
        sessionId: session.sessionId,
        reqId: msg.reqId,
        ok: false,
        errno,
        ...(message ? { message } : {}),
        creditFrames: 1,
        creditBytes: 0,
      });
    };
    try {
      if (!(await this.ensureChunkGetLease(session, admittedTerm, budget, replyErr))) return;

      this.enterHostAdmitted();
      try {
        await this.serveHostChunkGet(session, msg, admittedTerm, budget, reclaimDownload, replyErr);
      } finally {
        this.leaveHostAdmitted();
      }
    } finally {
      session.activeReqs.delete(msg.reqId);
      this.settleHostInFlightCredit(session, 1, 0);
    }
  }

  protected async serveHostChunkGet(
    session: HostPeerSession,
    msg: Extract<PeerMessage, { kind: "chunk-get" }>,
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
    reclaimDownload: () => void,
    replyErr: (errno: number, message?: string) => void,
  ): Promise<void> {
    const dl = session.downloads.get(msg.downloadId);
    if (!dl) {
      replyErr(11);
      return;
    }
    if (msg.offset < 0 || msg.offset >= dl.bytes.byteLength || msg.length <= 0) {
      replyErr(28);
      return;
    }
    const end = Math.min(dl.bytes.byteLength, msg.offset + Math.min(msg.length, MAX_FRAME_BYTES));
    const slice = unsharedBytes(dl.bytes.subarray(msg.offset, end));
    const isFinalChunk = end >= dl.bytes.byteLength;
    await this.hooks.beforeHostReplyPublish?.("chunk-get", msg.reqId);
    // Revalidate lease, term, and terminal state synchronously in the same turn as publication!
    await this.ensureChunkGetLease(session, admittedTerm, budget, replyErr, () => {
      this.publishChunkGetFrame(
        session,
        msg.reqId,
        admittedTerm,
        slice,
        isFinalChunk,
        reclaimDownload,
      );
    });
  }

  protected publishChunkGetFrame(
    session: HostPeerSession,
    reqId: number,
    admittedTerm: bigint,
    slice: Uint8Array,
    isFinalChunk: boolean,
    reclaimDownload: () => void,
  ): void {
    if (isFinalChunk) reclaimDownload();
    this.sendPeerFrame(session.peerId, session.channel, {
      kind: "res",
      hostTerm: formatTerm(admittedTerm),
      sessionId: session.sessionId,
      reqId,
      ok: true,
      data: slice,
      binary: true,
      creditFrames: 1,
      creditBytes: 0,
    });
  }

  protected async handleHostPeerReq(
    session: HostPeerSession,
    msg: Extract<PeerMessage, { kind: "req" }>,
  ): Promise<void> {
    const payloadBytes = msg.data?.byteLength ?? 0;
    const slot = this.hostCreditSlots.get(session.peerId);
    if (slot) {
      slot.activeInFlightFrames += 1;
      slot.activeInFlightBytes += payloadBytes;
    }
    session.activeReqs.add(msg.reqId);
    const admittedTerm = session.hostTerm;

    const reply = (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => {
      if (session.revoked) return false;
      return this.sendPeerFrame(session.peerId, session.channel, {
        kind: "res",
        hostTerm: formatTerm(admittedTerm),
        sessionId: session.sessionId,
        reqId: msg.reqId,
        ...partial,
        creditFrames: 1,
        creditBytes: payloadBytes,
      });
    };

    try {
      // Terminal failure gate FIRST!
      if (this.terminalFailure || this.persistent?.isTerminallyFailed()) {
        reply({ ok: false, errno: 29, message: "host storage terminally failed" });
        return;
      }
      if (this.ownershipLost || this.role !== "host" || this.hostTerm !== admittedTerm) {
        reply({ ok: false, errno: 11, message: "host term ended" });
        return;
      }

      // Stepping-down gate: side-effect-free { retry: true } for non-watchRead ops (allowed even if lease expired!).
      if (this.steppingDown && msg.op !== "watchRead") {
        reply({ ok: false, retry: true });
        return;
      }

      const budget: LeaseRenewalBudget = {};
      // Lease check at admission: renew a lapsed lease within the call's budget instead of failing.
      while (!this.hostReadyForPeer(session, admittedTerm)) {
        await this.renewLapsedLease(admittedTerm, () => session.revoked, budget);
        if (session.revoked) return;
        if (this.terminalFailure || this.persistent?.isTerminallyFailed()) {
          reply({ ok: false, errno: 29, message: "host storage terminally failed" });
          return;
        }
        if (this.steppingDown && msg.op !== "watchRead") {
          reply({ ok: false, retry: true });
          return;
        }
      }

      this.enterHostAdmitted();
      try {
        await this.executePeerRpcOnHost(session, admittedTerm, msg, reply, budget);
      } finally {
        this.leaveHostAdmitted();
      }
    } catch (error) {
      if (!session.revoked) {
        reply({
          ok: false,
          errno: errorToErrno(error),
          message: describeReason(error),
        });
      }
    } finally {
      if (msg.uploadId) this.discardHostStagedUpload(session, msg.uploadId);
      session.activeReqs.delete(msg.reqId);
      this.settleHostInFlightCredit(session, 1, payloadBytes);
    }
  }

  /**
   * Checks Host authority for a Peer request, sampling the lease once so a lapse is renewed
   * within the call's budget instead of failing with ECANCELED.
   */
  protected hostReadyForPeer(session: HostPeerSession, admittedTerm: bigint): boolean {
    if (session.revoked) throw new FilesystemError(11, "peer session revoked");
    if (this.terminalFailure || this.persistent?.isTerminallyFailed()) {
      throw new FilesystemError(29, "host storage terminally failed");
    }
    if (
      this.ownershipLost ||
      this.role !== "host" ||
      this.hostTerm !== admittedTerm ||
      !this.persistent
    ) {
      throw new FilesystemError(11, "host term ended");
    }
    if (this.isLeaseValid()) return true;
    if (this.lapseIsRenewable(admittedTerm)) return false;
    throw new FilesystemError(11, "host lease invalid");
  }

  protected assertPeerAttempt(session: HostPeerSession, admittedTerm: bigint): void {
    if (!this.hostReadyForPeer(session, admittedTerm)) throw LEASE_LAPSED;
  }

  protected peerAttemptStale(session: HostPeerSession, admittedTerm: bigint): boolean {
    if (session.revoked || this.hostTerm !== admittedTerm) return true;
    return !this.isLeaseValid() && !this.leaseOnlyLapsed(admittedTerm);
  }

  protected async ensurePeerLease(
    session: HostPeerSession,
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {});
  }

  /** Verify lease/term authority and invoke `publish` synchronously in the same turn. */
  protected async ensurePeerLeaseAndPublish(
    session: HostPeerSession,
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
    publish: () => void,
  ): Promise<void> {
    const cancelled = () => session.revoked;
    while (!this.hostReadyForPeer(session, admittedTerm)) {
      await this.renewLapsedLease(admittedTerm, cancelled, budget);
    }
    publish();
  }

  protected async retryPeerAfterLeaseRenewal<T>(
    session: HostPeerSession,
    admittedTerm: bigint,
    budget: LeaseRenewalBudget,
    attempt: () => Promise<T>,
  ): Promise<T> {
    const cancelled = () => session.revoked;
    for (;;) {
      try {
        return await attempt();
      } catch (error) {
        if (error !== LEASE_LAPSED) throw error;
      }
      await this.renewLapsedLease(admittedTerm, cancelled, budget);
    }
  }

  protected async executePeerRpcOnHost(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => boolean,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    if (msg.op === "__rebind") {
      await this.handleHostPeerRebind(session, admittedTerm, msg, reply, budget);
      return;
    }
    if (msg.op === "watchOpen") {
      await this.handleHostPeerWatchOpen(session, admittedTerm, msg, reply, budget);
      return;
    }
    if (msg.op === "watchRead") {
      await this.handleHostPeerWatchRead(session, admittedTerm, msg, reply, budget);
      return;
    }

    const { data, reservedUploadBytes } = this.consumeHostStagedUpload(session, msg);
    try {
      if (msg.op === "readFile" || msg.op === "rootedReadFile") {
        const target: PeerFileRead =
          msg.op === "readFile"
            ? {
                operation: msg.op,
                path: msg.args[0] as string,
                maxBytes: parseOptionalMaxBytes(msg.args[1]),
              }
            : {
                operation: msg.op,
                binding: rootedBinding(msg.args[0]),
                path: rootedPath(msg.args[1], true),
                follow: msg.args[2] !== false,
              };
        await this.handleHostPeerReadFile(session, admittedTerm, target, msg.reqId, reply, budget);
        return;
      }
      if (msg.op === "readdir" || msg.op === "lookup" || msg.op === "listFiles") {
        await this.handleHostPeerBoundedWireRead(
          session,
          admittedTerm,
          msg.op,
          msg.args,
          msg.reqId,
          reply,
          budget,
        );
        return;
      }
      if (msg.op === "readdirPage") {
        await this.handleHostPeerReaddirPage(session, admittedTerm, msg, reply, budget);
        return;
      }
      if (msg.op === "flush" || msg.op === "sync") {
        await this.handleHostPeerFlush(session, admittedTerm, msg, reply, budget);
        return;
      }
      if (msg.op === "read") {
        await this.handleHostPeerRead(session, admittedTerm, msg, reply, budget);
        return;
      }

      await this.handleHostPeerGeneral(session, admittedTerm, msg, data, reply, budget);
    } finally {
      if (reservedUploadBytes > 0) {
        this.hostUsedUploadBytes = Math.max(0, this.hostUsedUploadBytes - reservedUploadBytes);
      }
    }
  }

  protected async handleHostPeerFlush(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const target =
      msg.op === "sync" ? (msg.args[0] as number) : (msg.args[0] as string | undefined);
    await this.barrier.runBarrier(async () => {
      await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, async () => {
        await this.hostQueue;
        this.assertPeerAttempt(session, admittedTerm);
      });
      await this.persistent!.flush(target);
    });
    await this.hooks.beforeHostReplyPublish?.(msg.op, msg.reqId);
    await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
      reply({ ok: true, value: msg.op === "sync" ? 0 : undefined });
    });
  }

  protected consumeHostStagedUpload(
    session: HostPeerSession,
    msg: Extract<PeerMessage, { kind: "req" }>,
  ): { data: Uint8Array; reservedUploadBytes: number } {
    if (!msg.uploadId) return { data: msg.data ?? new Uint8Array(), reservedUploadBytes: 0 };
    const upload = session.uploads.get(msg.uploadId);
    if (!upload || upload.receivedBytes !== upload.totalBytes) {
      this.discardHostStagedUpload(session, msg.uploadId);
      throw new FilesystemError(28, "incomplete staged upload");
    }
    session.uploads.delete(msg.uploadId);
    return { data: upload.buffer, reservedUploadBytes: upload.totalBytes };
  }

  protected rebindPeerFiles(
    session: HostPeerSession,
    persistent: PersistentBackend,
    fileIds: readonly bigint[],
    bound: (WirePinnedHandle | null)[],
  ): void {
    for (const fileId of fileIds) {
      const node = persistent.nodeByFileId(fileId);
      if (!node) {
        bound.push(null);
        continue;
      }
      const remoteHandle = persistent.fs.handleForNode(node);
      bound.push(this.mintHostPeerPin(session, remoteHandle, fileId));
    }
  }

  protected async handleHostPeerRebind(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const persistent = this.persistent!;
    const fileIds = msg.args[0] as bigint[];
    const bound: (WirePinnedHandle | null)[] = [];
    await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
      this.enqueueHostSerial(() => {
        this.assertPeerAttempt(session, admittedTerm);
        this.rebindPeerFiles(session, persistent, fileIds, bound);
      }),
    );
    await this.hooks.beforeHostReplyPublish?.(msg.op, msg.reqId);
    try {
      await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
        reply({ ok: true, value: bound });
      });
    } catch (error) {
      const mintedTokens = bound.flatMap((item) => (item ? [item.pinToken] : []));
      this.rollbackMintedPeerTokens(session, persistent, mintedTokens);
      throw error;
    }
  }

  protected async handleHostPeerWatchOpen(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const persistent = this.persistent!;
    const [remoteHandle, recursive] = msg.args as [number, boolean];
    let hostWatchId = 0;
    await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
      this.enqueueHostSerial(() => {
        this.assertPeerAttempt(session, admittedTerm);
        this.watchService ??= new WatchService(persistent);
        hostWatchId = this.watchService.open(session.ownerId, remoteHandle, recursive, () =>
          this.peerAttemptStale(session, admittedTerm),
        );
        session.watchIds.add(hostWatchId);
      }),
    );
    await this.hooks.beforeHostReplyPublish?.(msg.op, msg.reqId);
    try {
      await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
        reply({ ok: true, value: hostWatchId });
      });
    } catch (error) {
      if (session.watchIds.delete(hostWatchId)) {
        this.watchService?.close(session.ownerId, hostWatchId);
      }
      throw error;
    }
  }

  protected rollbackHeldWatchAck(session: HostPeerSession, ackId: number | undefined): void {
    if (ackId === undefined) return;
    const entry = session.heldWatches.get(ackId);
    if (!entry) return;
    session.heldWatches.delete(ackId);
    entry.held.rollback();
    this.scheduleHostWatchWake(session);
  }

  protected async handleHostPeerWatchRead(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void> {
    const [hostWatchId] = msg.args as [number];
    let held: HeldWatchBatch | undefined;
    await this.retryPeerAfterLeaseRenewal(session, admittedTerm, budget, () =>
      this.enqueueHostSerial(() => {
        this.assertPeerAttempt(session, admittedTerm);
        if (!this.watchService || !session.watchIds.has(hostWatchId)) throw new FilesystemError(8);
        held = this.watchService.readHeld(session.ownerId, hostWatchId);
      }),
    );
    await this.hooks.beforeHostReplyPublish?.(msg.op, msg.reqId);
    try {
      await this.ensurePeerLeaseAndPublish(session, admittedTerm, budget, () => {
        if (!held) return;
        this.publishHeldWatchBatch(session, held, hostWatchId, reply);
      });
    } catch (error) {
      held?.rollback();
      throw error;
    }
  }

  protected publishHeldWatchBatch(
    session: HostPeerSession,
    held: HeldWatchBatch,
    hostWatchId: number,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
  ): void {
    if (!session.watchIds.has(hostWatchId)) {
      held.release();
      reply({ ok: true, value: { kind: "closed", events: [] } });
      return;
    }
    const batch = held.batch;
    const encoded = pack(batch);
    let ackId: number | undefined;
    if (held.needsSettlement) {
      ackId = this.nextWatchAckId++;
      session.heldWatches.set(ackId, { held, hostWatchId });
    } else {
      held.release();
    }
    if (encoded.byteLength <= MAX_FRAME_BYTES) {
      reply({ ok: true, value: batch, ...(ackId !== undefined ? { ackId } : {}) });
      return;
    }
    const staged = this.stageHostDownload(session, encoded, 0, ackId);
    if (!staged) {
      this.rollbackHeldWatchAck(session, ackId);
      throw new FilesystemError(6, "staged download pool exhausted");
    }
    reply({
      ok: true,
      packed: true,
      ...(ackId !== undefined ? { ackId } : {}),
      chunkedId: staged.downloadId,
      totalBytes: encoded.byteLength,
      firstChunk: staged.firstChunk,
    });
  }

  protected reserveStagedDownload(session: HostPeerSession, byteLength: number): number {
    if (byteLength <= MAX_FRAME_BYTES) return 0;
    if (
      session.downloads.size >= MAX_CONCURRENT_DOWNLOADS_PER_PEER ||
      this.hostUsedDownloadBytes + byteLength > MAX_STAGED_DOWNLOAD_BYTES
    ) {
      throw new FilesystemError(6, "staged download pool exhausted");
    }
    this.hostUsedDownloadBytes += byteLength;
    return byteLength;
  }

  protected abstract handleHostPeerReaddirPage(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void>;
  protected abstract handleHostPeerRead(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void>;
  protected abstract rollbackMintedPeerTokens(
    session: HostPeerSession,
    persistent: PersistentBackend,
    mintedTokens: readonly number[],
  ): void;
  protected abstract handleHostPeerGeneral(
    session: HostPeerSession,
    admittedTerm: bigint,
    msg: Extract<PeerMessage, { kind: "req" }>,
    data: Uint8Array,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => boolean,
    budget: LeaseRenewalBudget,
  ): Promise<void>;
  protected abstract handleHostPeerReadFile(
    session: HostPeerSession,
    admittedTerm: bigint,
    target: PeerFileRead,
    reqId: number,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void>;
  protected abstract handleHostPeerBoundedWireRead(
    session: HostPeerSession,
    admittedTerm: bigint,
    op: "readdir" | "lookup" | "listFiles",
    args: unknown[],
    reqId: number,
    reply: (
      partial: Omit<
        Extract<PeerMessage, { kind: "res" }>,
        "kind" | "hostTerm" | "sessionId" | "reqId" | "creditFrames" | "creditBytes"
      >,
    ) => void,
    budget: LeaseRenewalBudget,
  ): Promise<void>;
  protected abstract stageHostDownload(
    session: HostPeerSession,
    bytes: Uint8Array,
    reservedBytes: number,
    watchAckId?: number,
  ): { downloadId: string; firstChunk: Uint8Array<ArrayBuffer> } | undefined;
  protected abstract mintHostPeerPin(
    session: HostPeerSession,
    remoteHandle: number,
    fileId: bigint,
  ): WirePinnedHandle;
}
