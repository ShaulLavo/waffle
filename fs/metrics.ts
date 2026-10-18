export interface VfsMetrics {
  checkpointCount: number;
  changedNodes: number;
  payloadBytes: number;
  metadataBytes: number;
  transactions: number;
  requests: Record<string, number>;
  bytesPut: number;
  encodedJournalBytes: number;
  encodedSnapshotBytes: number;
  syncHandleCreates: number;
  syncHandleCloses: number;
  syncWrites: number;
  syncFlushes: number;
  syncTruncates: number;
  payloadSnapshotBytes: number;
  metadataSnapshotBytes: number;
  timeCreateMs: number;
  timeWriteMs: number;
  timeFlushMs: number;
  timeTruncateMs: number;
  timeCloseMs: number;
  submits: number;
  completions: number;
  atomicsWaitMs: number;
  atomicsWaitFlushMs: number;
  atomicsWaitOrdinaryMs: number;
}
export function newVfsMetrics(): VfsMetrics {
  return {
    checkpointCount: 0, changedNodes: 0, payloadBytes: 0, metadataBytes: 0,
    transactions: 0, requests: {}, bytesPut: 0, encodedJournalBytes: 0, encodedSnapshotBytes: 0,
    syncHandleCreates: 0, syncHandleCloses: 0, syncWrites: 0, syncFlushes: 0, syncTruncates: 0,
    payloadSnapshotBytes: 0, metadataSnapshotBytes: 0, timeCreateMs: 0, timeWriteMs: 0,
    timeFlushMs: 0, timeTruncateMs: 0, timeCloseMs: 0, submits: 0, completions: 0, atomicsWaitMs: 0,
    atomicsWaitFlushMs: 0, atomicsWaitOrdinaryMs: 0,
  };
}
export function metricRequest(metrics: VfsMetrics, type: string, bytes = 0): void {
  metrics.requests[type] = (metrics.requests[type] ?? 0) + 1;
  metrics.bytesPut += bytes;
}
export function mergeMetrics(...values: VfsMetrics[]): VfsMetrics {
  const result = newVfsMetrics();
  for (const value of values) {
    for (const key of Object.keys(result) as (keyof VfsMetrics)[]) {
      if (key === "requests") continue;
      (result[key] as number) += value[key] as number;
    }
    for (const [key, count] of Object.entries(value.requests))
      result.requests[key] = (result.requests[key] ?? 0) + count;
  }
  return result;
}

export function resourceMetrics(value: VfsMetrics): Record<string, number> {
  const { requests, ...numbers } = value;
  return Object.assign(numbers, Object.fromEntries(Object.entries(requests).map(([key, count]) => [`request_${key}`, count])));
}
