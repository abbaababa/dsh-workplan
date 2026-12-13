// 11.2.0 宿主能力探测：不假设宿主版本，有什么能力用什么，缺失时稳健回退。

import type { Agent, DshContext } from './host-types.js';

export interface HostCapabilities {
  subagents: boolean;
  capacity: boolean;
  outputSchema: boolean;
  agentOptions: boolean;
  depthLimit: boolean;
  sendMessage: boolean;
  selectModel: boolean;
  tokenMeter: boolean;
  toolRestrict: boolean;
  toolGuard: boolean;
  userQuestions: boolean;
  sandbox: boolean;
  workspaceChanges: boolean;
  sessions: boolean;
  llm: boolean;
  webServer: boolean;
  systemPrompt: boolean;
  tools: boolean;
}

function hasMethod(value: unknown, name: string): boolean {
  return !!value && typeof value === 'object' && typeof (value as Record<string, unknown>)[name] === 'function';
}

export function probeCapabilities(ctx: DshContext): HostCapabilities {
  const subagents = ctx.get('subagents') as
    | (Record<string, unknown> & {
        getProvider?: (name: string) => { capabilities?: Record<string, unknown> } | undefined;
      })
    | undefined;
  const questions = ctx.get('userQuestions') as Record<string, unknown> | undefined;
  const sandbox = ctx.get('sandbox') as Record<string, unknown> | undefined;
  const changes = ctx.get('workspaceChanges') as Record<string, unknown> | undefined;
  const tokenMeter = ctx.get('tokenMeter') as Record<string, unknown> | undefined;
  const hasSubagents = hasMethod(subagents, 'startActivation');
  let spawnCaps: Record<string, unknown> | undefined;
  if (hasSubagents && typeof subagents?.getProvider === 'function') {
    try {
      spawnCaps = subagents.getProvider('spawn')?.capabilities;
    } catch {
      spawnCaps = undefined;
    }
  }
  return {
    subagents: hasSubagents,
    capacity: hasMethod(subagents, 'capacityOf'),
    outputSchema: hasSubagents && (spawnCaps === undefined || spawnCaps.outputSchema === true),
    agentOptions: hasSubagents && (spawnCaps === undefined || spawnCaps.agentOptions === true),
    depthLimit: hasSubagents && spawnCaps?.depthLimit === true,
    sendMessage: hasMethod(subagents, 'sendMessage'),
    selectModel: hasMethod(subagents, 'selectModel'),
    tokenMeter: hasMethod(tokenMeter, 'contextPressure') || hasMethod(tokenMeter, 'measure'),
    toolRestrict: hasMethod(ctx.tools, 'restrict'),
    toolGuard: hasMethod(ctx.tools, 'guard'),
    userQuestions: hasMethod(questions, 'ask') || hasMethod(questions, 'askTimed'),
    sandbox: hasMethod(sandbox, 'confine'),
    workspaceChanges: hasMethod(changes, 'summary') || hasMethod(changes, 'diff'),
    sessions: hasMethod(ctx.get('sessions'), 'get'),
    llm: hasMethod(ctx.llm, 'stream'),
    webServer: hasMethod(ctx.get('webServer'), 'register'),
    systemPrompt: hasMethod(ctx.systemPrompt, 'section'),
    tools: hasMethod(ctx.tools, 'register'),
  };
}

export function hostCapacity(
  ctx: DshContext,
  agent: Agent | undefined,
  configured: number | 'auto',
  max = 8,
): number {
  const subagents = ctx.get('subagents') as
    | { capacityOf?: (caller: Agent) => { running: number; limit: number } }
    | undefined;
  let available = 2;
  if (agent && subagents && typeof subagents.capacityOf === 'function') {
    try {
      const capacity = subagents.capacityOf(agent);
      available = Math.max(1, Math.floor(capacity.limit) - Math.max(0, Math.floor(capacity.running)));
    } catch {
      available = 2;
    }
  }
  if (typeof configured === 'number') {
    available = Math.min(available, Math.max(1, Math.floor(configured)));
  }
  return Math.max(1, Math.min(max, available));
}

export function capabilityNotes(caps: HostCapabilities): string[] {
  const notes: string[] = [];
  if (!caps.subagents) notes.push('宿主没有 subagents 服务：无法派子代理，计划只能停在待执行');
  if (!caps.capacity) notes.push('宿主没有 capacityOf：并发按配置/保守值计算');
  if (!caps.outputSchema) notes.push('宿主不支持 outputSchema：子代理交卷回退为主动报到与文本证据协议');
  if (!caps.userQuestions) notes.push('宿主没有提问服务：需要确认时计划停在 awaiting-confirm');
  if (!caps.sandbox) notes.push('宿主没有 sandbox：靠工具裁剪与父级审计兜底');
  if (!caps.workspaceChanges) notes.push('宿主没有 workspaceChanges：只读审计仅检查声明产物');
  if (!caps.sessions) notes.push('宿主没有 sessions：子任务将退回字符估算统计用量');
  return notes;
}

export function canUseOutputSchema(caps: HostCapabilities): boolean {
  return caps.subagents && caps.outputSchema;
}

export function canUseAgentOptions(caps: HostCapabilities): boolean {
  return caps.subagents && caps.agentOptions;
}
