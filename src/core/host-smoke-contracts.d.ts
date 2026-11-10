export type SmokeState = 'observed' | 'failed' | 'unavailable' | 'not_observed';
export interface SmokeCheck {
  state: SmokeState;
  detail: string;
}
export interface CodexSmokeLaunch {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  directory: string;
  timeoutMs?: number;
}
export interface SmokeSessionEvidence {
  command: string;
  args: string[];
  cwd: string;
  started_at: string;
  finished_at: string;
  transcript_file: string;
  transcript_sha256: string;
  stdout_file: string;
  stdout_sha256: string;
  stderr_file: string;
  stderr_sha256: string;
  exit_code: number | null;
  signal: string | null;
  error: string | null;
  cleanup_closed: boolean;
  server_requests_declined: number;
}
export interface HostSmokeReport {
  schema_version: 1;
  kind: 'codex-non-inference-host-smoke';
  run_id: string;
  started_at: string;
  finished_at: string;
  status: 'failed' | 'insufficient_evidence';
  checks: Record<
    'installation' | 'discovery' | 'tool_call' | 'read_only' | 'metadata_recovery' | 'approval',
    SmokeCheck
  >;
  tools: string[];
  host_user_agent: string | null;
  sessions: SmokeSessionEvidence[];
  errors: string[];
  actual_agent_runs: 0;
  human_review: 'not_assessed';
  authority: 'local-host-observation-not-protected-attestation';
  task_context_recovery: 'not_assessed';
}
