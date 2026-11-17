export interface LocalOpenCodeExportOptions {
  port: number;
  sessionId: string;
  timeoutMs: number;
  maxBytes: number;
  credentials?: { username: string; password: string };
  signal?: AbortSignal;
}

export type LocalOpenCodeExportFailure =
  | 'deadline'
  | 'aborted'
  | 'network-error'
  | 'redirect-rejected'
  | 'http-status'
  | 'content-type'
  | 'content-encoding'
  | 'body-limit'
  | 'invalid-json'
  | 'invalid-export';

export interface LocalOpenCodeExportReport {
  schema_version: 1;
  kind: 'opencode-readonly-terminal-export';
  authority: 'local-projection-not-execution-attestation';
  endpoint_policy: 'fixed-ipv4-loopback-get-sanitized-export-no-redirect';
  authentication: 'basic-explicit' | 'none';
  task_verdict: 'not_assessed';
  native_cli_completion: 'not_assessed';
  content_redaction_attested: false;
  status: 'received' | 'unavailable';
  failure: LocalOpenCodeExportFailure | null;
  upstream_requests: number;
  upstream_status: number | null;
  received_body_bytes: number;
  received_sha256: string;
  export_sha256: string | null;
  timeout_ms: number;
  body_limit_bytes: number;
  duration_ms: number;
  cleanup_closed: boolean;
}

export interface LocalOpenCodeExportResult {
  report: LocalOpenCodeExportReport;
  exportText: string | null;
}

export interface BenchmarkTerminalExportPolicy {
  agent: string;
  timeout_ms: number;
  max_bytes: number;
}

export interface BenchmarkTerminalExportConnection {
  port: number;
  credentials?: LocalOpenCodeExportOptions['credentials'];
  signal?: AbortSignal;
}

export interface BenchmarkTerminalExportReport {
  schema_version: 1;
  kind: 'benchmark-opencode-terminal-export';
  authority: 'local-projection-not-execution-attestation';
  task_verdict: 'not_assessed';
  native_cli_completion: 'not_assessed';
  raw_export_persisted: false;
  run_id: string;
  prepared_sha256: string;
  runner_sha256: string;
  execution_sha256: string | null;
  policy: BenchmarkTerminalExportPolicy;
  phase: 'reserved' | 'finalized';
  skipped:
    | 'controller-failed'
    | 'process-failed'
    | 'budget-exhausted'
    | 'aborted'
    | 'missing-session'
    | null;
  remaining_budget_ms: number | null;
  transport: LocalOpenCodeExportReport | null;
  projection: import('./benchmark-contracts.js').OpenCodeSessionEvidence | null;
  error: 'collection-failed' | 'artifact-write-failed' | null;
}

export interface BenchmarkTerminalExportResult {
  status: 'written' | 'unavailable';
  report_file: string;
  report_sha256: string | null;
  error: BenchmarkTerminalExportReport['error'];
}

export interface BenchmarkTerminalExportInput {
  process: import('./benchmark-contracts.js').BenchmarkProcessResult;
  trace: import('./benchmark-contracts.js').BenchmarkTrace;
  streamText: string;
  deadline: number;
  executionSha256: string;
}

export interface BenchmarkTerminalExportHandle {
  assertReady(): void;
  finish(input?: BenchmarkTerminalExportInput): Promise<BenchmarkTerminalExportResult>;
}
