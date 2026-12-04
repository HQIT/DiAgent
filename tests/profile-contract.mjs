/** 验证运行时 profile 的授权边界，名单来自部署契约。 */
import assert from 'node:assert/strict';

export const alwaysDisabled = [
  'session-log-deepseek', 'session-telemetry-otel', 'plugin-package-inventory-deepseek', 'otel',
  'present', 'deliverable-file-references', 'file-reference-local', 'connection', 'file-upload',
  'plan-mode', 'tool-ask-user', 'agent-instructions', 'office-kit', 'tool-office', 'skill-office',
  'tool-web', 'web', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http',
  'ptc-runtime', 'workflow-ptc', 'tool-workflow', 'tool-executor-ptc', 'agent-team', 'tool-agent-team',
  'subagent-fork-in-process', 'tool-subagent-fork', 'goal', 'goal-round-driver', 'command-goal',
  'tool-goal', 'tool-plugin-manager', 'tool-schedule', 'deepseek-account', 'llm-deepseek', 'llm-deepseek-account',
];
export const capabilityPlugins = {
  files: ['tool-fs', 'tool-fs-search', 'tool-working-directory'],
  shell: ['bash-sandbox', 'tool-bash', 'tool-jobs'],
  skills: ['skill', 'skill-filesystem', 'tool-skill'],
  subagents: ['subagent', 'subagent-spawn-in-process', 'tool-subagent', 'tool-subagent-control'],
};

export function assertProfile(rows, enabled = []) {
  const disabled = rows.filter(row => row.disabled).map(row => row.id);
  for (const id of alwaysDisabled) assert.ok(disabled.includes(id), id + ' must be disabled');
  for (const [capability, ids] of Object.entries(capabilityPlugins)) {
    for (const id of ids) {
      const active = enabled.includes(capability) && !(capability === 'subagents' && id === 'tool-subagent');
      assert.equal(disabled.includes(id), !active, id + ' authorization');
    }
  }
  assert.equal(rows.find(row => row.id === 'system-prompt').config.includeHarnessIdentity, false);
  assert.equal(rows.some(row => row.id === 'skill-filesystem' && row.config), enabled.includes('skills'));
  assert.equal(rows.at(-1).insert.some(row => row.id === 'diagent-legacy-shell'), enabled.includes('shell'));
  assert.equal(rows.at(-1).insert.some(row => row.id === 'diagent-task-file-scope'), enabled.includes('files'));
  for (const id of ['schedule', 'plugin-manager', 'config-editor', 'settings', 'commands', 'command-feedback',
    'command-compact', 'user-questions', 'workspace', 'time-context', 'llm', 'llm-pi-ai', 'agent', 'tools',
    'tool-executor-native', 'sandbox', 'approval', 'permission', 'subprocess', 'working-directory', 'fs-sandbox']) {
    assert.ok(!disabled.includes(id), id + ' must remain in the kernel');
  }
}
