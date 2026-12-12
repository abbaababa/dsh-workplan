// 11.0.0 插件入口：只做接线，不放业务。
//
// 接线清单（每一条都用 effect 包裹，卸载时逐条撤销，绝不留半截注册）：
//   1) 常驻提示段（≤216 字符、interpolate:false，越短越省 token 且稳定前缀）；
//   2) 动态上下文（没有活计划时返回空串，不占 token）；
//   3) 6 个工具（主代理 5 个 + 子任务 1 个，身份门禁在工具内部）；
//   4) 5 条网页路由（旧 v9 看板 2 条 + 新 v11 看板 3 条）；
//   5) 自动触发（agent/pre-step：只认真人消息、有活跃目标跳过、待确认不抢跑，
//      这些闸门都在 service.onPreStep 里，本文件只负责挂上去）；
//   6) 释放（service.dispose：中断所有在跑的计划，绝不留后台任务烧钱）。

import type {
  DshContext,
  HttpRequest,
  HttpResponse,
  PreStepDecision,
  PreStepPayload,
} from './host-types.js';
import { WorkplanService10 } from './service.js';
import type { WorkplanConfig10 } from './config.js';
import { createWorkplanTools10 } from './tools.js';
import { legacyDetail, legacyPayload } from './legacy-ui.js';

/* ───────────────────────── 一、插件元信息 ───────────────────────── */

export const name = 'dsh-workplan';
/** 插件真正依赖的宿主服务；webServer 走 inject 延迟接入，缺失时只少看板路由 */
export const inject = ['tools', 'systemPrompt', 'llm'] as const;
export const PLUGIN_VERSION = '11.0.0';
/** 提示段顺序：40 让工作包提示落在通用规则之后、具体工具之前 */
export const PROMPT_ORDER = 40;

/**
 * 常驻提示段：三行讲清“什么时候用、怎么继续、卡住怎么办”。
 * 硬约束：整段 ≤216 字符、interpolate:false（正文里的 {{ }} 原样保留）。
 * 这里是每个回合都要付费的固定前缀，任何新增都必须先删等量的旧内容。
 */
export const PROMPT_SECTION = [
  'dsh-workplan 11.0.0：复杂任务用「工作包 → 并行车道 → 归并」执行；简单任务不参与。',
  '看到【工作计划】时用 dsh_workplan_run 等结果，不要重复做子任务。',
  '计划待确认时用 dsh_workplan_run；卡住需决策时用 dsh_workplan_control action=decide；节点失败先 resume，不要 replan 重跑已完成节点；不要另开提问。',
].join('\n');

/** 主代理可见的 5 个工具 */
const ROOT_TOOLS: ReadonlySet<string> = new Set([
  'dsh_workplan_plan',
  'dsh_workplan_run',
  'dsh_workplan_status',
  'dsh_workplan_control',
  'dsh_workplan_learn',
]);

/** 子任务会话可见的 1 个工具 */
const CHILD_TOOLS: ReadonlySet<string> = new Set(['dsh_workplan_subtask']);

/**
 * 谁看得见哪个工具：主代理 5 个、子任务 1 个。
 * 判据只看会话头：有 parentSession 或 origin==='subagent' 就是子任务；
 * 拿不到会话头时保守地只给 subtask，避免把主工具暴露给未知身份。
 */
export function toolAdmittedFor(toolName: string, agent: unknown): boolean {
  if (!agent || typeof agent !== 'object') return CHILD_TOOLS.has(toolName);
  const session = (agent as { session?: { header?: { parentSession?: string; origin?: string } } })
    .session;
  const header = session?.header;
  if (!header) return CHILD_TOOLS.has(toolName);
  const root = !header.parentSession && header.origin !== 'subagent';
  return root ? ROOT_TOOLS.has(toolName) : CHILD_TOOLS.has(toolName);
}

/* ───────────────────────── 二、响应小工具 ───────────────────────── */

/** 统一 JSON 响应：不缓存、带长度，错误也用 JSON，前端永远能解析 */
function sendJson(res: HttpResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-length', String(Buffer.byteLength(body)));
  res.end(body);
}

/** 方法不对：405 + Allow，正文为空（浏览器/测试只看状态码） */
function methodNotAllowed(res: HttpResponse, allow: string): void {
  res.statusCode = 405;
  res.setHeader('allow', allow);
  res.end();
}

/** 解析请求地址；走不出来就按根路径处理，绝不让 URL 解析异常冒到宿主 */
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

/* ───────────────────────── 三、旧看板路由（v9，只读） ───────────────────────── */

/**
 * GET /dsh-workplan/v9/plans[?planId=…]
 * 旧看板的数据形状由 legacy-ui 转换；本路由只读，不写计划。
 */
function legacyPlansHandler(service: WorkplanService10): (req: HttpRequest, res: HttpResponse) => void {
  return (req, res) => {
    if (methodOf(req) !== 'GET') return methodNotAllowed(res, 'GET');
    const planId = urlOf(req).searchParams.get('planId');
    if (planId) {
      const detail = legacyDetail(service, planId);
      if (!detail) return sendJson(res, 404, { ok: false, error: 'plan not found' });
      return sendJson(res, 200, detail);
    }
    return sendJson(res, 200, legacyPayload(service));
  };
}

/* ───────────────────────── 四、新看板路由（v11） ───────────────────────── */

/**
 * GET /dsh-workplan/v11/plans[?planId=…]
 * 无 planId：列表（只读索引，不加载完整计划）；有 planId：详情（节点/账本/问答）。
 */
function plansHandler(service: WorkplanService10): (req: HttpRequest, res: HttpResponse) => void {
  return (req, res) => {
    if (methodOf(req) !== 'GET') return methodNotAllowed(res, 'GET');
    const planId = urlOf(req).searchParams.get('planId');
    if (planId) {
      const detail = service.detail(planId);
      if (!detail) return sendJson(res, 404, { ok: false, error: 'plan not found' });
      return sendJson(res, 200, { ok: true, plan: detail, version: PLUGIN_VERSION });
    }
    return sendJson(res, 200, {
      ok: true,
      version: PLUGIN_VERSION,
      updatedAt: Date.now(),
      plans: service.store.list(),
    });
  };
}

/**
 * GET /dsh-workplan/v11/artifact?planId=…&path=…
 * 只能读计划自己声明过的文本产物（service.readArtifact 带越界与 64KB 限制）。
 */
function artifactHandler(service: WorkplanService10): (req: HttpRequest, res: HttpResponse) => void {
  return (req, res) => {
    if (methodOf(req) !== 'GET') return methodNotAllowed(res, 'GET');
    const url = urlOf(req);
    const planId = url.searchParams.get('planId') ?? '';
    const path = url.searchParams.get('path') ?? '';
    if (!planId || !path) {
      return sendJson(res, 400, { ok: false, error: '需要 planId 与 path' });
    }
    const result = service.readArtifact(planId, path);
    if (!result.ok) return sendJson(res, 404, { ok: false, error: result.error });
    return sendJson(res, 200, result);
  };
}

/**
 * POST /dsh-workplan/v9/control 与 /dsh-workplan/v11/control
 * 动作白名单、计划存在性、会话在线性都在这条路由里先卡一遍：
 *   - run/resume 需要会话在线，否则返回 409 让用户回对话窗口继续；
 *   - 其余动作交给 service.control，状态门禁仍在服务层，不在这里改状态。
 */
function controlHandler(
  service: WorkplanService10,
  ctx: DshContext,
): (req: HttpRequest, res: HttpResponse) => Promise<void> {
  return async (req, res) => {
    if (methodOf(req) !== 'POST') return methodNotAllowed(res, 'POST');
    const url = urlOf(req);
    const planId = url.searchParams.get('planId') ?? '';
    const action = url.searchParams.get('action') ?? '';
    if (!planId || !['run', 'resume', 'hold', 'cancel', 'budget'].includes(action)) {
      return sendJson(res, 400, {
        ok: false,
        error: '需要 planId 与 action（run/resume/hold/cancel/budget）',
      });
    }
    const plan = service.store.load(planId);
    if (!plan) return sendJson(res, 404, { ok: false, error: 'plan not found' });

    const rawValue = url.searchParams.get('value');
    const value =
      rawValue !== null && Number.isFinite(Number(rawValue)) ? Number(rawValue) : undefined;
    const sessionId = plan.sessionId || 'web';
    const live = ctx.get('agents')?.get(sessionId);
    if ((action === 'run' || action === 'resume') && !live) {
      return sendJson(res, 409, {
        ok: false,
        error: '这个计划所在的会话不在线，请回对话窗口里继续。',
      });
    }
    try {
      const result = await service.control({
        sessionId,
        planId,
        // 网页控制的计划可能没有在线 agent：给一个只带身份的最小代理，够服务层记录来源
        agent: live ?? { id: 'web', session: { id: sessionId, header: {} } },
        action: action as 'run' | 'resume' | 'hold' | 'cancel' | 'budget',
        ...(value !== undefined ? { value } : {}),
      });
      return sendJson(res, 200, result);
    } catch (error) {
      return sendJson(res, 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

/* ───────────────────────── 五、注册与接线 ───────────────────────── */

/** 路由注册统一走 effect：插件卸载时宿主逐条撤销，绝不留悬空路由 */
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

/** 提示段 + 动态上下文：两段都不插值，正文里的 {{ }} 原样保留 */
function installPrompt(ctx: DshContext, service: WorkplanService10): void {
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
      // 没有活计划时 notice 返回空串：宿主不渲染，也不产生额外 token
      text: (assembly) => service.notice(assembly.session?.id ?? ''),
      interpolate: false,
    }),
  );
}

/** 工具注册：6 个工具各自一个 effect，卸载时逐个摘掉 */
function installTools(ctx: DshContext, service: WorkplanService10): void {
  for (const tool of createWorkplanTools10(service)) {
    ctx.effect(() => ctx.tools.register(tool));
  }
}

/** 网页路由：webServer 可能晚挂载，所以用 inject 等它出现，而不是在 apply 时假设 */
function installRoutes(ctx: DshContext, service: WorkplanService10): void {
  ctx.inject(['webServer'], (scope) => {
    if (!scope.webServer) return;
    registerRoute(scope, '/dsh-workplan/v9/plans', legacyPlansHandler(service));
    registerRoute(scope, '/dsh-workplan/v9/control', controlHandler(service, ctx));
    registerRoute(scope, '/dsh-workplan/v11/plans', plansHandler(service));
    registerRoute(scope, '/dsh-workplan/v11/control', controlHandler(service, ctx));
    registerRoute(scope, '/dsh-workplan/v11/artifact', artifactHandler(service));
  });
}

/** 自动触发：唯一入口是 agent/pre-step；闸门全部在 service 层，这里只挂监听 */
function installHooks(ctx: DshContext, service: WorkplanService10): void {
  ctx.effect(() =>
    ctx.on(
      'agent/pre-step',
      (payload: PreStepPayload, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> =>
        service.onPreStep(payload, next),
    ),
  );
  // 插件卸载时中断所有在跑的计划，避免后台任务在没有监听者时继续烧 token
  ctx.effect(() => () => service.dispose());
}

/**
 * 插件入口：建服务 → 接线 → 返回服务（测试与调试可直接拿到实例）。
 * 配置缺省为空对象：所有默认值由 config.resolveConfig 归一，这里不重复写默认值。
 */
export function apply(ctx: DshContext, config: WorkplanConfig10 = {}): WorkplanService10 {
  const service = new WorkplanService10(ctx, config, config.storeDir);
  installPrompt(ctx, service);
  installTools(ctx, service);
  installRoutes(ctx, service);
  installHooks(ctx, service);
  return service;
}

/** 对外元信息：版本与路由清单给宿主/诊断脚本用 */
export const meta = {
  name,
  version: PLUGIN_VERSION,
  promptOrder: PROMPT_ORDER,
  routes: [
    '/dsh-workplan/v9/plans',
    '/dsh-workplan/v9/control',
    '/dsh-workplan/v11/plans',
    '/dsh-workplan/v11/control',
    '/dsh-workplan/v11/artifact',
  ],
};
