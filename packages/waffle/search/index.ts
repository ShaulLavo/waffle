export type { SearchPlan, MatcherPlan, OutputPlan } from "./types.js";
export type { SearchWorkerRequest } from "./engine.js";
export { compileMatcher } from "./matcher.js";
export { compileGlob } from "../fs/traversal/glob.js";
export type { WalkPlan, GlobPattern } from "../fs/traversal/walk.js";

export interface SearchWorkers {
  readonly search: string;
  readonly shard: string;
}
export { supportsSearchOperands } from "./paths.js";
export {
  createWorkspaceSearch,
  WORKSPACE_SEARCH_LIMITS,
  type SearchQuery,
  type SearchHit,
  type IndexStamp,
  type SearchTerminal,
  type SearchPage,
  type IndexValidation,
  type SearchCursor,
  type WorkspaceSearch,
  type SearchLimits,
} from "../fs/workspace/workspace-search.js";
