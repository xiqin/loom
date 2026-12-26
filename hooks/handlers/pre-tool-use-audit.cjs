const { existsSync, readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

const COMMAND_TOOL_NAMES = new Set(['bash', 'shell', 'powershell', 'cmd', 'terminal', 'run_command']);

// L3: 不可逆或高破坏代价操作（本地毁灭性删除 + 外部发布/外发/计费/权限/破坏性迁移）
const L3_IRREVERSIBLE_RULES = [
  {
    id: 'git-reset-hard',
    pattern: /\bgit\s+reset\s+--hard\b/i,
    reason: 'git reset --hard can discard uncommitted work',
  },
  {
    id: 'git-clean-force',
    pattern: /\bgit\s+clean\s+-[^\n]*[fd][^\n]*\b/i,
    reason: 'git clean -fd can delete untracked files',
  },
  {
    id: 'rm-rf-broad-target',
    pattern: /\brm\s+-[^\n]*[rf][^\n]*\s+(?:\/|~|\*|\.|\.\.|[A-Za-z]:[\\/])/i,
    reason: 'rm -rf against a broad target is destructive',
  },
  {
    id: 'powershell-remove-force-recurse',
    pattern: /\bRemove-Item\b(?=[^\n]*(?:^|\s)-Recurse\b)(?=[^\n]*(?:^|\s)-Force\b)/i,
    reason: 'Remove-Item -Recurse -Force is destructive',
  },
  {
    id: 'windows-del-recursive-quiet',
    pattern: /\b(?:del|erase)\b(?=[^\n]*\/(?:s|q)\b)(?=[^\n]*\/(?:q|s)\b)/i,
    reason: 'recursive quiet deletion is destructive',
  },
  {
    id: 'disk-management',
    pattern: /\b(?:format|diskpart)\b/i,
    reason: 'disk management commands can destroy data',
  },
  {
    id: 'external-publish-or-push',
    pattern: /\b(?:git\s+push\b|npm\s+publish\b|pnpm\s+publish\b|yarn\s+publish\b|gh\s+release\s+create\b|docker\s+push\b)/i,
    reason: 'External publish/push is irreversible and visible outside the local workspace',
  },
  {
    id: 'destructive-db-migration',
    pattern: /\b(?:DROP\s+(?:TABLE|DATABASE)\b|TRUNCATE\s+TABLE\b|prisma\s+migrate\s+reset\b|prisma\s+db\s+push\s+--force-reset\b)/i,
    reason: 'Destructive database schema or data operation is irreversible',
  },
  {
    id: 'iam-or-permission-mutation',
    pattern: /\b(?:chmod\s+(?:-R\s+)?777\b|aws\s+iam\b|gcloud\s+iam\b|kubectl\s+delete\b)/i,
    reason: 'IAM, broad permission, or cluster deletion action is high-risk and irreversible',
  },
  {
    id: 'external-mutating-webhook',
    pattern: /\b(?:curl|Invoke-RestMethod)\b(?=[^\n]*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|-Method\s+(?:POST|PUT|PATCH|DELETE)))(?![^\n]*(?:127\.0\.0\.1|localhost|\[::1\]))/i,
    reason: 'Mutating HTTP request to a non-loopback external endpoint may trigger irreversible side effects',
  },
];

// L2: 跨模块契约/依赖/资源成本变动（允许执行但必须显式审计告警）
const L2_CONTRACT_RULES = [
  {
    id: 'dependency-mutation',
    pattern: /\b(?:npm\s+(?:install|i|add|uninstall)\b|pnpm\s+(?:add|install|remove)\b|yarn\s+(?:add|remove)\b|pip\s+install\b|cargo\s+add\b)/i,
    reason: 'Dependency installation/removal modifies project supply-chain contract',
  },
  {
    id: 'branch-force-delete',
    pattern: /\bgit\s+branch\s+-D\b/i,
    reason: 'Force-deleting a local branch can drop unmerged commits',
  },
];

function getToolName(payload = {}) {
  const raw = payload.toolName ?? payload.tool ?? payload.name ?? payload.params?.tool ?? payload.input?.tool;
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') return raw.name ?? raw.id;
  return '';
}

function getCommand(payload = {}) {
  return payload.command
    ?? payload.input?.command
    ?? payload.arguments?.command
    ?? payload.params?.command
    ?? payload.toolInput?.command
    ?? '';
}

function getProjectRoot(payload = {}) {
  const raw = payload.projectRoot ?? payload.project_root ?? payload.cwd ?? payload.root;
  return typeof raw === 'string' && raw.trim() ? resolve(raw.trim()) : null;
}

function compileRuleList(entries, reversibility, defaultPrefix) {
  if (!Array.isArray(entries)) return [];
  const compiled = [];
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    const pattern = typeof item === 'string' ? item : item?.pattern;
    const id = (typeof item === 'object' && item?.id) ? item.id : `${defaultPrefix}-${i + 1}`;
    if (typeof pattern !== 'string' || !pattern.trim()) continue;
    try {
      compiled.push({
        id: String(id),
        pattern: new RegExp(pattern, 'i'),
        reason: (typeof item === 'object' && item?.reason) || `Custom ${reversibility} policy rule: ${id}`,
        reversibility,
      });
    } catch {
      // Ignore malformed custom regex rather than breaking hook execution.
    }
  }
  return compiled;
}

function loadPolicyReversibilityRules(projectRoot) {
  if (!projectRoot) return { l3: [], l2: [], l1Allow: [] };
  const path = join(projectRoot, '.loom', 'policy.json');
  if (!existsSync(path)) return { l3: [], l2: [], l1Allow: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    const rev = parsed?.reversibility || parsed?.reversibilityRules || {};
    return {
      l3: compileRuleList(rev.l3 || rev.L3, 'L3', 'policy-l3'),
      l2: compileRuleList(rev.l2 || rev.L2, 'L2', 'policy-l2'),
      l1Allow: compileRuleList(rev.l1Allow || rev.L1Allow || rev.allow, 'L1', 'policy-l1'),
    };
  } catch {
    return { l3: [], l2: [], l1Allow: [] };
  }
}

function loadPromotedRules(projectRoot) {
  if (!projectRoot) return [];
  const path = join(projectRoot, '.loom', 'hooks', 'promoted-rules.json');
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed?.rules)) return [];
    const compiled = [];
    for (const r of parsed.rules) {
      if (typeof r?.id === 'string' && typeof r?.pattern === 'string') {
        try {
          compiled.push({
            id: r.id,
            pattern: new RegExp(r.pattern, 'i'),
            reason: r.reason || `Promoted guard rule: ${r.id}`,
            reversibility: r.reversibility === 'L2' ? 'L2' : 'L3',
          });
        } catch {
          // Ignore malformed promoted regex rather than breaking hook execution.
        }
      }
    }
    return compiled;
  } catch {
    return [];
  }
}

function isCommandTool(toolName) {
  if (!toolName) return false;
  const normalized = String(toolName).toLowerCase();
  return COMMAND_TOOL_NAMES.has(normalized) || normalized.includes('bash') || normalized.includes('shell');
}

function hasExplicitApproval(payload = {}) {
  return payload.approved === true
    || payload.confirmed === true
    || payload.userApproved === true
    || payload.permission?.approved === true;
}

function classifyCommand(command, { projectRoot = null } = {}) {
  const text = String(command || '');
  const promoted = loadPromotedRules(projectRoot);
  const policyRev = loadPolicyReversibilityRules(projectRoot);
  for (const rule of [...L3_IRREVERSIBLE_RULES, ...policyRev.l3, ...promoted.filter(r => r.reversibility === 'L3')]) {
    if (rule.pattern.test(text)) return { ...rule, reversibility: 'L3', risk: 'high' };
  }
  if (policyRev.l1Allow.some(rule => rule.pattern.test(text))) {
    return null;
  }
  for (const rule of [...L2_CONTRACT_RULES, ...policyRev.l2, ...promoted.filter(r => r.reversibility === 'L2')]) {
    if (rule.pattern.test(text)) return { ...rule, reversibility: 'L2', risk: 'medium' };
  }
  return null;
}

function run({ event, payload = {} } = {}) {
  const toolName = getToolName(payload);
  const command = getCommand(payload);

  if (event && event !== 'PreToolUse') {
    return { status: 'skipped', message: `pre-tool-use-audit only handles PreToolUse, got ${event}` };
  }

  if (!isCommandTool(toolName) || !command) {
    return { status: 'ok', risk: 'low', reversibility: 'L1', message: 'No shell command to audit' };
  }

  const matchedRule = classifyCommand(String(command), { projectRoot: getProjectRoot(payload) });
  if (!matchedRule) {
    return { status: 'ok', risk: 'low', reversibility: 'L1', tool: toolName };
  }

  if (matchedRule.reversibility === 'L2') {
    return {
      status: 'warned',
      risk: 'medium',
      reversibility: 'L2',
      rule: matchedRule.id,
      reason: matchedRule.reason,
      tool: toolName,
      command: String(command),
      message: `${matchedRule.reason}. Audited under L2 contract/cost tier.`,
    };
  }

  const decision = {
    status: hasExplicitApproval(payload) ? 'warned' : 'blocked',
    risk: 'high',
    reversibility: 'L3',
    rule: matchedRule.id,
    reason: matchedRule.reason,
    tool: toolName,
    command: String(command),
    message: `${matchedRule.reason}. Require explicit user confirmation before running this command.`,
  };

  if (decision.status === 'warned') {
    console.warn(`[loom:hook:pre-tool-use-audit] approved high-risk command: ${matchedRule.id}`);
  }

  return decision;
}

module.exports = run;
module.exports.run = run;
module.exports.classifyCommand = classifyCommand;
module.exports.loadPromotedRules = loadPromotedRules;
module.exports.loadPolicyReversibilityRules = loadPolicyReversibilityRules;
