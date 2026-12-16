import type { WorkplanConfigV12, WorkplanSettingsV12 } from '../core/types.js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveOptionalService,
  type AgentCreatedPayload,
  type AgentDisposedPayload,
  type DshAgentLike,
  type DshContext,
  type HttpRequest,
  type HttpResponse,
  type PreStepDecision,
  type PreStepPayload,
  type SubagentRunEndInfo,
  type SubagentRunInfo,
  type ToolResultExecLike,
  type ToolResultLike,
} from '../runtime/host-types.js';
import { createWorkplanToolsV12 } from './tools.js';
import { toolAdmittedFor, WorkplanServiceV12 } from './service.js';

export const name = 'dsh-workplan';
export const inject = ['tools', 'systemPrompt', 'llm'] as const;

/**
 * 版本号单一来源：只从 package.json 读取，绝不硬编码——
 * 否则发版时极易漏改多处方写位置，出现"包是 12.2.1、自报 12.1.0"的漂移（12.2.1 重启实测踩中）。
 */
function readPluginVersionFromPackage(): string {
  try {
    const pkgPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

export const PLUGIN_VERSION = readPluginVersionFromPackage();
export const PROMPT_ORDER = 40;

/** 常驻提示段（≤220 字符、稳定前缀利于底层上下文缓存复用、零生僻技术黑话） */
export const PROMPT_SECTION = [
  `dsh-workplan ${PLUGIN_VERSION}：复杂任务自动融合全部用户回答＋第一性原理全维度拆解＋程序代算＋实时查证＋断言级终审＋美元硬上限；简单任务不打扰。`,
  '看到【工作计划】时只调一次 dsh_workplan_run 等待全部完成并直接交付；勿重复执行子步骤。',
].join('\n');

export { toolAdmittedFor };

function sendJson(res: HttpResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  res.end(body);
}

function methodNotAllowed(res: HttpResponse, allow: string): void {
  res.statusCode = 405;
  res.setHeader('allow', allow);
  res.end();
}

function urlOf(req: HttpRequest): URL {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return new URL('/', 'http://localhost');
  }
}

function methodOf(req: HttpRequest): string {
  return (req.method ?? 'GET').toUpperCase();
}

async function readJsonBody(req: HttpRequest): Promise<Record<string, unknown>> {
  if (typeof req.on !== 'function') return {};
  return await new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on?.('data', (chunk: unknown) => {
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
      else if (typeof chunk === 'string') chunks.push(Buffer.from(chunk));
    });
    req.on?.('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
    req.on?.('error', () => resolve({}));
  });
}

function plansHandler(service: WorkplanServiceV12): (req: HttpRequest, res: HttpResponse) => void {
  return (req, res) => {
    if (methodOf(req) !== 'GET') return methodNotAllowed(res, 'GET');
    const planId = urlOf(req).searchParams.get('planId');
    if (planId) {
      const detail = service.detail(planId);
      if (!detail) return sendJson(res, 404, { ok: false, error: '找不到该工作计划' });
      return sendJson(res, 200, { ok: true, plan: detail, version: PLUGIN_VERSION });
    }
    return sendJson(res, 200, {
      ok: true,
      version: PLUGIN_VERSION,
      updatedAt: Date.now(),
      plans: service.listWithLiveness(),
    });
  };
}

function artifactHandler(service: WorkplanServiceV12): (req: HttpRequest, res: HttpResponse) => void {
  return (req, res) => {
    if (methodOf(req) !== 'GET') return methodNotAllowed(res, 'GET');
    const url = urlOf(req);
    const planId = url.searchParams.get('planId') ?? '';
    const path = url.searchParams.get('path') ?? '';
    if (!planId || !path) {
      return sendJson(res, 400, { ok: false, error: '需要提供 planId 与文件路径' });
    }
    const result = service.readArtifact(planId, path);
    if (!result.ok) return sendJson(res, 404, { ok: false, error: result.error });
    return sendJson(res, 200, result);
  };
}

function settingsHandler(service: WorkplanServiceV12): (req: HttpRequest, res: HttpResponse) => Promise<void> {
  return async (req, res) => {
    const method = methodOf(req);
    if (method === 'GET') {
      return sendJson(res, 200, { ok: true, settings: service.getSettings(), version: PLUGIN_VERSION });
    }
    if (method === 'POST') {
      const body = await readJsonBody(req);
      const updated = service.updateSettings(body as Partial<WorkplanSettingsV12>);
      return sendJson(res, 200, { ok: true, settings: updated, version: PLUGIN_VERSION });
    }
    return methodNotAllowed(res, 'GET, POST');
  };
}

function controlHandler(
  service: WorkplanServiceV12,
  ctx: DshContext,
): (req: HttpRequest, res: HttpResponse) => Promise<void> {
  return async (req, res) => {
    if (methodOf(req) !== 'POST') return methodNotAllowed(res, 'POST');
    const url = urlOf(req);
    const planId = url.searchParams.get('planId') ?? '';
    const action = url.searchParams.get('action') ?? '';
    if (action === 'cleanup_stale') {
      return sendJson(res, 200, service.cleanupStalePlans());
    }
    if (!planId || !['run', 'resume', 'hold', 'cancel', 'budget', 'replan', 'archive'].includes(action)) {
      return sendJson(res, 400, {
        ok: false,
        error: '缺少有效的 planId 或操作指令',
      });
    }
    const plan = service.store.loadPlan(planId);
    if (!plan) return sendJson(res, 404, { ok: false, error: '找不到该工作计划' });

    const rawValue = url.searchParams.get('value');
    const value =
      rawValue !== null && Number.isFinite(Number(rawValue)) ? Number(rawValue) : undefined;
    const autoResumeParam = url.searchParams.get('autoResume');
    const autoResume = autoResumeParam === '1' || autoResumeParam === 'true';
    const sessionId = plan.sessionId || 'web';
    const agentsRegistry = resolveOptionalService<{ get(id: string): DshAgentLike | undefined }>(ctx, 'agents');
    const live = agentsRegistry?.get(sessionId);
    if ((action === 'run' || action === 'resume' || action === 'replan') && !live) {
      return sendJson(res, 409, {
        ok: false,
        error: '这个计划所在的对话窗口已关闭；可直接点「归档收走」清理，或回原对话继续。',
      });
    }

    const result = await service.control({
      sessionId,
      planId,
      agent: live ?? { id: 'web', session: { id: sessionId, header: {} } },
      action: action as 'run' | 'hold' | 'resume' | 'cancel' | 'budget' | 'replan' | 'archive',
      ...(value !== undefined ? { value } : {}),
      ...(autoResume ? { autoResume } : {}),
    });
    if (!result.ok) {
      return sendJson(res, 400, { ...result, ok: false, error: result.note });
    }
    return sendJson(res, 200, result);
  };
}

function registerRoute(
  scope: DshContext,
  path: string,
  handler: (req: HttpRequest, res: HttpResponse) => void | Promise<void>,
): void {
  scope.effect(() =>
    scope.webServer?.register({
      kind: 'exact',
      path,
      auth: 'required',
      handler,
    }),
  );
}

function installPrompt(ctx: DshContext, service: WorkplanServiceV12): void {
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: 'dsh-workplan',
      order: PROMPT_ORDER,
      text: PROMPT_SECTION,
      interpolate: false,
    }),
  );
  ctx.effect(() =>
    ctx.systemPrompt.context({
      name: 'dsh-workplan-state',
      order: PROMPT_ORDER + 1,
      text: (assembly) => service.notice(assembly.session?.id ?? ''),
      interpolate: false,
    }),
  );
}

function installTools(ctx: DshContext, service: WorkplanServiceV12): void {
  for (const tool of createWorkplanToolsV12(service)) {
    ctx.effect(() => ctx.tools.register(tool));
  }
}

function installRoutes(ctx: DshContext, service: WorkplanServiceV12): void {
  ctx.inject(['webServer'], (scope) => {
    if (!scope.webServer) return;
    registerRoute(scope, '/dsh-workplan/v12/plans', plansHandler(service));
    registerRoute(scope, '/dsh-workplan/v12/control', controlHandler(service, ctx));
    registerRoute(scope, '/dsh-workplan/v12/artifact', artifactHandler(service));
    registerRoute(scope, '/dsh-workplan/v12/settings', settingsHandler(service));
  });
}

function installHooks(ctx: DshContext, service: WorkplanServiceV12): void {
  ctx.effect(() =>
    ctx.on('agent/created', (payload: AgentCreatedPayload): void => {
      service.onAgentCreated(payload);
    }),
  );
  ctx.effect(() =>
    ctx.on(
      'agent/pre-step',
      (payload: PreStepPayload, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> =>
        service.onPreStep(payload, next),
    ),
  );
  ctx.effect(() =>
    ctx.on('subagent/start', (info: SubagentRunInfo): void => {
      service.onSubagentStart(info);
    }),
  );
  ctx.effect(() =>
    ctx.on('subagent/end', (info: SubagentRunEndInfo): void => {
      service.onSubagentEnd(info);
    }),
  );
  try {
    ctx.effect(() =>
      ctx.on('tools/result', (exec: ToolResultExecLike, result: ToolResultLike): void => {
        service.onToolResult(exec, result);
      }),
    );
  } catch {
    // 兼容旧宿主无 tools/result 事件
  }
  try {
    ctx.effect(() =>
      ctx.on('agent/disposed', (payload: AgentDisposedPayload): void => {
        service.onAgentDisposed(payload);
      }),
    );
  } catch {
    // 兼容旧宿主无 agent/disposed 事件
  }
  if (typeof ctx.tools?.guard === 'function') {
    try {
      ctx.effect(() => ctx.tools.guard!((exec) => service.guardToolCall(exec)));
    } catch {
      // 兼容旧宿主无 tools.guard
    }
  }
  ctx.effect(() => () => service.dispose());
}

export function apply(ctx: DshContext, config: WorkplanConfigV12 = {}): WorkplanServiceV12 {
  const service = new WorkplanServiceV12(ctx, config, config.storeDir);
  installPrompt(ctx, service);
  installTools(ctx, service);
  installRoutes(ctx, service);
  installHooks(ctx, service);
  return service;
}

export const meta = {
  name,
  version: PLUGIN_VERSION,
  promptOrder: PROMPT_ORDER,
  routes: [
    '/dsh-workplan/v12/plans',
    '/dsh-workplan/v12/control',
    '/dsh-workplan/v12/artifact',
    '/dsh-workplan/v12/settings',
  ],
};
