import type { FilesystemService } from "../../fs/service.js";
import type { Session } from "../../fs/service/sessions.js";

export function serviceSessions(service: FilesystemService): ReadonlySet<Session> {
  return service["sessions"]["registered"];
}

export function serviceRequests(service: FilesystemService) {
  return service["requests"];
}
