import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));

const program = new Command();

program
  .name('loom')
  .description('loom — AI 工程化框架 CLI')
  .version(pkg.version)
  .enablePositionalOptions();

// ── 项目初始化 ──────────────────────────────────────────────────────────────

program
  .command('init-project')
  .description('Initialize loom project context in the current repository')
  .option('--cwd <path>', 'Project root (default: current working directory)')
  .option('--tools <list>', 'Comma-separated tools: claude-code,codex,cursor,copilot,opencode')
  .option('--force', 'Overwrite existing loom-managed files')
  .option('--no-codegraph', 'Deprecated no-op: init-project no longer runs codegraph init')
  .action(async (options) => {
    const { default: initProjectCommand } = await import('./commands/init-project.js');
    await initProjectCommand(options);
  });

// ── 安装 / 卸载 / 更新 ──────────────────────────────────────────────────────

program
  .command('install')
  .description('Install loom at user-level (global) for CLI tool(s)')
  .requiredOption('--tool <targets...>', 'Target tool(s): space/comma-separated, e.g. --tool claude-code cursor or --tool all')
  .option('--version <ver>', 'Version to install (default: package.json version)')
  .option('--dry-run', 'Show what would be installed without writing')
  .action(async (options) => {
    const { default: installCommand } = await import('./commands/install.js');
    await installCommand(options);
  });

program
  .command('update')
  .description('Reinstall loom at user-level for CLI tool(s) (update)')
  .option('--tool <targets...>', 'Target tool(s): space/comma-separated or "all" (default: all)')
  .option('--version <ver>', 'Version to install (default: package.json version)')
  .option('--dry-run', 'Show diff without applying')
  .action(async (options) => {
    const { default: updateCommand } = await import('./commands/update.js');
    await updateCommand(options);
  });

program
  .command('uninstall')
  .description('Remove user-level installation for CLI tool(s)')
  .requiredOption('--tool <targets...>', 'Target tool(s): space/comma-separated or --tool all')
  .option('--dry-run', 'Show what would be removed without deleting')
  .action(async (options) => {
    const { default: uninstallCommand } = await import('./commands/uninstall.js');
    await uninstallCommand(options);
  });

// ── 诊断 ────────────────────────────────────────────────────────────────────

program
  .command('doctor')
  .description('Diagnose loom installation and project health')
  .option('--tool <target>', 'Target tool (auto-detect if omitted)')
  .option('--cwd <path>', 'Project root (default: current working directory)')
  .option('--harness', 'Diagnose local runtime App Harness observability & operability readiness')
  .option('--harness-config <path>', 'Optional explicit harness config path (default: .loom/harness.json|yaml)')
  .option('--json', 'Output machine-readable JSON diagnostics')
  .option('--fix-plan', 'Write a non-mutating doctor fix plan')
  .option('--fix-plan-out <path>', 'Doctor fix plan output path', '.loom/doctor/fix-plan.json')
  .action(async (options) => {
    const { default: doctor } = await import('./commands/doctor.js');
    await doctor(options);
  });

program
  .command('list')
  .description('List available skills and commands')
  .option('--type <kind>', 'Filter: skills | commands | all', 'all')
  .option('--json', 'Output versioned JSON for automation')
  .action(async (options) => {
    const { default: list } = await import('./commands/list.js');
    await list(options);
  });

// ── 方向1: 执行引擎 ─────────────────────────────────────────────────────────

program
  .command('run')
  .description('Pipeline execution engine: init, advance, approve, recover')
  .requiredOption('--spec-dir <path>', 'Path to spec directory')
  .option('--cwd <path>', 'Project root')
  .option('--worktree-root <path>', 'Additional worktree root for test/evidence references')
  .option('--advance', 'Advance to next stage')
  .option('--compression-confirmed', 'Deprecated compatibility flag. Advancing does not require context compression.')
  .option('--approve', 'Approve human-approval gate')
  .option('--approve-pipeline', '读取 pipeline-plan.md 并初始化为 dynamic_steps')
  .option('--fail <reason>', 'Mark current stage as failed')
  .option('--recover <stage>', 'Recover from failed to target stage')
  .option('--task <id>', 'Task ID (for task-state updates)')
  .option('--task-status <status>', 'Task status: pending|executing|reviewing|done|failed|blocked')
  .option('--dispatch-result <json>', 'Task dispatch outcome with role, agent_id or fallback reason, and optional host-reported model and reasoning_effort')
  .option('--blocker <reason>', 'Blocker reason (with --task-status blocked)')
  .option('--context', 'Output stage context as JSON (for MCP / AI)')
  .option('--verdict', 'Read qa-report.md verdict: exit 0=PASS, 1=FAIL, 2=PARTIAL')
  .option('--verdict-file <file>', 'Report filename to read verdict from (default: qa-report.md)')
  .option('--type <pipeline>', 'Pipeline type for init: feature|bugfix|hotfix|refactor|quickfix|chore|qa')
  .option('--auto', 'AI 自主选择模式：分析需求后选择 steps，覆盖 --type')
  .option('--request <text>', '需求描述（配合 --auto 使用）')
  .option('--no-reports', 'Skip automatic completion reports when terminal stage completes')
  .option('--pr-evidence', 'Generate PR evidence when terminal stage completes')
  .option('--dashboard', 'Generate dashboard when terminal stage completes')
  .option('--hash-artifacts', 'Hash existing evidence artifacts in completion reports')
  .option('--force', 'Override spec lock')
  .action(async (options) => {
    const { default: runCommand } = await import('./commands/run.js');
    await runCommand(options);
  });

program
  .command('finalize')
  .description('Generate completion reports for a finished loom spec')
  .requiredOption('--spec-dir <path>', 'Path to spec directory')
  .option('--cwd <path>', 'Project root')
  .option('--no-reports', 'Skip report generation')
  .option('--pr-evidence', 'Generate PR evidence summary')
  .option('--dashboard', 'Generate dashboard HTML and JSON')
  .option('--hash-artifacts', 'Hash existing evidence artifacts')
  .action(async (options) => {
    const { default: finalizeCommand } = await import('./commands/finalize.js');
    await finalizeCommand(options);
  });

program
  .command('select')
  .description('AI 自主选择 pipeline 步骤，生成 pipeline-plan.md（不初始化状态）')
  .requiredOption('--spec-dir <path>', 'Path to spec directory')
  .requiredOption('--request <text>', '需求描述')
  .option('--cwd <path>', 'Project root')
  .option('--json', 'JSON 输出（不写 pipeline-plan.md）')
  .action(async (options) => {
    const { default: selectCommand } = await import('./commands/select.js');
    await selectCommand(options);
  });

program
  .command('status')
  .description('Show pipeline status for all specs or a single spec')
  .option('--spec-dir <path>', 'Single spec detail view')
  .option('--cwd <path>', 'Project root')
  .option('--all', 'Show all specs (default behavior)')
  .option('--json', 'JSON output')
  .action(async (options) => {
    const { default: statusCommand } = await import('./commands/status.js');
    await statusCommand(options);
  });

program
  .command('evidence')
  .description('Show normalized evidence records from compliance history')
  .option('--cwd <path>', 'Project root')
  .option('--limit <n>', 'Max evidence records', '50')
  .option('--type <type>', 'Filter by evidence type')
  .option('--risk <risk>', 'Filter by risk: low | medium | high')
  .option('--verdict <verdict>', 'Filter by verdict: PASS | WARN | FAIL')
  .option('--spec-dir <path>', 'Filter by spec directory')
  .option('--json', 'JSON output')
  .option('--jsonl', 'JSON Lines output')
  .option('--raw', 'Include raw compliance records in JSON output')
  .option('--hash-artifacts', 'Add sha256 hashes for existing artifact files')
  .option('--trends', 'Output trend metrics instead of evidence records')
  .option('--by-model', 'Output passive model/tier metrics and advisory suggestions across specs')
  .option('--top <n>', 'Top N failure reasons for --trends', '5')
  .option('--format <format>', 'Export format with --out: json | jsonl | markdown | html')
  .option('--out <path>', 'Write evidence export to a file instead of stdout')
  .action(async (options) => {
    const { default: evidenceCommand } = await import('./commands/evidence.js');
    await evidenceCommand(options);
  });

const benchmarkCmd = program.command('benchmark')
  .description('Prepare reproducible tasks, execute explicit runners and compare actual evidence');

const hostSmokeCmd = program.command('host-smoke')
  .description('Observe actual Codex host capabilities without model inference');

const benchmarkReviewCmd = program.command('benchmark-review')
  .description('Deliver anonymous benchmark code and record unverified external maintenance assessments');
for (const action of ['prepare', 'start', 'submit', 'check', 'report']) {
  const subcommand = benchmarkReviewCmd.command(action)
    .requiredOption('--spec-dir <path>', 'Review evidence spec directory')
    .option('--cwd <path>', 'Consumer project root');
  if (action === 'prepare') subcommand
    .requiredOption('--runs <ids...>', 'Explicit benchmark run IDs to package')
    .option('--source-spec-dir <path>', 'Spec containing the source benchmark runs')
    .option('--include-holdout', 'Explicitly permit held-out samples');
  else subcommand.requiredOption('--pack <id>', 'Frozen review package ID');
  if (action === 'start') subcommand.requiredOption('--case <id>', 'Anonymous case ID');
  if (action === 'submit') subcommand
    .requiredOption('--session <id>', 'Maintenance session ID')
    .requiredOption('--response <path>', 'Project-relative external assessment JSON')
    .option('--execute', 'Explicitly execute the follow-up code with local OS permissions')
    .option('--timeout-ms <number>', 'Bound the follow-up command', '10000');
  if (action === 'check') subcommand.option('--session <id>', 'Check submitted session evidence');
  subcommand.action(async options => {
    const { default: command } = await import('./commands/benchmark-review.js');
    await command(action, options);
  });
}

hostSmokeCmd.command('run')
  .requiredOption('--spec-dir <path>', 'Spec directory for isolated host observations')
  .option('--cwd <path>', 'Consumer project root')
  .option('--codex-bin <path>', 'Installed Codex executable', 'codex')
  .option('--timeout-ms <number>', 'Bound each host request', '15000')
  .action(async options => {
    const { default: command } = await import('./commands/host-smoke.js');
    await command('run', options);
  });
hostSmokeCmd.command('check')
  .requiredOption('--spec-dir <path>', 'Spec directory containing smoke evidence')
  .requiredOption('--run <id>', 'Recorded host smoke run ID')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: command } = await import('./commands/host-smoke.js');
    await command('check', options);
  });

benchmarkCmd.command('inspect')
  .option('--task <id>', 'Inspect public task input only')
  .option('--include-holdout', 'Explicitly include holdout task metadata')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: command } = await import('./commands/benchmark.js');
    await command('inspect', options);
  });

benchmarkCmd.command('inspect-desktop')
  .description('Inspect a saved Desktop RPC transcript without starting a host or model')
  .requiredOption('--spec-dir <path>', 'Spec directory containing the saved transcript')
  .requiredOption('--transcript <path>', 'Spec-relative transcript JSONL, at most two MiB')
  .requiredOption('--model <name>', 'Explicit selected model to match against native metadata')
  .requiredOption('--provider <name>', 'Explicit selected provider to match against native metadata')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: command } = await import('./commands/benchmark.js');
    await command('inspect-desktop', options);
  });

for (const action of ['plan', 'prepare', 'run', 'execute', 'completion-check', 'grade', 'controls', 'recover', 'report', 'diagnose', 'diagnosis-check']) {
  const subcommand = benchmarkCmd.command(action)
    .requiredOption('--spec-dir <path>', 'Spec directory for benchmark artifacts')
    .option('--cwd <path>', 'Consumer project root');
  if (action === 'plan') subcommand
    .requiredOption('--runner <path>', 'Project-relative explicit runner JSON')
    .option('--tasks <ids...>', 'Freeze only these distinct corpus task IDs')
    .option('--repetitions <number>', 'Repetitions per task and variant', '3')
    .option('--include-holdout', 'Explicitly schedule held-out tasks');
  if (action === 'prepare') subcommand
    .requiredOption('--task <id>', 'Corpus task ID')
    .option('--variant <name>', 'baseline, concise or kernel', 'concise')
    .option('--repetition <number>', 'Frozen repetition identity', '1')
    .option('--plan <path>', 'Spec-relative frozen campaign plan')
    .option('--include-holdout', 'Explicitly prepare a held-out task');
  if (action === 'run') subcommand
    .requiredOption('--run <id>', 'Prepared run ID')
    .requiredOption('--runner <path>', 'Project-relative explicit runner JSON')
    .option('--plan <path>', 'Required spec-relative frozen plan for a plan-bound attempt')
    .option('--execute', 'Explicitly authorize this potentially billed agent command');
  if (action === 'execute') subcommand
    .requiredOption('--run <id>', 'Fresh plan-bound prepared run ID')
    .requiredOption('--runner <path>', 'Project-relative explicit runner JSON')
    .requiredOption('--plan <path>', 'Spec-relative frozen campaign plan')
    .requiredOption('--sandbox <path>', 'Project-relative pinned Docker grading declaration')
    .option('--execute', 'Authorize execution only after grading readiness, then independently grade');
  if (action === 'completion-check') subcommand.requiredOption('--run <id>', 'Run with saved completion evidence');
  if (action === 'grade') subcommand.requiredOption('--run <id>', 'Prepared run ID');
  if (action === 'controls') subcommand.option('--include-holdout', 'Calibrate holdout controls as well as development controls');
  if (action === 'grade' || action === 'controls') subcommand.option('--sandbox <path>', 'Project-relative explicit pinned Docker grading declaration');
  if (action === 'recover') subcommand
    .requiredOption('--run <id>', 'Interrupted prepared run ID')
    .requiredOption('--session <uuid>', 'Exact Docker grading session UUID')
    .requiredOption('--sandbox <path>', 'Original project-relative Docker declaration')
    .option('--execute', 'Remove only the selected stopped-controller session container');
  if (action === 'report') subcommand.requiredOption('--plan <path>', 'Spec-relative frozen campaign plan');
  if (action === 'diagnose') subcommand.requiredOption('--plan <path...>', 'One to eight spec-relative frozen campaign plans');
  if (action === 'diagnosis-check') subcommand.requiredOption('--diagnosis <path>', 'Spec-relative saved diagnosis for read-only revalidation');
  subcommand.action(async options => {
    const { default: command } = await import('./commands/benchmark.js');
    await command(action, options);
  });
}

const failureSignalsCmd = program.command('failure-signals')
  .description('Execute source-bound baseline/current observations and regression');

failureSignalsCmd.command('snapshot')
  .option('--cwd <path>', 'Baseline Git root to identify without running probes')
  .action(async options => {
    const { default: command } = await import('./commands/failure-signals.js');
    await command('snapshot', options);
  });

for (const action of ['inspect', 'run', 'check']) {
  const subcommand = failureSignalsCmd.command(action)
    .requiredOption('--spec-dir <path>', 'Spec with sources/failure-signals.json')
    .option('--cwd <path>', 'Current consumer Git root');
  if (action === 'run') subcommand.option('--signing-key <path>', 'External protected Ed25519 private key');
  if (action === 'check') subcommand
    .option('--public-key <path>', 'Separately trusted public key')
    .option('--require-trusted', 'Require authenticated execution evidence')
    .option('--behavior <id>', 'Required behavior (repeatable)', (value, list) => [...list, value], []);
  subcommand
    .action(async options => {
      const { default: command } = await import('./commands/failure-signals.js');
      await command(action, options);
    });
}

const qualityCmd = program.command('quality')
  .description('Inspect, bind and execute project-native quality profiles');

qualityCmd.command('discover')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: qualityCommand } = await import('./commands/quality.js');
    await qualityCommand('discover', options);
  });

qualityCmd.command('inspect')
  .requiredOption('--profile <path>', 'Project-relative quality profile JSON')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: qualityCommand } = await import('./commands/quality.js');
    await qualityCommand('inspect', options);
  });

qualityCmd.command('bind')
  .requiredOption('--profile <path>', 'Project-relative quality profile JSON')
  .requiredOption('--spec-dir <path>', 'Spec directory for frozen inputs')
  .option('--replace', 'Explicitly replace a prior binding; old approvals may become stale')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: qualityCommand } = await import('./commands/quality.js');
    await qualityCommand('bind', options);
  });

qualityCmd.command('run')
  .requiredOption('--spec-dir <path>', 'Spec with quality-inputs.json')
  .option('--signing-key <path>', 'External protected Ed25519 private key')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: qualityCommand } = await import('./commands/quality.js');
    await qualityCommand('run', options);
  });

qualityCmd.command('check')
  .requiredOption('--spec-dir <path>', 'Spec with a current quality report')
  .option('--public-key <path>', 'Separately trusted Ed25519 public key')
  .option('--require-trusted', 'Require externally authenticated execution evidence')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: qualityCommand } = await import('./commands/quality.js');
    await qualityCommand('check', options);
  });

const intentCmd = program.command('intent')
  .description('Capture original inputs and inspect explicit requirement intent');

intentCmd.command('capture')
  .requiredOption('--spec-dir <path>', 'Existing consumer spec directory')
  .option('--source-file <path>', 'Exact original UTF-8 input file')
  .option('--from-json <path>', 'Structured JSON payload from MCP/GitHub/Sentry/CI/ticket connector')
  .requiredOption('--id <id>', 'Stable source ID, such as SRC-001')
  .requiredOption('--source-version <number>', 'Immutable positive source version')
  .option('--kind <kind>', 'user-request, document, issue, repository, github-issue, pr-review, sentry-error, ci-log or ticket', 'user-request')
  .option('--locator <text>', 'Declared external origin/version identifier')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: intentCommand } = await import('./commands/intent.js');
    intentCommand('capture', options);
  });

intentCmd.command('draft')
  .requiredOption('--spec-dir <path>', 'Spec with an existing spec.md')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: intentCommand } = await import('./commands/intent.js');
    intentCommand('draft', options);
  });

intentCmd.command('check')
  .requiredOption('--spec-dir <path>', 'Spec with a v2 requirements.json')
  .option('--draft', 'Check integrity but report unresolved readiness separately')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: intentCommand } = await import('./commands/intent.js');
    intentCommand('check', options);
  });

intentCmd.command('packet')
  .description('Preview, freeze, or check the approved acceptance inputs for one task')
  .requiredOption('--spec-dir <path>', 'Spec directory')
  .requiredOption('--task <id>', 'Task ID, for example T1')
  .option('--cwd <path>', 'Project root')
  .option('--freeze', 'Write a new frozen implementation packet')
  .option('--check', 'Check a frozen packet against the current inputs')
  .option('--check-expectations', 'Check frozen acceptance expectations while allowing execution traceability/status updates')
  .option('--force', 'Replace an existing packet when used with --freeze')
  .action(async (options) => {
    const { default: intentCommand } = await import('./commands/intent.js');
    intentCommand('packet', options);
  });

intentCmd.command('impact')
  .requiredOption('--spec-dir <path>', 'Current v2 requirement ledger')
  .requiredOption('--before <path>', 'Prior v2 spec directory to compare')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: intentCommand } = await import('./commands/intent.js');
    intentCommand('impact', options);
  });

const workflowCmd = program.command('workflow')
  .description('Check workflow contracts and explicitly migrate legacy runs');

workflowCmd.command('check')
  .description('Validate existing consumer workflow without initializing .loom')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: workflowCommand } = await import('./commands/workflow.js');
    workflowCommand('check', options);
  });

const workflowMigrateCmd = workflowCmd.command('migrate')
  .description('Preview and approve a fresh pending run; never rewrite the legacy run');

workflowMigrateCmd.command('plan')
  .requiredOption('--source <path>', 'Legacy specs/<name> or qa/<name> directory')
  .requiredOption('--target <path>', 'New specs/<name> or qa/<name> directory')
  .option('--cwd <path>', 'Consumer project root')
  .option('--type <pipeline>', 'Configured pipeline to pin (default: legacy pipeline type)')
  .option('--baseline <sha>', 'Explicit full historical commit SHA for ownership policies')
  .option('--out <path>', 'Write preview exclusively outside source and target')
  .action(async options => {
    const { default: workflowCommand } = await import('./commands/workflow.js');
    workflowCommand('plan', options);
  });

workflowMigrateCmd.command('apply')
  .requiredOption('--plan <path>', 'Saved migration preview JSON')
  .requiredOption('--approve <sha256>', 'Exact SHA-256 of the approved preview')
  .option('--cwd <path>', 'Consumer project root')
  .action(async options => {
    const { default: workflowCommand } = await import('./commands/workflow.js');
    workflowCommand('apply', options);
  });

const verifyCmd = program
  .command('verify')
  .description('Execute verification commands and validate version-bound receipts')
  .enablePositionalOptions();

verifyCmd
  .command('run')
  .description('Run a command without shell interpolation and record actual execution evidence')
  .requiredOption('--spec-dir <path>', 'Artifact directory: specs/<name> or qa/<name>')
  .option('--cwd <path>', 'Git worktree root')
  .option('--stage <stage>', 'executing or verification', 'verification')
  .option('--timeout <milliseconds>', 'Execution timeout', '300000')
  .option('--signing-key <path>', 'External Ed25519 private key file')
  .option('--requirement <id>', 'Declared requirement (repeatable)', (value, list) => [...list, value], [])
  .option('--behavior <id>', 'Declared behavior (repeatable)', (value, list) => [...list, value], [])
  .option('--resolves <id>', 'Finding explicitly verified by this run (repeatable)', (value, list) => [...list, value], [])
  .option('--assumption <text>', 'Declared assumption made during verification (repeatable)', (value, list) => [...list, value], [])
  .option('--unverified <text>', 'Explicitly unverified scope item (repeatable)', (value, list) => [...list, value], [])
  .argument('<command>', 'Executable to run, after --')
  .argument('[args...]', 'Executable arguments')
  .passThroughOptions()
  .action(async (command, args, options) => {
    const { default: verifyCommand } = await import('./commands/verify.js');
    await verifyCommand('run', options, command, args);
  });

const reviewCmd = program.command('review')
  .description('Record reviewer judgments, generate anti-cognitive-surrender review briefs, or scaffold A/B taste demos');

reviewCmd
  .command('record')
  .requiredOption('--spec-dir <path>', 'Artifact directory: specs/<name> or qa/<name>')
  .option('--cwd <path>', 'Git worktree root')
  .requiredOption('--task <id>', 'Reviewed task ID')
  .requiredOption('--role <role>', 'Reviewer role, such as standards or spec')
  .requiredOption('--actor <name>', 'Reviewer identity declaration')
  .requiredOption('--verdict <verdict>', 'pass, fail, blocked, changes_requested or needs_context')
  .requiredOption('--report-file <path>', 'Nonempty report relative to the spec')
  .requiredOption('--findings-file <path>', 'Findings ledger: findings/<name>.json')
  .option('--host <host>', 'Reviewer host identifier (optional metadata)')
  .option('--model <model>', 'Reviewer model identifier (optional metadata)')
  .option('--tier <tier>', 'Reviewer model tier: light, standard or strong')
  .option('--identity-source <source>', 'Model identity source: host, declared or unknown')
  .option('--signing-key <path>', 'External Ed25519 private key; unsigned candidates cannot satisfy strict review gates')
  .action(async options => {
    const { default: reviewCommand } = await import('./commands/review.js');
    reviewCommand('record', options);
  });

reviewCmd
  .command('brief')
  .description('Generate an anti-cognitive-surrender review brief (assumptions, unverified scope, Mermaid impact graph, comprehension checks)')
  .requiredOption('--spec-dir <path>', 'Spec directory')
  .option('--base <ref>', 'Git base ref', 'HEAD~1')
  .option('--head <ref>', 'Git head ref or WORKTREE', 'HEAD')
  .option('--out <path>', 'Write rendered Markdown brief to path')
  .option('--json', 'Output JSON brief')
  .option('--cwd <path>', 'Project root')
  .action(async options => {
    const { default: reviewCommand } = await import('./commands/review.js');
    reviewCommand('brief', options);
  });

reviewCmd
  .command('ab-demo')
  .description('Generate an interactive side-by-side HTML A/B demo for subjective UI/UX taste decisions')
  .requiredOption('--spec-dir <path>', 'Spec directory')
  .option('--title <text>', 'Demo page title')
  .option('--label-a <text>', 'Variant A label')
  .option('--label-b <text>', 'Variant B label')
  .option('--file-a <path>', 'HTML fragment file for Variant A')
  .option('--file-b <path>', 'HTML fragment file for Variant B')
  .option('--cwd <path>', 'Project root')
  .action(async options => {
    const { default: reviewCommand } = await import('./commands/review.js');
    reviewCommand('ab-demo', options);
  });

verifyCmd
  .command('live')
  .description('Start optional managed app, run live HTTP/command probes, capture artifacts, tear down cleanly, and write a version-bound receipt')
  .requiredOption('--spec-dir <path>', 'Artifact directory: specs/<name> or qa/<name>')
  .option('--cwd <path>', 'Git worktree root')
  .option('--config <path>', 'Harness config file (default: .loom/harness.json|yaml)')
  .option('--start <command>', 'Managed app executable to start (shell: false)')
  .option('--start-arg <arg>', 'Managed app argument (repeatable)', (value, list) => [...list, value], [])
  .option('--health-url <url>', 'HTTP readiness URL to poll before probes')
  .option('--health-cmd <command>', 'Readiness command to poll before probes')
  .option('--health-arg <arg>', 'Readiness command argument (repeatable)', (value, list) => [...list, value], [])
  .option('--health-timeout <milliseconds>', 'Healthcheck timeout in ms', '15000')
  .option('--probe-url <url>', 'Inline HTTP probe URL')
  .option('--probe-cmd <command>', 'Inline command probe executable')
  .option('--probe-arg <arg>', 'Inline command probe argument (repeatable)', (value, list) => [...list, value], [])
  .option('--stage <stage>', 'executing or verification', 'verification')
  .option('--timeout <milliseconds>', 'Per-probe timeout budget in ms', '120000')
  .option('--signing-key <path>', 'External Ed25519 private key file')
  .option('--requirement <id>', 'Declared requirement (repeatable)', (value, list) => [...list, value], [])
  .option('--behavior <id>', 'Declared behavior (repeatable)', (value, list) => [...list, value], [])
  .option('--resolves <id>', 'Finding explicitly verified by this run (repeatable)', (value, list) => [...list, value], [])
  .option('--assumption <text>', 'Declared assumption made during live run (repeatable)', (value, list) => [...list, value], [])
  .option('--unverified <text>', 'Explicitly unverified scope item (repeatable)', (value, list) => [...list, value], [])
  .action(async (options) => {
    const { default: verifyCommand } = await import('./commands/verify.js');
    await verifyCommand('live', options);
  });

verifyCmd
  .command('check')
  .description('Validate a receipt against the current worktree and optional trusted public key')
  .requiredOption('--receipt <path>', 'Receipt JSON file')
  .option('--spec-dir <path>', 'Explicit artifact root')
  .option('--cwd <path>', 'Git worktree root')
  .option('--public-key <path>', 'Trusted external Ed25519 public key file')
  .option('--require-trusted', 'Reject receipts without a signature from the supplied trusted key')
  .action(async options => {
    const { default: verifyCommand } = await import('./commands/verify.js');
    await verifyCommand('check', options);
  });

program
  .command('dashboard')
  .description('Generate a local HTML team dashboard from evidence and memory')
  .option('--cwd <path>', 'Project root')
  .option('--out <path>', 'Output HTML path', '.loom/reports/team-dashboard.html')
  .option('--spec-dir <path>', 'Filter dashboard by spec directory')
  .option('--limit <n>', 'Max recent evidence and memory items', '10')
  .option('--repos <paths>', 'Comma-separated repository roots to aggregate')
  .option('--web', 'Also write static JSON data and add browser refresh metadata')
  .option('--data-out <path>', 'Dashboard JSON data path')
  .option('--refresh <seconds>', 'Static web dashboard refresh interval', '15')
  .action(async (options) => {
    const { default: dashboardCommand } = await import('./commands/dashboard.js');
    await dashboardCommand(options);
  });

const pluginsCmd = program
  .command('plugins')
  .description('Discover loom plugin manifests and extension points');

pluginsCmd
  .command('list')
  .description('List .loom/plugins/*.json manifests')
  .option('--cwd <path>', 'Project root')
  .option('--dir <path>', 'Plugin manifest directory', '.loom/plugins')
  .option('--json', 'JSON output')
  .action(async (options) => {
    const { default: pluginsCommand } = await import('./commands/plugins.js');
    await pluginsCommand('list', options);
  });

pluginsCmd
  .command('marketplace-template')
  .description('Write a remote MCP marketplace template')
  .option('--cwd <path>', 'Project root')
  .option('--out <path>', 'Marketplace template path', '.loom/marketplace/mcp-marketplace.json')
  .option('--name <name>', 'Marketplace display name')
  .option('--id <id>', 'Remote MCP server id')
  .option('--server-name <name>', 'Remote MCP server display name')
  .option('--url <url>', 'Remote MCP endpoint URL')
  .option('--transport <type>', 'Remote MCP transport', 'streamable-http')
  .option('--force', 'Overwrite an existing template')
  .option('--json', 'JSON output')
  .action(async (options) => {
    const { default: pluginsCommand } = await import('./commands/plugins.js');
    await pluginsCommand('marketplace-template', options);
  });

pluginsCmd
  .command('marketplace-sync')
  .description('Write a local audit plan for a remote MCP marketplace template')
  .option('--cwd <path>', 'Project root')
  .option('--source <path>', 'Marketplace template input path', '.loom/marketplace/mcp-marketplace.json')
  .option('--out <path>', 'Marketplace sync plan output path', '.loom/marketplace/mcp-marketplace.sync.json')
  .option('--audit-out <path>', 'Marketplace sync audit JSONL output path', '.loom/compliance/marketplace-sync.jsonl')
  .option('--json', 'JSON output')
  .action(async (options) => {
    const { default: pluginsCommand } = await import('./commands/plugins.js');
    const result = await pluginsCommand('marketplace-sync', options);
    if (result.plan?.verdict === 'FAIL') process.exitCode = 1;
  });

pluginsCmd
  .command('plan')
  .description('Write a declarative plugin execution plan without loading plugin code')
  .option('--cwd <path>', 'Workspace root', process.cwd())
  .option('--dir <path>', 'Plugin manifest directory', '.loom/plugins')
  .option('--out <path>', 'Output plan path', '.loom/plugins/plugin-plan.json')
  .option('--json', 'JSON output')
  .action(async (options) => {
    const { default: pluginsCommand } = await import('./commands/plugins.js');
    await pluginsCommand('plan', options);
  });

const prCmd = program
  .command('pr')
  .description('Create pull request artifacts from loom state and evidence');

prCmd
  .command('evidence')
  .description('Write a Markdown evidence summary for pull requests')
  .option('--cwd <path>', 'Project root')
  .option('--out <path>', 'Output Markdown path', '.loom/evidence/pr-evidence.md')
  .option('--limit <n>', 'Max evidence records', '50')
  .option('--type <type>', 'Filter by evidence type')
  .option('--risk <risk>', 'Filter by risk: low | medium | high')
  .option('--verdict <verdict>', 'Filter by verdict: PASS | WARN | FAIL')
  .option('--spec-dir <path>', 'Filter by spec directory')
  .option('--raw', 'Include raw compliance records in generated Markdown')
  .option('--hash-artifacts', 'Add sha256 hashes for existing artifact files')
  .action(async (options) => {
    const { default: prCommand } = await import('./commands/pr.js');
    await prCommand('evidence', options);
  });

const policyCmd = program
  .command('policy')
  .description('Enterprise policy checks for sensitive paths, secrets and audit records');

policyCmd
  .command('check')
  .description('Scan files against .loom/policy.json and write a JSONL audit record')
  .option('--cwd <path>', 'Project root')
  .option('--policy <path>', 'Policy file path', '.loom/policy.json')
  .option('--files <csv>', 'Comma-separated files to scan')
  .option('--file <path>', 'Single file to scan')
  .option('--out <path>', 'Audit JSONL output path', '.loom/compliance/policy-audit.jsonl')
  .action(async (options) => {
    const { default: policyCommand } = await import('./commands/policy.js');
    const result = await policyCommand('check', options);
    if (result.verdict === 'FAIL') process.exitCode = 1;
  });

policyCmd
  .command('check-tamper')
  .description('CI guard: detect unauthorized deletions/skips in existing tests or edits to frozen spec contracts')
  .option('--base <ref>', 'Git base reference to diff from', 'HEAD~1')
  .option('--head <ref>', 'Git head reference or WORKTREE', 'HEAD')
  .option('--allow-test-edits', 'Explicitly permit deleting tests or adding .skip/.only')
  .option('--allow-spec-edits', 'Explicitly permit modifying frozen requirements/packets/sources')
  .option('--json', 'JSON output')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: policyCommand } = await import('./commands/policy.js');
    const result = await policyCommand('check-tamper', options);
    if (result.verdict === 'FAIL') process.exitCode = 1;
  });

const issueCmd = program
  .command('issue')
  .description('Import GitHub issue metadata into loom specs');

issueCmd
  .command('import')
  .description('Create specs/<date+slug>/spec.md from a GitHub issue title/body or JSON export')
  .option('--title <text>', 'GitHub issue title (optional when --from-json provides title)')
  .option('--body <text>', 'GitHub issue body')
  .option('--body-file <path>', 'Read GitHub issue body from a file')
  .option('--from-json <path>', 'Read GitHub issue JSON payload (e.g. from gh issue view --json)')
  .option('--capture-source', 'Also capture immutable raw source into sources/SRC-001/v1.txt')
  .option('--number <n>', 'GitHub issue number')
  .option('--url <url>', 'GitHub issue URL')
  .option('--slug <name>', 'Feature slug (default: derived from title)')
  .option('--date <yyyy-mm-dd>', 'Spec date prefix (default: today)')
  .option('--cwd <path>', 'Project root')
  .option('--force', 'Overwrite existing spec.md')
  .action(async (options) => {
    const { default: issueCommand } = await import('./commands/issue.js');
    await issueCommand('import', options);
  });

const feedbackCmd = program
  .command('feedback')
  .description('Ingest real-world feedback signals (issues, PR reviews, Sentry errors, CI logs) into spec sources and failure-signals');

feedbackCmd
  .command('ingest')
  .description('Capture external feedback into sources/FB-nnn and register a linked failure-signal probe skeleton')
  .requiredOption('--spec-dir <path>', 'Target spec directory')
  .option('--source-type <type>', 'github-issue | pr-review | sentry-error | ci-log | ticket', 'ticket')
  .option('--file <path>', 'Read external feedback payload from a file')
  .option('--text <text>', 'Inline feedback payload text')
  .option('--requirement <id>', 'Related REQ-xxx id')
  .option('--behavior <id>', 'Related REQ-xxx-Bnn behavior id', 'REQ-001-B01')
  .option('--locator <url>', 'External URL or ticket locator')
  .option('--expected <json>', 'Expected observation JSON value for the failure signal')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: feedbackCommand } = await import('./commands/feedback.js');
    await feedbackCommand('ingest', options);
  });

const handoffCmd = program
  .command('handoff')
  .description('Write stage/task handoff files and refresh progress.md');

handoffCmd
  .command('write')
  .description('Write a stage or task handoff JSON file')
  .requiredOption('--spec-dir <path>', 'Path to spec directory')
  .option('--cwd <path>', 'Project root')
  .option('--stage <stage>', 'Stage id, e.g. planning')
  .option('--task <id>', 'Task id, e.g. T1')
  .option('--status <status>', 'Handoff status (default: done)', 'done')
  .option('--summary <text>', 'Short handoff summary')
  .option('--artifacts <csv>', 'Comma-separated artifact paths')
  .option('--data <json>', 'Additional JSON object fields')
  .option('--executed-by <json>', 'Optional JSON model identity for executor ({host, model, tier, source})')
  .option('--reviewed-by <json>', 'Optional JSON model identity for reviewer ({host, model, tier, source})')
  .option('--force', 'Override spec lock')
  .action(async (options) => {
    const { default: handoffCommand } = await import('./commands/handoff.js');
    await handoffCommand('write', options);
  });

// ── 方向1 continued: tasks / index / start ──────────────────────────────────

program
  .command('tasks')
  .description('Analyse task file ownership and output safe parallel execution batches')
  .requiredOption('--spec-dir <path>', 'Path to spec directory')
  .option('--cwd <path>', 'Project root')
  .option('--dispatch <task-id>', 'Print JSON spawn arguments for a ready task without starting it')
  .option('--role <role>', 'Dispatch as implementer or reviewer')
  .option('--validate', 'Validate dependencies and file ownership; exit 1 if invalid')
  .action(async (options) => {
    const { default: tasksCommand } = await import('./commands/tasks.js');
    await tasksCommand(options);
  });

program
  .command('index')
  .description('Sync codegraph index when available')
  .option('--cwd <path>', 'Project root')
  .option('--check', 'Check codegraph status when available')
  .option('--no-codegraph', 'Skip codegraph delegation')
  .action(async (options) => {
    const { default: indexCommand } = await import('./commands/index.js');
    await indexCommand(options);
  });

program
  .command('start')
  .description('Print project loom status for pasting into any AI session')
  .option('--cwd <path>', 'Project root')
  .option('--format <mode>', 'Output: paste (default) | full', 'paste')
  .action(async (options) => {
    const { default: startCommand } = await import('./commands/start.js');
    await startCommand(options);
  });

// ── 方向2: 结构化记忆 ───────────────────────────────────────────────────────

const memoryCmd = program
  .command('memory')
  .description('Structured project memory: add, list, export, merge');

memoryCmd
  .command('add')
  .description('Add a memory entry')
  .requiredOption('--type <type>', 'Type: 决策 | 踩坑 | 偏好 | 状态 | adr')
  .requiredOption('--content <text>', 'One-line description')
  .option('--context <text>', 'Background reason (for ADRs)')
  .option('--author <name>', 'Author name')
  .option('--tags <csv>', 'Comma-separated tags')
  .option('--source <text>', 'Source of this memory, e.g. issue, PR, review, session')
  .option('--confidence <number>', 'Confidence from 0 to 1')
  .option('--scope <scope>', 'Applicability scope, e.g. project | spec | file | team')
  .option('--expires-at <iso>', 'Expiration timestamp for temporary memory')
  .option('--spec-dir <path>', 'Related spec directory')
  .option('--pr <id>', 'Related pull request id or URL')
  .option('--commit <sha>', 'Related commit SHA')
  .option('--task <id>', 'Related task id')
  .option('--handoff <path>', 'Related handoff artifact')
  .option('--stage <stage>', 'Related pipeline stage')
  .option('--files <csv>', 'Related file paths')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: memoryCommand } = await import('./commands/memory.js');
    await memoryCommand('add', options);
  });

memoryCmd
  .command('list')
  .description('List memory entries')
  .option('--type <type>', 'Filter by type')
  .option('--author <name>', 'Filter by author')
  .option('--tag <tag>', 'Filter by tag')
  .option('--scope <scope>', 'Filter by applicability scope')
  .option('--stage <stage>', 'Filter by pipeline stage')
  .option('--file <path>', 'Filter by related file path')
  .option('--spec-dir <path>', 'Filter by related spec directory')
  .option('--pr <id>', 'Filter by related pull request')
  .option('--commit <sha>', 'Filter by related commit')
  .option('--task <id>', 'Filter by related task id')
  .option('--handoff <path>', 'Filter by related handoff artifact')
  .option('--include-expired', 'Include expired memory entries')
  .option('--limit <n>', 'Max entries', '20')
  .option('--json', 'JSON output')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: memoryCommand } = await import('./commands/memory.js');
    await memoryCommand('list', options);
  });

memoryCmd
  .command('export')
  .description('Generate MEMORY.md from structured store')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: memoryCommand } = await import('./commands/memory.js');
    await memoryCommand('export', options);
  });

memoryCmd
  .command('merge')
  .description('Merge another store.json (for team collaboration)')
  .requiredOption('--from <path>', 'Path to other store.json')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: memoryCommand } = await import('./commands/memory.js');
    await memoryCommand('merge', options);
  });

memoryCmd
  .command('remove')
  .description('Remove entry by ID')
  .requiredOption('--id <id>', 'Entry ID')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: memoryCommand } = await import('./commands/memory.js');
    await memoryCommand('remove', options);
  });

memoryCmd
  .command('archive')
  .description('Archive a session')
  .requiredOption('--slug <name>', 'Feature slug')
  .option('--file <path>', 'Session content file')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: memoryCommand } = await import('./commands/memory.js');
    await memoryCommand('archive', options);
  });

memoryCmd
  .command('capture-correction')
  .description('Capture a human correction or failure root cause immediately into structured memory')
  .requiredOption('--reason <text>', 'What went wrong / what was corrected')
  .option('--why <text>', 'Why the new approach/rule is required')
  .option('--missing-context <text>', 'What context or constraint was missing')
  .option('--root-cause <key>', 'Stable grouping key for detecting repeated mistakes')
  .option('--stage <stage>', 'Pipeline stage where correction occurred')
  .option('--spec-dir <path>', 'Related spec directory')
  .option('--files <csv>', 'Related files')
  .option('--tags <csv>', 'Additional tags')
  .option('--author <name>', 'Author name')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: memoryCommand } = await import('./commands/memory.js');
    await memoryCommand('capture-correction', options);
  });

memoryCmd
  .command('promote')
  .description('Scan repeated mistakes (>=2 occurrences) or promote a memory entry into a persistent hook, principle, or validator')
  .option('--scan', 'List repeated correction patterns eligible for promotion')
  .option('--min-occurrences <n>', 'Minimum repeat threshold for --scan', '2')
  .option('--id <id>', 'Memory entry ID to promote')
  .option('--root-cause <key>', 'Root cause key to promote')
  .option('--target <kind>', 'Promotion target: hook | principle | validator', 'principle')
  .option('--rule-name <name>', 'Custom rule identifier for hook/validator targets')
  .option('--pattern <regex>', 'Regex pattern for hook/validator enforcement')
  .option('--principle-doc <doc>', 'Principle doc target: security | design | product | constitution', 'security')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: memoryCommand } = await import('./commands/memory.js');
    await memoryCommand('promote', options);
  });

// ── 无人值守巡检（Routines）─────────────────────────────────────────────────

const routineCmd = program
  .command('routine')
  .description('Unattended scheduled/event maintenance routines gated by manual dry-run');

routineCmd
  .command('init')
  .description('Scaffold a .loom/routines/<id>.yaml routine template')
  .requiredOption('--id <id>', 'Routine identifier (lowercase kebab-case)')
  .option('--preset <kind>', 'Preset: dead-code | flaky-tests | docs-sync | dependency-audit | custom', 'dead-code')
  .option('--force', 'Overwrite existing routine file')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: routineCommand } = await import('./commands/routine.js');
    await routineCommand('init', options);
  });

routineCmd
  .command('list')
  .description('List configured routines and dry-run/enabled readiness')
  .option('--json', 'JSON output')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: routineCommand } = await import('./commands/routine.js');
    await routineCommand('list', options);
  });

routineCmd
  .command('dry-run')
  .description('Execute a routine inside an ephemeral isolated worktree and record a dry-run receipt')
  .requiredOption('--id <id>', 'Routine identifier')
  .option('--cwd <path>', 'Git worktree root')
  .action(async (options) => {
    const { default: routineCommand } = await import('./commands/routine.js');
    await routineCommand('dry-run', options);
  });

routineCmd
  .command('enable')
  .description('Enable a routine (requires a fresh passing dry-run matching current definition hash)')
  .requiredOption('--id <id>', 'Routine identifier')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: routineCommand } = await import('./commands/routine.js');
    await routineCommand('enable', options);
  });

routineCmd
  .command('disable')
  .description('Disable a routine')
  .requiredOption('--id <id>', 'Routine identifier')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: routineCommand } = await import('./commands/routine.js');
    await routineCommand('disable', options);
  });

routineCmd
  .command('run')
  .description('Run an enabled routine in an isolated worktree and emit PR evidence (never auto-merges)')
  .requiredOption('--id <id>', 'Routine identifier')
  .option('--keep-worktree', 'Keep the generated worktree branch when changes succeed')
  .option('--cwd <path>', 'Git worktree root')
  .action(async (options) => {
    const { default: routineCommand } = await import('./commands/routine.js');
    await routineCommand('run', options);
  });

routineCmd
  .command('export-ci')
  .description('Generate a GitHub Actions scheduled/event workflow for a dry-run-verified routine')
  .requiredOption('--id <id>', 'Routine identifier')
  .option('--out <path>', 'Workflow output path (default: .github/workflows/loom-routine-<id>.yml)')
  .option('--allow-unverified-draft', 'Explicitly permit exporting before a passing dry-run')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: routineCommand } = await import('./commands/routine.js');
    await routineCommand('export-ci', options);
  });

// ── 跨宿主通用自治长跑（Continue）──────────────────────────────────────────

const continueCmd = program
  .command('continue')
  .description('Host-agnostic autonomous continuation controller (Claude Code / Codex / OpenCode / CI)');

continueCmd
  .command('bind')
  .description('Bind a spec to autonomous continuation for a target host')
  .requiredOption('--spec-dir <path>', 'Spec directory')
  .option('--host <host>', 'claude-code | codex | opencode | ci-headless | generic', 'generic')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: continueCommand } = await import('./commands/continue.js');
    await continueCommand('bind', options);
  });

continueCmd
  .command('status')
  .description('Inspect continuation binding and read-only pipeline readiness')
  .requiredOption('--spec-dir <path>', 'Spec directory')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: continueCommand } = await import('./commands/continue.js');
    await continueCommand('status', options);
  });

continueCmd
  .command('next')
  .description('Plan the next host continuation command or report why execution must stop')
  .requiredOption('--spec-dir <path>', 'Spec directory')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: continueCommand } = await import('./commands/continue.js');
    await continueCommand('next', options);
  });

continueCmd
  .command('pause')
  .description('Pause autonomous continuation for a bound spec')
  .requiredOption('--spec-dir <path>', 'Spec directory')
  .option('--reason <text>', 'Pause reason', 'user paused')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: continueCommand } = await import('./commands/continue.js');
    await continueCommand('pause', options);
  });

continueCmd
  .command('resume')
  .description('Resume autonomous continuation for a paused spec')
  .requiredOption('--spec-dir <path>', 'Spec directory')
  .option('--cwd <path>', 'Project root')
  .action(async (options) => {
    const { default: continueCommand } = await import('./commands/continue.js');
    await continueCommand('resume', options);
  });

// ── 方向3: MCP Server ───────────────────────────────────────────────────────

program
  .command('mcp-serve')
  .description('Start loom MCP server over stdio')
  .option('--help', 'Show MCP configuration examples')
  .action(async (options) => {
    const { default: mcpServe } = await import('./commands/mcp-serve.js');
    await mcpServe(options);
  });

// ── 解析 ────────────────────────────────────────────────────────────────────

program.parse();
