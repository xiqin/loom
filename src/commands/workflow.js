import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadWorkflow, workflowVersion } from '../core/workflow-contract.js';
import { applyWorkflowMigration, planWorkflowMigration, writeMigrationPlan } from '../core/workflow-migration.js';

export default function workflowCommand(action, options) {
  const root = resolve(options.cwd || process.cwd());
  try {
    let result;
    if (action === 'check') {
      const workflow = loadWorkflow(root, { requirePipelines: false });
      if (!workflow) throw new Error('No consumer .loom/workflow.yaml found; nothing was initialized');
      result = {
        ok: true, workflow_version: workflowVersion(workflow),
        pipelines: Object.keys(workflow.pipelines),
        host_tool: workflow.host_tool || null,
        capability_basis: 'repository-adapter-declarations-only'
      };
    } else if (action === 'plan') {
      const plan = planWorkflowMigration({
        projectRoot: root, sourceDir: options.source, targetDir: options.target,
        pipelineType: options.type, baseline: options.baseline
      });
      const path = options.out ? writeMigrationPlan(plan, options.out) : null;
      result = path ? { ok: true, plan_file: path, approval_sha256: plan.approval_sha256 } : plan;
    } else if (action === 'apply') {
      result = applyWorkflowMigration({
        projectRoot: root, plan: JSON.parse(readFileSync(resolve(root, options.plan), 'utf8')),
        approvalSha256: options.approve
      });
    } else throw new Error(`Unknown workflow action: ${action}`);
    console.log(JSON.stringify(result, null, 2));
    return result;
  } catch (error) {
    console.error(`Workflow ${action} failed: ${error.message}`);
    process.exitCode = 1;
    return { ok: false, error: error.message };
  }
}
