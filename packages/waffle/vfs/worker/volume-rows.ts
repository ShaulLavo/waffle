import type { MountInfo, SyncResult } from "../types.js";

type VolumeRow = MountInfo | SyncResult;

/** A string extends the preceding row's volume identifier with its original UTF-16 code units. */
export type VolumePart<T extends VolumeRow> = T | string;

const VOLUME_FRAGMENT_UNITS = 64 * 1024;

export function* splitVolumeRows<T extends VolumeRow>(rows: readonly T[]): Iterable<VolumePart<T>> {
  for (const row of rows) {
    const volume = "volume" in row ? row.volume : undefined;
    if (volume === undefined || volume.length <= VOLUME_FRAGMENT_UNITS) {
      yield row;
      continue;
    }
    yield { ...row, volume: volume.slice(0, VOLUME_FRAGMENT_UNITS) };
    for (
      let offset = VOLUME_FRAGMENT_UNITS;
      offset < volume.length;
      offset += VOLUME_FRAGMENT_UNITS
    )
      yield volume.slice(offset, offset + VOLUME_FRAGMENT_UNITS);
  }
}

export function joinVolumeRows<T extends VolumeRow>(parts: readonly VolumePart<T>[]): T[] {
  const rows: T[] = [];
  for (let index = 0; index < parts.length; index++) {
    const row = parts[index]!;
    if (typeof row === "string") throw new TypeError("Filesystem volume fragment has no row");
    let fragment = parts[index + 1];
    if (typeof fragment !== "string") {
      rows.push(row);
      continue;
    }
    const volume = ["volume" in row ? (row.volume ?? "") : ""];
    while (typeof fragment === "string") {
      volume.push(fragment);
      index++;
      fragment = parts[index + 1];
    }
    rows.push({ ...row, volume: volume.join("") });
  }
  return rows;
}
