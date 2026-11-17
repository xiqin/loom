export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type BenchmarkVariant = 'baseline' | 'concise' | 'kernel';
export interface BenchmarkCase {
  id: string;
  visibility: 'public' | 'private';
  input: JsonValue;
  expected: JsonValue;
}
export interface BenchmarkTask {
  id: string;
  title: string;
  category: string;
  kind: 'code' | 'clarify';
  request: string;
  acceptance: string[];
  non_goals: string[];
  entry: { file: string; export: string | null };
  initial_files: Record<string, string>;
  allowed_writes: string[];
  reference_files: Record<string, string>;
  cases: BenchmarkCase[];
  follow_up: string;
}
export interface BenchmarkCorpus {
  schema_version: 1;
  id: string;
  split: 'development' | 'holdout';
  provenance: 'synthetic-maintainer-authored-not-human-calibrated';
  tasks: BenchmarkTask[];
}
export interface LoadedBenchmarkCorpus {
  corpus: BenchmarkCorpus;
  sha256: string;
  path: string;
}
export interface BenchmarkRunner {
  schema_version: 1;
  kind: 'agent' | 'control';
  command: string;
  args: string[];
  model: string;
  budget: string;
  isolation: 'local-workspace' | 'external-sandbox-declared';
  trace_format: 'codex-jsonl' | 'opencode-jsonl' | 'none';
  timeout_ms?: number;
  terminal_export?: import('./benchmark-opencode-export-contracts.js').BenchmarkTerminalExportPolicy;
}
export interface BenchmarkContext {
  projectRoot: string;
  specDir: string;
}
export interface BenchmarkPlan {
  schema_version: 1;
  development_sha256: string;
  holdout_sha256: string;
  instructions_sha256: Record<BenchmarkVariant, string>;
  runner_sha256: string;
  runner_file: string;
  harness_sha256: string;
  runner: BenchmarkRunner;
  repetitions: number;
  include_holdout: boolean;
  task_ids?: string[];
  cells: { task_id: string; split: string; variant: BenchmarkVariant; repetition: number }[];
  human_review: 'not_assessed';
  protection: 'local-input-digests-not-protected-authority';
}
export interface PreparedBenchmark {
  schema_version: 1;
  run_id: string;
  task_id: string;
  split: string;
  variant: BenchmarkVariant;
  repetition: number;
  corpus_sha256: string;
  instructions_sha256: string;
  harness_sha256: string;
  initial_inventory: Record<string, string>;
  plan_sha256: string | null;
  created_at: string;
}
export interface BenchmarkProcessResult {
  command: string;
  args: string[];
  cwd: string;
  started_at: string;
  finished_at: string;
  stdin_sha256: string;
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  output_limited: boolean;
  error: string | null;
  duration_ms: number;
  stdout_file: string;
  stdout_sha256: string;
  stderr_file: string;
  stderr_sha256: string;
}
export interface OpenCodeTrace {
  session_id: string | null;
  started_steps: number;
  finished_steps: number;
  terminal: 'stop' | 'missing';
  usage_status: 'complete' | 'partial' | 'unavailable';
  counters: {
    input: number | null;
    output: number | null;
    reasoning: number | null;
    cache_read: number | null;
    cache_write: number | null;
  };
  reported_cost_usd: number | null;
  invoice_cost_usd: null;
  counter_semantics: 'opencode-native-step-finish-not-cross-host-normalized';
}
export interface BenchmarkTrace {
  status: 'observed' | 'unavailable' | 'not_requested';
  completed_turns: number;
  input_tokens: number | null;
  output_tokens: number | null;
  candidate_claim: boolean | null;
  errors: string[];
  opencode?: OpenCodeTrace;
}
export interface BenchmarkExecution {
  schema_version: 1;
  run_id: string;
  kind: 'agent' | 'control';
  prepared_sha256: string;
  runner_sha256: string;
  runner: BenchmarkRunner;
  plan_file?: string;
  process: BenchmarkProcessResult;
  trace: BenchmarkTrace;
  workspace_before: string;
  workspace_after: string;
  inputs_current: boolean;
  authority: 'local-record-not-protected-agent-attestation';
  errors: string[];
}
export interface BenchmarkGrade {
  schema_version: 1;
  run_id: string;
  prepared_sha256: string;
  corpus_sha256: string;
  workspace_sha256: string;
  verdict: 'pass' | 'fail' | 'unavailable';
  case_outcomes: { id: string; pass: boolean }[];
  scope: { ok: boolean; changed: string[]; unexpected: string[] };
  invocation: BenchmarkProcessResult | null;
  regression: {
    status: 'pass' | 'fail' | 'missing' | 'not_applicable';
    process: BenchmarkProcessResult | null;
  };
  artifact_sha256: string | null;
  human_review: 'not_assessed';
  errors: string[];
  sandbox?: BenchmarkSandboxEvidence | null;
}
export interface BenchmarkDockerConfig {
  schema_version: 1;
  kind: 'docker';
  command: string;
  context: string;
  image: string;
}
export interface BenchmarkDockerInvocation {
  container_name: string;
  container_id: string | null;
  stage_directory: string;
  stage_sha256: string;
  bridge_file: string | null;
  output_prefix: string;
  context: BenchmarkProcessResult | null;
  create: BenchmarkProcessResult | null;
  inspect: BenchmarkProcessResult | null;
  cleanup: BenchmarkProcessResult | null;
  absence: BenchmarkProcessResult | null;
  removed: boolean;
}
export interface BenchmarkSandboxEvidence {
  config_file: string;
  config_sha256: string;
  config: BenchmarkDockerConfig;
  invocations: BenchmarkDockerInvocation[];
}
export interface BenchmarkDockerSession {
  schema_version: 1;
  run_id: string;
  prepared_sha256: string;
  controller: { pid: number; host: string; platform: string };
  started_at: string;
  finished_at: string | null;
  sandbox: BenchmarkSandboxEvidence;
}
export interface BenchmarkObservation {
  run_id: string;
  status: string;
  claim: boolean | null;
  input_tokens: number | null;
  output_tokens: number | null;
  duration_ms: number | null;
  error: string | null;
  native_trace?: BenchmarkTrace;
}

export interface OpenCodeSessionEvidence {
  schema_version: 1;
  status: 'corroborated' | 'unavailable';
  stream_sha256: string | null;
  export_sha256: string | null;
  session_id: string | null;
  model: string | null;
  completed_assistant_messages: number;
  native_completion: boolean;
  stream_status: BenchmarkTrace['status'];
  transcript_content_verified: false;
  task_verdict: 'not_assessed';
  authenticated: false;
  campaign_attached: false;
  usage: {
    counters: OpenCodeTrace['counters'];
    reported_cost_usd: number | null;
    invoice_cost_usd: null;
    counter_semantics: 'opencode-native-session-export-not-cross-host-normalized';
  } | null;
  errors: string[];
}

export interface CodexRpcCounters {
  totalTokens: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
}
export interface CodexRpcEvidence {
  schema_version: 1;
  status: 'observed' | 'unavailable';
  transcript_sha256: string | null;
  thread_id: string | null;
  turn_id: string | null;
  model: string | null;
  provider: string | null;
  native_completion: boolean;
  items_observed: number;
  tools_observed: number;
  warnings_observed: number;
  mcp_startup_failures: number;
  diagnostics?: {
    runtime_retry_notifications: number;
    transport_disconnects: number;
    mcp_startup_failures: number;
    completed_commands: number;
  };
  usage: {
    status: 'complete' | 'partial';
    total: CodexRpcCounters;
    last: CodexRpcCounters;
    updates: number;
    invoice_cost_usd: null;
    counter_semantics: 'codex-app-server-native-not-cross-host-normalized';
  } | null;
  task_verdict: 'not_assessed';
  protected_execution: 'not_attested';
  provider_model_authenticated: false;
  authenticated: false;
  campaign_attached: false;
  errors: string[];
}
