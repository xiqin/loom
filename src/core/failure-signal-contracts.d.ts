export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export interface Signal {
  id: string;
  behavior_id: string;
  mode: 'bugfix' | 'invariant';
  source_refs: { id: string; version: number }[];
  probe_file: string;
  args: string[];
  expected: JsonValue;
  timeout_ms?: number;
  baseline?: { project_root: string; snapshot_sha256: string };
}
export interface ExecutionCommand {
  command: string;
  args: string[];
  timeoutMs?: number;
}
export interface FailureSignalManifest {
  schema_version: 1;
  signals: Signal[];
  regression: ExecutionCommand & {
    timeout_ms?: number;
    files: { path: string; sha256: string }[];
  };
}
export interface LoadedSignals {
  root: string;
  spec: string;
  manifest: FailureSignalManifest;
  manifestHash: string;
}
export interface ExecutionRef {
  receipt_file: string;
  receipt_sha256: string;
}
export interface FailureSignalReport {
  schema_version: 1;
  manifest_sha256: string;
  verdict: 'pass' | 'fail';
  signals: { id: string; baseline?: ExecutionRef; current?: ExecutionRef }[];
  regression: ExecutionRef | null;
  errors: string[];
  created_at: string;
}
export interface ExecutionReceipt {
  schema_version: number;
  kind: string;
  stage: string;
  verdict: string;
  execution: ExecutionCommand & { cwd: string };
  requirements: string[];
  behaviors: string[];
  evidence: { log_file: string }[];
}
export interface ExecutionTrust {
  requireTrusted: boolean;
  trustedPublicKey?: string | Buffer;
}
export interface SignalContext {
  projectRoot: string;
  specDir: string;
}
export interface SignalRunOptions extends SignalContext {
  signingKeyFile?: string;
}
export interface SignalCheckOptions extends SignalContext {
  requiredBehaviors?: string[];
  requireTrusted?: boolean;
  trustedPublicKey?: string | Buffer;
}
