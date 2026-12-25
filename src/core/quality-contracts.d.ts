export type QualityCategory =
  'lint' | 'format' | 'typecheck' | 'test' | 'security' | 'architecture' | 'mutation';
export interface QualityCheck {
  id: string;
  category: QualityCategory;
  command: string;
  args: string[];
  timeout_ms?: number;
}
export interface QualityRule {
  id: string;
  kind: 'mechanical' | 'human';
  severity: 'error' | 'warning';
  source: string;
  guidance: string;
  check_id?: string;
}
export interface QualityProfile {
  schema_version: 1;
  id: string;
  stack: string;
  scope: string[];
  config_files: string[];
  checks: QualityCheck[];
  not_applicable: { category: QualityCategory; reason: string }[];
  rules: QualityRule[];
  examples: { path: string; purpose: string; rule_ids: string[] }[];
  exceptions: { rule_id: string; file: string }[];
}
export interface QualityInputs {
  schema_version: 1;
  profile_file: string;
  profile_sha256: string;
  files: Record<string, string>;
  assurance: 'declared-project-inputs-not-authenticated-approval';
}
export interface LoadedQualityProfile {
  root: string;
  profile: QualityProfile;
  inputs: QualityInputs;
  binding_sha256?: string;
}
export interface QualityResult {
  ok: boolean;
  errors: string[];
  authenticated: boolean;
  human_review: 'not_assessed';
}
export interface QualityReport {
  schema_version: 1;
  profile_file: string;
  profile_sha256: string;
  binding_sha256: string;
  verdict: 'pass' | 'fail';
  checks: { id: string; receipt_file: string; receipt_sha256: string }[];
  errors: string[];
  human_review: 'not_assessed';
}
