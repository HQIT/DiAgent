/** 为 Task 和 Chat 生成私有的 DSH profile，按入口保留既有能力规则。 */
import { lstat, mkdir, readFile, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStreamableHttpTransport, TaskConfigError, taskFileTools, type TaskConfig } from '../task/config.js';
import type { ChatHistoryMessage } from './plugins/chat-history.js';

const sharedDisabled = [
  'session-log-deepseek', 'session-telemetry-otel', 'plugin-package-inventory-deepseek', 'otel',
  'present', 'deliverable-file-references', 'file-reference-local', 'connection', 'file-upload',
  'plan-mode', 'tool-ask-user', 'agent-instructions', 'office-kit', 'tool-office', 'skill-office',
  'tool-web', 'web', 'web-search-deepseek', 'web-deepseek-api', 'web-fetch-http',
  'ptc-runtime', 'workflow-ptc', 'tool-workflow', 'tool-executor-ptc', 'agent-team', 'tool-agent-team',
  'subagent-fork-in-process', 'tool-subagent-fork', 'goal', 'goal-round-driver', 'command-goal',
  'tool-goal', 'tool-plugin-manager', 'tool-schedule', 'deepseek-account', 'llm-deepseek', 'llm-deepseek-account',
];

interface ProfileSettings {
  model: TaskConfig['model'];
  compaction?: TaskConfig['compaction'];
  personaPrefix: string;
  skillRoots: readonly string[];
  hasShell: boolean;
  hasFiles?: boolean;
  hasSkills?: boolean;
  hasNamedSubagents?: boolean;
  hasLegacySubagents?: boolean;
  hasSubagentMcp?: boolean;
  maxParallelToolCalls?: number;
}

interface ChatProfileConfig {
  model: TaskConfig['model'];
  personaPrefix: string;
  temperature: number;
  skillsDir: string;
  skillNames: string[];
  toolIds: string[];
  mcpPlugins: ReturnType<typeof mcpProfileRows>;
  mcpToolIds?: string[];
  history: ChatHistoryMessage[];
  streamText: boolean;
  stepLimit: number;
  maxToolRounds?: number;
}

function localPlugin(name: string, config?: object): object {
  return {
    id: 'diagent-' + name,
    name: fileURLToPath(new URL('./plugins/' + name + '.js', import.meta.url)),
    ...(config === undefined ? {} : { config }),
  };
}

async function writeProfile(
  home: string, entry: 'task' | 'chat', settings: ProfileSettings, plugins: readonly object[],
): Promise<string> {
  const { model, personaPrefix, skillRoots, hasShell } = settings;
  const modelRow = modelProfileRow(model);
  const thresholdRatio = settings.compaction?.thresholdRatio ?? 0.85;
  const headroomTokens = settings.compaction?.headroomTokens ?? (model.contextWindow === undefined
    ? undefined : Math.min(65536, Math.floor(model.contextWindow * 0.12)));
  const sharedRows = [
    // 默认延后到 85% 压力再压缩；预留窗口的 12%，并保留大窗口的 64K 上限。
    ...(model.contextWindow === undefined && settings.compaction === undefined ? [] : [{
      id: 'compaction-basic', config: {
        thresholdRatio, headroomTokens,
        // DSH 默认以 headroom 作为摘要输出上限，并要求默认 16% 保留比例低于触发比例。
        ...(headroomTokens === 0 ? { maxTokens: 65536 } : {}),
        ...(thresholdRatio <= 0.16 ? { retainRatio: thresholdRatio / 2 } : {}),
        ...(settings.compaction?.auto === undefined ? {} : { auto: settings.compaction.auto }),
      },
    }]),
    // Cordis 的配置补丁替换整个对象，必须保留 SDK 的空初始 Agent 列表。
    ...(settings.maxParallelToolCalls === undefined ? [] : [{ id: 'agent-loop', config: {
      agents: [], maxParallelToolCalls: settings.maxParallelToolCalls,
    } }]),
    { id: 'system-prompt', config: { personaPrefix, includeHarnessIdentity: false } },
    ...(settings.hasSkills ? [{ id: 'skill-filesystem', config: {
      includeDefaultRoots: false, customSkillDirs: skillRoots, watch: false,
    } }] : []),
    ...(hasShell ? [
      { id: 'bash-sandbox', config: { maxTimeoutMs: 1_800_000 } },
      // 旧 shell 超时必须终止命令，底层 Bash 工具不能转入后台。
      { id: 'tool-bash', config: { promoteOnTimeout: false } },
    ] : []),
  ];
  const disabled = [
    ...sharedDisabled,
    ...(!settings.hasFiles ? ['tool-fs', 'tool-fs-search', 'tool-working-directory'] : []),
    ...(!hasShell ? ['bash-sandbox', 'tool-bash', 'tool-jobs'] : []),
    ...(!settings.hasSkills ? ['skill', 'skill-filesystem', 'tool-skill'] : []),
    ...(settings.hasNamedSubagents ? ['tool-subagent'] : settings.hasLegacySubagents ? []
      : ['subagent', 'subagent-spawn-in-process', 'tool-subagent', 'tool-subagent-control']),
    ...(settings.hasSubagentMcp ? ['mcp-resources'] : []),
  ].map(id => ({ id, disabled: true }));
  const rows = entry === 'task' ? [...disabled, ...sharedRows, modelRow] : [modelRow, ...sharedRows, ...disabled];
  const file = join(home, entry + '.cordis.yml');
  // JSON 是 YAML 的子集，序列化可保留路径、提示词等字段里的换行和引号。
  await writeFile(file, JSON.stringify([...rows, { insert: plugins }]), { mode: 0o600 });
  return file;
}

/** 使用本次运行选中的模型配置生成 DSH 的 OpenAI 兼容路由。 */
export function modelProfileRow(model: TaskConfig['model']): object {
  return { id: 'llm-pi-ai', config: { providers: { 'diagent-model': {
    apiKeyEnv: 'DIAGENT_MODEL_API_KEY',
    api: 'openai-completions',
    baseURL: model.baseURL,
    compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
    models: [{
      id: model.name, contextWindow: model.contextWindow,
      ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
      ...(model.inputModalities ? { input: model.inputModalities } : {}),
    }],
  } } } };
}

/** 建立本轮私有的 Skill 视图，DSH 只发现显式指定的目录。 */
export async function selectedSkillRoots(
  skillsDir: string, skillNames: string[], home: string, viewName = 'selected-skills',
): Promise<string[]> {
  if (skillNames.length === 0) return [];
  if (!viewName || ['.', '..'].includes(viewName) || /[\\/]/.test(viewName)
      || skillNames.some(name => !name || ['.', '..'].includes(name) || /[\\/:]/.test(name))) {
    throw new TaskConfigError('Selected skill view requires single directory names');
  }
  const selectedRoot = join(home, viewName);
  await mkdir(selectedRoot, { recursive: true });
  const root = await lstat(selectedRoot);
  if (root.isSymbolicLink() || !root.isDirectory()) throw new TaskConfigError('Selected skill view is invalid');
  const entries = await readdir(selectedRoot, { withFileTypes: true });
  if (entries.some(entry => !entry.isSymbolicLink() || !skillNames.includes(entry.name))) {
    throw new TaskConfigError('Selected skill view contains an unexpected entry');
  }
  for (const name of skillNames) {
    const directory = join(skillsDir, name);
    try {
      if (!(await stat(join(directory, 'SKILL.md'))).isFile()) throw new Error('Not a file');
    } catch {
      throw new TaskConfigError('Selected skill has no readable SKILL.md: ' + name);
    }
    const target = join(selectedRoot, name);
    try {
      await symlink(directory, target, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // 恢复只复用仍指向原授权目录的链接，不删除或覆盖无法核对的既有文件。
      if (!(await lstat(target)).isSymbolicLink() || await realpath(target) !== await realpath(directory)) {
        throw new TaskConfigError('Selected skill view changed during resume');
      }
    }
  }
  return [selectedRoot];
}

async function mcpRows(path: string | undefined) {
  if (!path) return [];
  let servers: unknown;
  try {
    servers = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  } catch {
    throw new TaskConfigError('Cannot read or parse MCP config: ' + path);
  }
  return mcpProfileRows(servers);
}

/** 将已授权的 Streamable HTTP 连接转换成 DSH 插件配置。 */
export function mcpProfileRows(servers: unknown) {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    throw new TaskConfigError('MCP config must be a server map');
  }
  return Object.entries(servers).map(([name, server]) => {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name) || !server || typeof server !== 'object'
      || Array.isArray(server) || !isStreamableHttpTransport(server.transport)
      || typeof server.url !== 'string' || !URL.canParse(server.url)
      || !['http:', 'https:'].includes(new URL(server.url).protocol)) {
      throw new TaskConfigError('Unsupported MCP configuration for server ' + name + '; expected Streamable HTTP');
    }
    if (server.headers != null && (typeof server.headers !== 'object' || Array.isArray(server.headers)
      || !Object.values(server.headers).every(value => typeof value === 'string'))) {
      throw new TaskConfigError('MCP headers must be strings for server ' + name);
    }
    return {
      id: 'diagent-mcp-' + name,
      name: '@deepseek-ai/dsh-mcp-client',
      config: {
        serverName: name,
        transport: 'streamable-http' as const,
        url: server.url,
        headers: (server.headers ?? undefined) as Record<string, string> | undefined,
        failOnStartupError: true,
      },
    };
  });
}

async function namedSubagentProfile(config: TaskConfig, home: string, personaPrefix: string, runDirectory: string) {
  const rootPreset = 'diagent-task-root';
  const roles = await Promise.all(config.subagents.map(async role => {
    const skillRoots = await selectedSkillRoots(
      role.skillsDir ? resolve(config.workspace, role.skillsDir) : config.skillsDir,
      role.skillNames, home, 'selected-skills-' + role.name,
    );
    const mcp = role.mcpConfigPath ? await mcpRows(resolve(config.workspace, role.mcpConfigPath)) : [];
    if (role.mcpConfigPath && mcp.length === 0) {
      throw new TaskConfigError('Subagent MCP configuration has no servers: ' + role.name);
    }
    return {
      ...role, preset: 'diagent-role-' + role.name, toolName: 'delegate_' + role.name,
      resources: { skillRoots, mcp: mcp.map(row => row.config) },
    };
  }));
  const menu = roles.map(role => `- ${role.toolName} — ${role.description}`).join('\n');
  const rootPersona = personaPrefix + '\n\n可委托的子 Agent：\n' + menu;
  const presetRow = (id: string, prefix: string): object => ({
    id, name: '@deepseek-ai/dsh-agent-preset',
    config: { id, plugins: [{ name: '@deepseek-ai/dsh-persona', config: { prefix } }] },
  });
  return {
    plugins: [
      { id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: { default: rootPreset } },
      { id: rootPreset, name: '@deepseek-ai/dsh-agent-preset', config: { id: rootPreset, plugins: [] } },
      ...roles.flatMap(role => [
        presetRow(role.preset, role.prompt + (config.appendOutputDirHint === false ? '' : '\n\n本次任务的产物目录：' + runDirectory)),
        { id: role.toolName, name: '@deepseek-ai/dsh-tool-subagent',
          config: { provider: 'spawn', agentPreset: role.preset, toolName: role.toolName, maxDepth: 1 } },
      ]),
    ],
    personaPrefix: rootPersona,
    tools: [...roles.map(role => role.toolName), 'wait_agent'],
    toolIdsByPreset: Object.fromEntries(roles.map(role => [role.preset, role.toolIds.filter(id => id !== 'mcp')])),
    resourcesByPreset: Object.fromEntries(roles.map(role => [role.preset, role.resources])),
  };
}

/**
 * 在本次运行的 DSH home 写入 profile 补丁。
 * @param home - 由调用方创建并清理的任务私有目录。
 * @returns 启动 DSH 时加载的补丁路径。
 * @throws TaskConfigError 指定的 Skill 不可用，或 MCP 配置无效。
 */
export async function writeTaskProfile(config: TaskConfig, home: string, runDirectory: string, budgetMarker?: string, traceStreamTokens = false): Promise<string> {
  const hasSkill = config.toolIds === undefined || config.toolIds.includes('skill');
  const primarySkillRoots = !hasSkill ? []
    : config.skillNames.length === 0 ? (config.subagents.length || config.extraSkillRoots?.length ? [] : [config.skillsDir])
      : await selectedSkillRoots(config.skillsDir, config.skillNames, home);
  if (config.extraSkillRoots?.length && (!config.toolIds?.includes('skill') || config.subagents.length)) {
    throw new TaskConfigError('Extra skill roots require an exclusive task skill grant');
  }
  const skillRoots = [...primarySkillRoots, ...(config.extraSkillRoots ?? [])];
  const authorizedSkillReadRoots = [
    ...primarySkillRoots,
    ...(hasSkill ? config.skillNames.map(name => join(config.skillsDir, name)) : []),
    ...config.subagents.filter(role => role.toolIds.includes('skill')).flatMap(role => {
      const roleSkillsDir = role.skillsDir ? resolve(config.workspace, role.skillsDir) : config.skillsDir;
      return role.skillNames.map(name => join(roleSkillsDir, name));
    }),
  ];
  const mcpPlugins = config.workerMcp ? [{
    id: 'diagent-mcp-dios', name: '@deepseek-ai/dsh-mcp-client',
    config: { serverName: 'dios', transport: 'stdio', command: 'python3',
      args: ['-I', '-m', 'dios_sdk.mcp', '--socket', config.workerMcp.socket, '--instance', config.workerMcp.session],
      toolCallTimeoutMs: 610_000, reconnect: { enabled: false }, failOnStartupError: true },
  }] : await mcpRows(config.mcpConfigPath);
  if (config.toolIds?.includes('mcp') && mcpPlugins.length === 0) {
    throw new TaskConfigError('task.tool_selection mcp requires at least one configured MCP server');
  }
  const plugins: object[] = [...mcpPlugins];
  if (traceStreamTokens) plugins.push(localPlugin('task-trace-stream'));
  if (config.hostTools?.length) plugins.push(localPlugin('host-tools', {
    url: new URL('/tools/call', config.model.baseURL).href, grant: config.model.apiKey, tools: config.hostTools,
  }));
  // DSH 在原生 Windows 上提供 PowerShell，Linux 镜像才是本工具的交付环境。
  const hasShell = process.platform === 'linux' && (config.toolIds === undefined || config.toolIds.includes('shell'));
  if (hasShell) plugins.push(localPlugin('legacy-shell', config.toolIds && { bashDelegationOnly: true }));
  if (hasShell && config.shellGuard?.enabled !== false) plugins.push(localPlugin('shell-guard', {
    workspace: config.workspace,
    protectedRoots: [...new Set([...authorizedSkillReadRoots, ...(config.extraSkillRoots ?? []),
      ...(config.readOnlyPaths ?? []), ...(config.protocolDir ? [config.protocolDir] : [])])],
  }));
  const hasFiles = config.toolIds === undefined || config.toolIds.some(id => taskFileTools.includes(id))
    || config.subagents.some(role => role.toolIds.some(id => taskFileTools.includes(id)));
  if (hasFiles) {
    plugins.push(localPlugin('task-file-scope', {
      workspace: config.workspace,
      readOnlyRoots: [...new Set([...authorizedSkillReadRoots, ...(config.extraSkillRoots ?? []), ...(config.readOnlyPaths ?? [])])],
    }));
  }
  // 循环熔断先于预算检查，确保同一步的终态原因稳定。
  if (config.loopGuard?.enabled !== false) plugins.push(localPlugin('loop-guard', config.loopGuard ?? {}));
  plugins.push(localPlugin('model-request', {
    temperature: config.temperature,
    stepLimit: config.stepLimit, limitMessage: 'Task exceeded its configured step limit',
    ...(budgetMarker ? { budgetMarker } : {}),
  }));
  let selectedMcpTools: string[] | undefined;
  if (mcpPlugins.length > 0 && config.mcpToolNames.length > 0) {
    const serverNames = mcpPlugins.map(plugin => plugin.config.serverName);
    // DSH 对原名做拼接和有损归一化。只接受能唯一对应原名的配置。
    if (serverNames.some(name => name.endsWith('_') || name.includes('__'))) {
      throw new TaskConfigError('Explicit MCP tool lists require unambiguous server names');
    }
    const toolNames = serverNames.flatMap(server => config.mcpToolNames.map(tool => `mcp__${server}__${tool}`));
    if (toolNames.some(name => name.length > 64 || /[^A-Za-z0-9_-]/.test(name) || /_[a-f0-9]{12}$/.test(name))) {
      throw new TaskConfigError('Explicit MCP tool lists require names that DSH can represent without normalization or alias ambiguity');
    }
    selectedMcpTools = toolNames;
  }
  const outputPath = relative(config.workspace, runDirectory);
  // 协议目录在 Shell 沙箱中只读，不能作为模型的文件交付位置。
  const hintConfig = outputPath === '..' || outputPath.startsWith('..' + sep) || isAbsolute(outputPath)
    ? { ...config, appendOutputDirHint: false } : config;
  const personaPrefix = hintConfig.appendOutputDirHint !== false
    && (config.toolIds === undefined || config.toolIds.includes('shell') || config.toolIds.includes('write'))
    ? config.systemPrompt + '\n\n本次任务的文件产物请写到：' + runDirectory
    : config.systemPrompt;
  const namedSubagents = config.subagents.length
    ? await namedSubagentProfile(hintConfig, home, personaPrefix, runDirectory) : undefined;
  if (namedSubagents) {
    plugins.push(...namedSubagents.plugins);
    plugins.push(localPlugin('task-agent-resources', {
      root: { skillRoots, mcp: [] }, children: namedSubagents.resourcesByPreset,
      rootMcpServerNames: mcpPlugins.map(row => row.config.serverName),
    }));
  }
  if (config.toolIds !== undefined || namedSubagents) {
    plugins.push(localPlugin('tool-selection', {
      toolIds: config.toolIds && [...new Set([...config.toolIds, ...(selectedMcpTools ?? []), ...(namedSubagents?.tools ?? [])])],
      mcpServerNames: selectedMcpTools === undefined ? mcpPlugins.map(plugin => plugin.config.serverName) : [],
      subagentTools: namedSubagents?.toolIdsByPreset,
    }));
  }
  if (config.toolIds === undefined && selectedMcpTools !== undefined) {
    plugins.push(localPlugin('mcp-tool-selection', { toolNames: selectedMcpTools }));
  }
  if (config.maxToolRounds !== undefined) {
    plugins.push(localPlugin('tool-round-limit', { maxToolRounds: config.maxToolRounds }));
  }
  if (config.isDiosEventPublishingEnabled) {
    plugins.unshift(localPlugin('publish-event'));
  }
  return writeProfile(home, 'task', {
    compaction: config.compaction,
    model: config.model, skillRoots: namedSubagents ? [] : skillRoots, hasShell, hasNamedSubagents: Boolean(namedSubagents),
    hasLegacySubagents: config.toolIds === undefined && !namedSubagents,
    hasFiles,
    hasSkills: config.toolIds === undefined || config.toolIds.includes('skill')
      || config.subagents.some(role => role.toolIds.includes('skill')),
    // 子角色只订阅 MCP 工具。资源读取工具会绕过全局名单并注册到该会话。
    hasSubagentMcp: config.subagents.some(role => role.toolIds.includes('mcp')),
    personaPrefix: namedSubagents?.personaPrefix ?? personaPrefix,
    maxParallelToolCalls: config.maxParallelToolCalls,
  }, plugins);
}

/** 用已校验的模型路由、工具选择与会话历史生成一轮 Chat 的私有 DSH 补丁。 */
export async function writeChatProfile(config: ChatProfileConfig, home: string): Promise<string> {
  const { model, personaPrefix, temperature, toolIds, mcpPlugins, mcpToolIds, history, streamText, stepLimit, maxToolRounds } = config;
  const hasSkills = toolIds.includes('skill');
  const skillRoots = hasSkills ? await selectedSkillRoots(config.skillsDir, config.skillNames, home) : [];
  const hasShell = toolIds.includes('shell');
  const plugins = [
    ...mcpPlugins,
    ...(hasShell ? [localPlugin('legacy-shell', { bashDelegationOnly: true })] : []),
    ...(toolIds.includes('publish_event') ? [localPlugin('publish-event')] : []),
    localPlugin('tool-selection', { toolIds: mcpToolIds ? [...toolIds, ...mcpToolIds] : toolIds,
      mcpServerNames: mcpToolIds ? [] : mcpPlugins.map(plugin => plugin.config.serverName) }),
    ...(history.length > 0 ? [localPlugin('chat-history', { history, personaPrefix })] : []),
    ...(streamText ? [localPlugin('chat-stream')] : []),
    ...(maxToolRounds === undefined ? [] : [localPlugin('tool-round-limit', { maxToolRounds })]),
    localPlugin('model-request', { temperature, stepLimit }),
  ];
  return writeProfile(home, 'chat', { model, personaPrefix, skillRoots, hasShell, hasSkills }, plugins);
}
