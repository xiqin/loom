export type ReviewContext = { projectRoot: string; specDir: string };
export type ReviewDimension =
  | 'naming'
  | 'responsibility'
  | 'control_flow'
  | 'abstraction'
  | 'error_recovery'
  | 'test_readability';
export interface ReviewCitation {
  path: string;
  line: number;
  quote: string;
  reason: string;
}
export interface ReviewAssessment {
  schema_version: 1;
  state: 'draft' | 'submitted';
  case_id: string;
  origin: 'human_declared' | 'model_assisted_declared' | 'unspecified';
  reviewer_alias: string | null;
  blinding: {
    exposure: 'not-declared' | 'none-seen-declared' | 'source-identified' | 'mapping-seen';
    notes: string | null;
  };
  summary: string | null;
  understood_behavior: string | null;
  next_change: ReviewCitation | null;
  failure_recovery: string | null;
  dimensions: Record<
    ReviewDimension,
    { score: number | null; reason: string | null; evidence: ReviewCitation[] }
  >;
  follow_up: {
    scope: string | null;
    acceptance: string[];
    claimed_minutes: number | null;
    iterations: number | null;
    corrections: number | null;
  };
}
export interface ReviewCase {
  case_id: string;
  run_id: string;
  kind: 'code' | 'clarify';
  task_id: string;
  prepared_sha256: string;
  grade_sha256: string;
  execution_sha256: string | null;
  origin: 'unexecuted-candidate-calibration' | 'control-execution' | 'declared-agent-execution';
  allowed_writes: string[];
}
export interface ReviewPack {
  schema_version: 1;
  review_id: string;
  source_spec_dir: string;
  harness_sha256: string;
  reviewer_sha256: string;
  rubric_sha256: string;
  include_holdout: boolean;
  cases: ReviewCase[];
  created_at: string;
  blinding: 'presentation-metadata-only-not-protected';
}
export interface MaintenanceSession {
  schema_version: 1;
  session_id: string;
  review_id: string;
  pack_sha256: string;
  case_id: string;
  initial_inventory: Record<string, string>;
  allowed_writes: string[];
  started_at: string;
}
export interface MaintenanceResult {
  schema_version: 1;
  session_id: string;
  session_sha256: string;
  response_sha256: string;
  workspace_before_sha256: string;
  workspace_after_sha256: string;
  changed_paths: string[];
  execution: import('./benchmark-contracts.js').BenchmarkProcessResult;
  execution_status: 'pass' | 'fail' | 'unavailable';
  elapsed_wall_ms: number;
  recorded_at: string;
  active_human_minutes: null;
  human_verified: false;
  human_scores: null;
  follow_up_acceptance: 'not_semantically_verified';
  errors: string[];
}
