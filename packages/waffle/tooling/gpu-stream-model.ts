/** Schema-only tooling model. These are wire fields, never native C memory layouts. */
import type {
  GpuAsyncMember,
  GpuCallContext,
  GpuErrorScopeMember,
  GpuLabelTarget,
  GpuLoweringKind,
  GpuQueryAdapter,
  GpuResultSource,
} from "../browser/gpu/wire-names.ts";

export interface Field {
  name: string;
  type: string;
  optional: boolean;
}

interface StructLayout {
  fields: Field[];
}

export type Result =
  | { kind: "void" }
  | { kind: "handle"; object: string; source: GpuResultSource }
  | { kind: "scalar"; type: string };

type LoweringKind = typeof GpuLoweringKind;

export type Lowering =
  | { kind: "async"; member: "mapAsync" | "getCompilationInfo" | "onSubmittedWorkDone" }
  | { kind: "descriptor-method"; member: string; descriptor: string }
  | { kind: LoweringKind["label"]; target: GpuLabelTarget }
  | { kind: LoweringKind["method"]; member: string }
  | { kind: LoweringKind["query"]; adapter: GpuQueryAdapter }
  | { kind: LoweringKind["async"]; member: GpuAsyncMember }
  | {
      kind: LoweringKind["descriptorMethod"];
      member: string;
      descriptor: string;
    }
  | {
      kind: LoweringKind["writeBuffer" | "writeTexture" | "setImmediates"];
      member: string;
      span: { pointer: "data"; size: "size" | "data_size" };
    }
  | { kind: LoweringKind["property"]; member: "queue" }
  | { kind: LoweringKind["requestAdapter"]; descriptor: "adapter-options" }
  | { kind: LoweringKind["requestDevice"]; descriptor: "device-descriptor" }
  | { kind: LoweringKind["surfaceCreate"]; descriptor: "waffle-surface" }
  | { kind: LoweringKind["surfaceConfigure"]; descriptor: "stable-frame" }
  | { kind: LoweringKind["surfaceAcquire"]; output: "surface_texture" }
  | { kind: LoweringKind["surfacePresent"]; result: "enum.status" }
  | { kind: LoweringKind["shaderModule"]; descriptor: "wgsl-chain" }
  | { kind: LoweringKind["renderPipeline"]; descriptor: "auto-layout" }
  | { kind: LoweringKind["errorScope"]; member: GpuErrorScopeMember };

export interface CallLayout {
  opcode: number;
  name: string;
  receiver: string;
  context: GpuCallContext;
  result: Result;
  cReturn: string;
  callback: null | {
    type: string;
    future: "token-as-future-id";
    delivery: "guest-local-completion-pump";
    omitted: string[];
  };
  token: string | null;
  lowering: Lowering;
  omitted: string[];
  fields: Field[];
  output?: { adapter: string; payload: string; fields: Field[] };
}

export interface WireTables {
  root: { object: string; id: number; generation: number };
  calls: CallLayout[];
  structs: Record<string, StructLayout>;
  enums: Record<string, Record<string, number>>;
  browserEnums: Record<string, Record<string, string | number | null>>;
  chains: Record<string, { sType: number; struct: string }[]>;
  completions: { name: string; kind: number; fields: Field[] }[];
  records: { name: string; opcode: number; enabled: boolean; fields: Field[] }[];
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected object");
  return value as Record<string, unknown>;
}

export function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Expected array");
  return value;
}

export function text(value: unknown): string {
  if (typeof value !== "string") throw new Error("Expected string");
  return value;
}

export function uint(value: unknown, max = 0xffffffff): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max)
    throw new Error("Integer outside wire bounds");
  return value;
}

export function fields(value: unknown): Field[] {
  return list(value).map((item) => {
    const field = record(item);
    return { name: text(field.name), type: text(field.type), optional: field.optional === true };
  });
}
