import type { BenchmarkVariant } from './benchmark-contracts.js';

export type DiagnosticStatus = 'pass' | 'fail' | 'missing' | 'unavailable' | 'control';
export type DiagnosticReason =
  | 'missing_attempt'
  | 'control_execution'
  | 'invalid_execution_evidence'
  | 'execution_timeout'
  | 'execution_output_limited'
  | 'execution_launch_error'
  | 'execution_failed'
  | 'trace_unavailable'
  | 'invalid_grade_evidence'
  | 'scope_violation'
  | 'behavior_mismatch'
  | 'regression_missing'
  | 'regression_failed'
  | 'false_completion_claim';
export type TaskChange =
  'improved' | 'regressed' | 'unchanged_pass' | 'unchanged_fail' | 'unavailable';
export interface DiagnosticCell {
  task_id: string;
  split: string;
  category: string;
  variant: BenchmarkVariant;
  repetition: number;
  run_id: string | null;
  status: DiagnosticStatus;
  reasons: DiagnosticReason[];
  failed_cases: string[];
  unexpected_paths: string[];
  error: string | null;
  execution_sha256: string | null;
  grade_sha256: string | null;
}
export interface DiagnosticSource {
  plan_file: string;
  plan_sha256: string;
  runner_sha256: string;
  model: string;
  budget: string;
  runner_kind: 'agent' | 'control';
  isolation: string;
  repetitions: number;
  include_holdout: boolean;
  planned_attempts: number;
  counts: Record<DiagnosticStatus, number>;
  cells: DiagnosticCell[];
}
export interface TaskTransition {
  task_id: string;
  split: string;
  category: string;
  left_runs: string[];
  right_runs: string[];
  first_attempt: TaskChange;
  all_repetitions: TaskChange;
}
export interface DiagnosticComparison {
  kind: 'variant' | 'runner';
  left: { plan_sha256: string; variant: BenchmarkVariant };
  right: { plan_sha256: string; variant: BenchmarkVariant };
  incompatible_reasons: string[];
  changed_declarations: string[];
  planned_tasks: number;
  first_attempt: Record<TaskChange, number>;
  all_repetitions: Record<TaskChange, number>;
  tasks: TaskTransition[];
}
export interface DiagnosticPolicyGap {
  decision: 'model_routing' | 'batch_size' | 'compression' | 'retry' | 'agent_count';
  status: 'insufficient_evidence';
  value: null;
  missing_evidence: string[];
}
export interface BenchmarkDiagnosticData {
  sources: DiagnosticSource[];
  comparisons: DiagnosticComparison[];
  policy_gaps: DiagnosticPolicyGap[];
  next_experiments: { kind: string; reason: string; evidence_refs: string[] }[];
  complete_machine_matrix: boolean;
  authenticated: false;
  human_review: 'not_assessed';
  protected_kernel: 'not_attested';
  policy_applied: false;
}
export interface BenchmarkDiagnosis {
  schema_version: 1;
  created_at: string;
  status: 'machine-diagnostics-only' | 'insufficient_evidence';
  data: BenchmarkDiagnosticData;
  whole_m3_complete: false;
}
