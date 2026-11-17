export interface OpenCodeActivityOptions {
  sessionId: string;
  startedAtMs: number;
  quietAfterMs: number;
}

export type ActivityCloseReason = 'eof' | 'aborted' | 'error';
export type ActivityExecutionStatus = 'not_observed' | 'succeeded' | 'failed' | 'interrupted';
export type ActivityState =
  'waiting' | 'active' | 'quiet' | 'ended' | 'failed' | 'interrupted' | 'unavailable';

export interface OpenCodeActivitySnapshot {
  schema_version: 1;
  kind: 'opencode-activity-metadata';
  authority: 'local-supported-event-observation-not-attested';
  task_verdict: 'not_assessed';
  activity_state: ActivityState;
  execution_status: ActivityExecutionStatus;
  coverage: 'supported-subset' | 'partial';
  transport_state: 'open' | 'closed';
  close_reason: ActivityCloseReason | null;
  started_at_ms: number;
  observed_at_ms: number;
  quiet_after_ms: number;
  last_activity_at_ms: number | null;
  quiet_for_ms: number;
  last_heartbeat_at_ms: number | null;
  heartbeat_count: number;
  ignored_events: number;
  unsupported_events: number;
  malformed_events: number;
  empty_deltas: number;
  event_counts: Record<string, number>;
}

export interface ActivityEventSource {
  readonly readyState: number;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
  close(): void;
}

export interface OpenCodeActivityStreamOptions {
  sessionId: string;
  quietAfterMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type ActivityStreamStopReason =
  'execution-terminal' | 'transport-error' | 'aborted' | 'window-expired' | 'message-limit';

export interface OpenCodeActivityStreamSnapshot {
  schema_version: 1;
  kind: 'opencode-activity-stream-metadata';
  stop_reason: ActivityStreamStopReason | null;
  messages_received: number;
  control_messages: number;
  heartbeat_visibility: 'not-exposed-by-eventsource';
  observation: OpenCodeActivitySnapshot;
}

export interface LocalActivityOptions extends OpenCodeActivityStreamOptions {
  port: number;
  credentials?: { username: string; password: string };
}

export type LocalActivityFailure =
  | 'redirect-rejected'
  | 'http-status'
  | 'content-type'
  | 'content-encoding'
  | 'body-limit'
  | 'network-error';

export interface LocalActivitySnapshot {
  schema_version: 1;
  kind: 'opencode-local-activity-metadata';
  endpoint_policy: 'fixed-ipv4-loopback-api-event-no-redirect';
  authentication: 'basic-explicit' | 'none';
  upstream_requests: number;
  upstream_status: number | null;
  transport_failure: LocalActivityFailure | null;
  received_body_bytes: number;
  body_limit_bytes: number;
  cleanup_closed: boolean;
  stream: OpenCodeActivityStreamSnapshot;
}

export interface LocalActivityConnection {
  snapshot(): LocalActivitySnapshot;
  close(): void;
  done: Promise<LocalActivitySnapshot>;
}

export type BenchmarkActivityError =
  | 'connection-setup-failed'
  | 'subscription-not-ready'
  | 'artifact-write-failed'
  | 'observer-failed';

export interface BenchmarkActivityReport {
  schema_version: 1;
  kind: 'benchmark-opencode-activity-sidecar';
  authority: 'local-diagnostics-not-execution-attestation';
  association: 'caller-declared-session-not-authenticated';
  task_verdict: 'not_assessed';
  run_id: string;
  prepared_sha256: string;
  runner_sha256: string;
  execution_sha256: string | null;
  phase: 'connecting' | 'observing' | 'observer_closed' | 'finalized' | 'unavailable';
  controller_phase: 'not_started' | 'requested' | 'recorded' | 'failed';
  snapshots_written: number;
  error: BenchmarkActivityError | null;
  observation: LocalActivitySnapshot | null;
}

export interface BenchmarkActivityResult {
  status: 'written' | 'unavailable';
  report_file: string;
  report_sha256: string | null;
  error: BenchmarkActivityError | null;
}

export interface BenchmarkActivityHandle {
  requested(): void;
  finish(executionSha256?: string | null): Promise<BenchmarkActivityResult>;
}
