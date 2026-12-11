// 宿主能力探测：有什么用什么，没有什么就回退，绝不假设某个 DSH 版本一定有某个 API。
//
// 这张表是适配性的核心：旧宿主没有 capacityOf / outputSchema / sandbox / workspaceChanges，
// 10.x 仍然要能跑；新宿主有这些能力时，才启用对应优化。

import type { Agent, DshContext } from './host-types.js';

/** 插件关心的宿主能力快照 */
export interface HostCapabilities {
  subagents: boolean;
  capacity: boolean;
  outputSchema: boolean;
  agentOptions: boolean;
  userQuestions: boolean;
  sandbox: boolean;
  workspaceChanges: boolean;
  sessions: boolean;
  llm: boolean;
  webServer: boolean;
  systemPrompt: boolean;
  tools: boolean;
}

/** 只认“对象上真的有这个函数”，避免把 undefined 当能力 */
function hasMethod(value: unknown, name: string): boolean {
  return !!value && typeof value === 'object' && typeof (value as Record<string, unknown>)[name] === 'function';
}

/** 探测一次宿主能力；调用方应在真正使用前探测，不要在 apply 时缓存 */
export function probeCapabilities(ctx: DshContext): HostCapabilities {
  const subagents = ctx.get('subagents') as Record<string, unknown> | undefined;
  const questions = ctx.get('userQuestions') as Record<string, unknown> | undefined;
  const sandbox = ctx.get('sandbox') as Record<string, unknown> | undefined;
  const changes = ctx.get('workspaceChanges') as Record<string, unknown> | undefined;
  // startActivation 是子代理能力的唯一硬入口；outputSchema/agentOptions 目前只能“有子代理就尝试，失败回退”
  const hasSubagents = hasMethod(subagents, 'startActivation');
  return {
    subagents: hasSubagents,
    capacity: hasMethod(subagents, 'capacityOf'),
    outputSchema: hasSubagents,
    agentOptions: hasSubagents,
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

/**
 * 当前还能开几个子代理：
 *   1) 优先问宿主 capacityOf（limit - running）；
 *   2) 问不到就保守取 2；
 *   3) 配置里写死数字时再取更小值；
 *   4) 最终夹在 [1, max]。
 */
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
      // 宿主实现异常时按保守值处理，不让计划因为探测失败而停摆
      available = 2;
    }
  }
  if (typeof configured === 'number') {
    available = Math.min(available, Math.max(1, Math.floor(configured)));
  }
  return Math.max(1, Math.min(max, available));
}

/** 能力缺失时的“人话”提示，写进 plan.notes / decisionLog，让用户知道为什么降级 */
export function capabilityNotes(caps: HostCapabilities): string[] {
  const notes: string[] = [];
  if (!caps.subagents) notes.push('宿主没有 subagents 服务：无法派子代理，计划只能停在待执行');
  if (!caps.capacity) notes.push('宿主没有 capacityOf：并发按配置/保守值计算');
  if (!caps.outputSchema) notes.push('宿主不支持 outputSchema：子代理交卷回退为文本证据协议');
  if (!caps.userQuestions) notes.push('宿主没有提问服务：需要确认时计划停在 awaiting-confirm');
  if (!caps.sandbox) notes.push('宿主没有 sandbox：只读节点靠父级审计兜底');
  if (!caps.workspaceChanges) notes.push('宿主没有 workspaceChanges：只读审计只能检查声明产物');
  if (!caps.sessions) notes.push('宿主没有 sessions：无法读取子会话写入审计');
  return notes;
}

/** 宿主是否支持给子代理传 outputSchema：按 subagents 存在即尝试，失败由执行器回退 */
export function canUseOutputSchema(caps: HostCapabilities): boolean {
  return caps.subagents && caps.outputSchema;
}

/** 宿主是否支持给子代理传推理等级参数 */
export function canUseAgentOptions(caps: HostCapabilities): boolean {
  return caps.subagents && caps.agentOptions;
}
