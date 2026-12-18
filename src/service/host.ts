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
 * 否则发版时极易漏改多处方写位置，出现"包是 12.3.0、自报 12.1.0"的漂移（12.3.0 重启实测踩中）。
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
  `dsh-workplan ${PLUGIN_VERSION}：复杂任务自动融合全部用户回答＋第一性原理全维度拆解＋程序代算＋实时查证＋断言级终审＋工作体力管理；简单任务不打扰。`,
  '普通执行模式且用户已授权时，看到【工作计划】只调用一次 dsh_workplan_run 并等它完成；勿重复执行子步骤。',
  '一切以 DSH 当前模式为准：/plan 生效时不建、不跑工作计划；/goal 的目标何时完成由目标系统管理，计划完成不等于目标完成。',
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

function authorityViewOf(
  service: WorkplanServiceV12,
  sessionId: string,
  plan?: { readonly collaboration?: { readonly hold?: { readonly kind: string; readonly message: string; readonly since: number } } },
) {
  const decision = service.authorityForSession(sessionId);
  if (!decision) return null;
  const effectivePlan = plan ?? service.liveStatusForSession(sessionId)?.plan;
  const hold = effectivePlan?.collaboration?.hold;
  return { ...decision, hold: hold ?? null };
}

function plansHandler(service: WorkplanServiceV12): (req: HttpRequest, res: HttpResponse) => void {
  return (req, res) => {
    if (methodOf(req) !== 'GET') return methodNotAllowed(res, 'GET');
    const planId = urlOf(req).searchParams.get('planId');
    if (planId) {
      const detail = service.detail(planId);
      if (!detail) return sendJson(res, 404, { ok: false, error: '找不到该工作计划' });
      return sendJson(res, 200, {
        ok: true,
        plan: {
          ...detail,
          status: service.liveStatus(detail),
          authority: authorityViewOf(service, detail.sessionId, detail),
        },
        version: PLUGIN_VERSION,
      });
    }
    return sendJson(res, 200, {
      ok: true,
      version: PLUGIN_VERSION,
      updatedAt: Date.now(),
      plans: service.listWithLiveness().map((plan) => ({
        ...plan,
        status: service.liveStatus(plan),
        authority: authorityViewOf(service, plan.sessionId, plan),
      })),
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
    if (!planId || !['run', 'resume', 'hold', 'cancel', 'budget', 'disable_usd_limit', 'accept_gaps', 'replan', 'archive', 'split_unit'].includes(action)) {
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
    if ((action === 'run' || action === 'resume' || action === 'replan' || action === 'accept_gaps') && !live) {
      return sendJson(res, 409, {
        ok: false,
        error: '这个计划所在的对话窗口已关闭；可直接点「归档收走」清理，或回原对话继续。',
      });
    }

    const result = await service.control({
      sessionId,
      planId,
      agent: live ?? { id: 'web', session: { id: sessionId, header: {} } },
      action: action as 'run' | 'hold' | 'resume' | 'cancel' | 'budget' | 'disable_usd_limit' | 'accept_gaps' | 'replan' | 'archive',
      via: 'web_ui',
      ...(value !== undefined ? { value } : {}),
      ...(autoResume ? { autoResume } : {}),
    });
    if (!result.ok) {
      return sendJson(res, 400, { ...result, ok: false, error: result.note });
    }
    return sendJson(res, 200, result);
  };
}

/** SSE 的一帧：事件名、可选 id、JSON 载荷。标准 EventSource 能直接消费。 */
function writeSse(
  res: HttpResponse,
  event: string,
  payload: unknown,
  id?: number,
): boolean {
  if (res.writableEnded || typeof res.write !== 'function') return false;
  try {
    res.write(`${id !== undefined ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * 会话底部状态条与主面板共用的实时通道。
 * - 带 sessionId 的连接只推该会话的唯一状态快照（没人订阅就断开）。
 * - 不带 sessionId 的连接只发“有变化”的通知，供主面板总览刷新；不在这里传所有计划正文。
 * - 只建立在本插件的带鉴权 GET 路由上，不调用模型、不额外花费。
 */
function statusStreamHandler(service: WorkplanServiceV12): (req: HttpRequest, res: HttpResponse) => void {
  return (req, res) => {
    if (methodOf(req) !== 'GET') return methodNotAllowed(res, 'GET');
    if (typeof res.write !== 'function') {
      return sendJson(res, 501, { ok: false, error: '当前宿主不支持实时状态通道；请刷新页面查看，不能假装实时。' });
    }
    const sessionId = urlOf(req).searchParams.get('sessionId')?.trim() || null;
    res.statusCode = 200;
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('connection', 'keep-alive');
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders?.();
    try {
      res.write('retry: 3000\n\n');
    } catch {
      return;
    }

    let closed = false;
    let lastPayload = '';
    let scheduled: ReturnType<typeof setTimeout> | undefined;

    const sendSessionSnapshot = (): void => {
      if (closed) return;
      if (!sessionId) return;
      const current = service.liveStatusForSession(sessionId);
      // 即使没有工作计划，也要把 DSH 当前的计划模式/目标状态推给会话底部条，让用户知道插件在让路。
      const authority = authorityViewOf(service, sessionId);
      const payload = current
        ? {
            ok: true,
            sessionId,
            planId: current.plan.id,
            revision: current.status.revision,
            status: current.status,
            authority,
            serverTime: Date.now(),
          }
        : {
            ok: true,
            sessionId,
            revision: 0,
            status: null,
            authority,
            serverTime: Date.now(),
          };
      const serialized = JSON.stringify(payload);
      if (serialized === lastPayload) return;
      lastPayload = serialized;
      if (!writeSse(res, 'snapshot', payload, current?.status.revision ?? 0)) cleanup();
    };

    const heartbeat = setInterval(() => {
      // 复用已有心跳：模式切换在 DSH 侧发生、不一定会写插件计划文件，靠它让底部条及时看到让路状态。
      sendSessionSnapshot();
      if (!writeSse(res, 'heartbeat', { at: Date.now() })) cleanup();
    }, 10_000);
    heartbeat.unref?.();

    const scheduleSessionSnapshot = (): void => {
      if (closed || scheduled !== undefined) return;
      scheduled = setTimeout(() => {
        scheduled = undefined;
        sendSessionSnapshot();
      }, 40);
    };

    const unsubscribe = service.store.onPlanChange((plan) => {
      if (closed) return;
      if (sessionId) {
        if (plan.sessionId !== sessionId) return;
        scheduleSessionSnapshot();
        return;
      }
      // 主面板总览只收“有变化”，随后自己拉取最新的完整列表，避免在直播间刷大正文。
      if (!writeSse(res, 'changed', { at: Date.now(), planId: plan.id, sessionId: plan.sessionId })) cleanup();
    });
    const unsubscribeWait = service.onLiveWaitChange((changedSessionId) => {
      if (closed || !sessionId) return;
      if (changedSessionId !== sessionId) return;
      scheduleSessionSnapshot();
    });

    function cleanup(): void {
      if (closed) return;
      closed = true;
      unsubscribe();
      unsubscribeWait();
      clearInterval(heartbeat);
      if (scheduled !== undefined) clearTimeout(scheduled);
    }

    req.on?.('close', () => cleanup());
    res.on?.('close', () => cleanup());
    req.on?.('error', () => cleanup());

    if (sessionId) sendSessionSnapshot();
    else if (!writeSse(res, 'ready', { at: Date.now(), scope: 'all' })) cleanup();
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
    registerRoute(scope, '/dsh-workplan/v12/status/stream', statusStreamHandler(service));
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
    '/dsh-workplan/v12/status/stream',
  ],
};
