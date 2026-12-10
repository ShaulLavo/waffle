import {
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
  RIGHT_FD_TELL,
  RIGHT_FD_WRITE,
  RIGHT_PATH_CREATE_DIRECTORY,
  RIGHT_PATH_CREATE_FILE,
  RIGHT_PATH_FILESTAT_GET,
  RIGHT_PATH_FILESTAT_SET_MODE,
  RIGHT_PATH_FILESTAT_SET_SIZE,
  RIGHT_PATH_FILESTAT_SET_TIMES,
  RIGHT_PATH_LINK_SOURCE,
  RIGHT_PATH_LINK_TARGET,
  RIGHT_PATH_OPEN,
  RIGHT_PATH_READLINK,
  RIGHT_PATH_REMOVE_DIRECTORY,
  RIGHT_PATH_RENAME_SOURCE,
  RIGHT_PATH_RENAME_TARGET,
  RIGHT_PATH_SYMLINK,
  RIGHT_PATH_UNLINK_FILE,
  RIGHT_SOCK_ACCEPT,
  RIGHTS_ALL,
} from "../../core/rights.js";
import { OpenAccess } from "../../core/open-access.js";
import { DeviceEndpoint, PipeDirection } from "../../core/slot-kind.js";
import type { SlotGrant } from "./grant.js";
import type { FifoAccess } from "./fifo.js";
import { OfdResourceKind } from "./ofd-resource-kind.js";

// The kernel bounds every endpoint slot's grant by what its kind can serve, whatever the lane
// asked for: guest code shares the adapter's realm, so a requested grant is never proof.

/** Rights only a directory descriptor uses; every path operation reports ENOTDIR before them. */
const PATH_RIGHTS =
  RIGHT_PATH_CREATE_DIRECTORY |
  RIGHT_PATH_CREATE_FILE |
  RIGHT_PATH_LINK_SOURCE |
  RIGHT_PATH_LINK_TARGET |
  RIGHT_PATH_OPEN |
  RIGHT_PATH_READLINK |
  RIGHT_PATH_RENAME_SOURCE |
  RIGHT_PATH_RENAME_TARGET |
  RIGHT_PATH_FILESTAT_GET |
  RIGHT_PATH_FILESTAT_SET_SIZE |
  RIGHT_PATH_FILESTAT_SET_TIMES |
  RIGHT_PATH_FILESTAT_SET_MODE |
  RIGHT_PATH_SYMLINK |
  RIGHT_PATH_REMOVE_DIRECTORY |
  RIGHT_PATH_UNLINK_FILE;

/**
 * Every stream endpoint (pipe end, terminal, host stream) follows one policy: its ceiling removes
 * only the rights its kind can never use. Path operations fail with ENOTDIR before any rights
 * check, a stream cannot seek, and a pipe end moves data one way. A right whose call the kind
 * answers itself (`fd_sync`, `fd_filestat_set_times` and the like) stays, so that call answers
 * the same on a pipe end bound as stdio as on a terminal, and as it did before slots had grants.
 * `pipe()` itself still asks only for its read or write, `fd_filestat_get`, `poll_fd_readwrite`
 * and `fd_fdstat_set_flags`.
 */
const STREAM_CEILING = RIGHTS_ALL & ~(RIGHT_FD_SEEK | RIGHT_FD_TELL | PATH_RIGHTS);
const PIPE_READ_CEILING = STREAM_CEILING & ~RIGHT_FD_WRITE;
const PIPE_WRITE_CEILING = STREAM_CEILING & ~RIGHT_FD_READ;
/** Host streams include the sockets the host relays (preview1 listeners and what they accept). */
const HOST_STREAM_CEILING = STREAM_CEILING | RIGHT_SOCK_ACCEPT;
/** Devices may serve a seekable virtual file. */
const DEVICE_CEILING = RIGHTS_ALL & ~PATH_RIGHTS;

/** What an endpoint slot's grant is bounded by. */
export type EndpointCeilingTarget =
  | {
      readonly kind: typeof OfdResourceKind.PIPE_END;
      readonly direction: PipeDirection;
      /** A FIFO end opened for both directions reads and writes. */
      readonly fifo?: { readonly access: FifoAccess };
    }
  | { readonly kind: typeof OfdResourceKind.TTY }
  | { readonly kind: typeof OfdResourceKind.DEVICE; readonly deviceKind: number };

function endpointCeiling(target: EndpointCeilingTarget): bigint {
  if (target.kind === OfdResourceKind.PIPE_END && target.fifo?.access === OpenAccess.READWRITE) {
    return STREAM_CEILING;
  }
  if (target.kind === OfdResourceKind.PIPE_END) {
    return target.direction === PipeDirection.READ ? PIPE_READ_CEILING : PIPE_WRITE_CEILING;
  }
  if (target.kind === OfdResourceKind.TTY) return STREAM_CEILING;
  return target.deviceKind === DeviceEndpoint.HOST_STREAM ? HOST_STREAM_CEILING : DEVICE_CEILING;
}

/**
 * The requested grant within its endpoint's ceiling. An endpoint is never a directory, so it
 * passes on no rights.
 */
export function boundEndpointGrant(requested: SlotGrant, target: EndpointCeilingTarget): SlotGrant {
  return { base: requested.base & endpointCeiling(target), inheriting: 0n };
}
