/* dsh-workplan 12.1.0 · 奶油杏桃暖色手账看板
 *
 * 设计原则：
 *   1. 100% 零门槛大白话，绝不出现晦涩技术术语；
 *   2. 彻底修复外框视口截断：独立内部滚动容器 + 适配手机/桌面安全留白；
 *   3. 独立暖色可爱配色（奶油杏桃浅色 / 暖焦糖可可深色 / 一键切素雅），绝不被宿主冷白覆盖；
 *   4. 分阶段（第1/2/3阶段）暖色手账卡片 + 点开看全细节 + 每步智能推理档位与大白话理由；
 *   5. 严格兼容 DSH 0.3.0-rc.1 经典脚本热加载契约（全程包裹在 IIFE 闭包内，零全局词法变量）。
 */

interface Window {
  __ModuleLoader__?: {
    load(registration: { id: string; factory: (require: (id: string) => unknown) => unknown }): void;
  };
}

interface PluginSlotApi {
  inject(name: string, factory: () => unknown): void;
  register(options: Record<string, unknown>, component: unknown): unknown;
}

interface PluginLocaleApi {
  register?(namespace: string, lang: string, messages: Record<string, string>): (() => void) | void;
  bind?(namespace: string): ((key: string) => string) | undefined;
}

interface PluginContext {
  effect(run: () => void | (() => void)): void;
  slots: PluginSlotApi;
  locale: PluginLocaleApi;
  layout?: { selectPanel?(panelId: string): void };
}

interface ReactApi {
  createElement: (...args: any[]) => any;
  Component: any;
  useState: <T>(initial: T) => [T, (value: T | ((previous: T) => T)) => void];
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
  useCallback: <T extends (...args: any[]) => any>(fn: T, deps?: readonly unknown[]) => T;
}

type AnyProps = Record<string, any>;
type TranslateFn = (key: string) => string;
type WpAppearance = 'cute' | 'plain';

interface PlanFactorView {
  id: string;
  axis: string;
  title: string;
  whyItMatters: string;
  evidenceMethod: string;
  status: string;
  gapReason?: string;
}

interface PlanClauseView {
  id: string;
  text: string;
  source: string;
}

interface PlanUnitView {
  spec: {
    id: string;
    title: string;
    role: string;
    objective: string;
    dependsOn?: string[];
    capabilities: string[];
    computeToCode: boolean;
    deliverable: boolean;
    factorIds?: string[];
    clauseIds?: string[];
    outputs: string[];
    effort: string;
    complexityScore?: number;
    effortReason?: string;
    stageIndex?: number;
  };
  state: string;
  attempts: number;
  repairRounds: number;
  modelUsed?: { provider: string; model: string; isSidekick: boolean };
  resolvedEffort?: string;
  effortReason?: string;
  escalatedFromEffort?: string;
  startedAt?: number;
  finishedAt?: number;
  report?: { summary: string; files: string[]; facts: string[]; gaps: string[]; coveredFactorIds?: string[] };
  verifyResult?: { passed: boolean; passedCount: number; totalCount: number; gaps: string[] };
  failureMessage?: string;
  tokens: { billedTokens: number; cacheReadTokens: number };
}

interface PlanDetailView {
  id: string;
  sessionId: string;
  sessionOnline?: boolean;
  title: string;
  state: string;
  decompositionRationale?: string;
  ledger: {
    originalTask: string;
    fusedBrief: string;
    mandatoryClauses: PlanClauseView[];
    entries: { id: string; question: string; selected: string[]; custom?: string }[];
  };
  factors: PlanFactorView[];
  units: PlanUnitView[];
  budget: { limitTokens: number; usdLimit?: number; pausedByLimit: boolean; pausedReason?: string };
  usage: {
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    billedTokens: number;
  };
  criticReport?: {
    approved: boolean;
    summary: string;
    auditState?: 'semantic_audited' | 'structure_only' | 'unverified';
    assertionCount?: number;
  };
  foundation?: {
    userModelPolicy?: {
      provider?: string;
      model?: string;
      mainEffort?: string;
      ceilingEffort?: string;
    };
  };
  pendingQuestions?: { id: string; question: string }[];
  pacerNote?: string;
  events: { timestamp: number; kind: string; text: string }[];
  updatedAt: number;
}

interface SettingsView {
  defaultBudgetTokens: number;
  maxConcurrency: number;
  clarificationMode: 'once_fused' | 'zero_interrupt' | 'confirm_outline';
  effortPolicy?: 'balanced' | 'ultra_saver' | 'quality_first';
  sidekick: {
    enabled: boolean;
    lightModel?: { provider: string; model: string };
    verifyModel?: { provider: string; model: string };
  };
}

// 经典脚本隔离壳：DSH 通过 <script> 标签热重载/重同步插件时会在同一全局环境重复求值，
// 所有运行时变量、常量与函数必须严格封装在 IIFE 闭包内，避免二次加载触发重复声明报错。
(function () {
let ReactImpl: ReactApi | null = null;
const h = (type: any, props?: AnyProps | null, ...children: any[]): any => {
  if (!ReactImpl) throw new Error('React 尚未注入');
  return ReactImpl.createElement(type, props ?? undefined, ...children);
};

const MODULE_ID = 'dsh-workplan';
const NAMESPACE = 'dsh-workplan';
const STYLE_ID = 'dsh-workplan-v12-styles';

const PLANS_ENDPOINT = '/dsh-workplan/v12/plans';
const CONTROL_ENDPOINT = '/dsh-workplan/v12/control';
const ARTIFACT_ENDPOINT = '/dsh-workplan/v12/artifact';
const SETTINGS_ENDPOINT = '/dsh-workplan/v12/settings';

const POLL_MS = 5000;
const LOADING_LABEL = '正在读取工作计划…';
const APPEARANCE_KEY = 'dsh-workplan:appearance:v12';

const LOCALE: Record<'zh' | 'en', Record<string, string>> = {
  zh: {
    panel: '任务进度',
    title: '小暖工作手账',
    subtitle: '复杂大活自动深挖拆解、按难度智能配档，稳稳做出高质量成品',
    refresh: '刷新',
    settings: '省钱与设置',
    helpGuide: '怎么看懂？',
    backHome: '回对话',
    cuteMode: '暖可爱',
    plainMode: '素雅风',
  },
  en: {
    panel: 'Workplan',
    title: 'Warm Workplan',
    subtitle: 'Adaptive deep decomposition, smart reasoning allocation, and verified delivery.',
    refresh: 'Refresh',
    settings: 'Settings',
    helpGuide: 'Guide',
    backHome: 'Chat',
    cuteMode: 'Warm',
    plainMode: 'Clean',
  },
};

function fmtNum(n: number | undefined): string {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(v);
}

function fmtDuration(start?: number, end?: number): string {
  if (!start || !Number.isFinite(start)) return '';
  const tail = end && Number.isFinite(end) ? end : Date.now();
  const sec = Math.max(0, Math.round((tail - start) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function fmtClock(ts?: number): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch {
    return '';
  }
}

function stateLabel(state: string): string {
  switch (state) {
    case 'ready':
      return '准备就绪';
    case 'awaiting_clarification':
      return '等你先答几个小问题';
    case 'running':
      return '正在推进中';
    case 'paused_budget':
      return '已到安全上限并暂停';
    case 'paused_user':
      return '已暂停休息';
    case 'blocked':
      return '有步骤遇到小卡点';
    case 'done':
      return '步骤已完成';
    case 'cancelled':
      return '已取消';
    default:
      return '正在梳理';
  }
}

/** 终审三态：必须显示在任何“完成”状态旁，不能把仅结构核对说成语义已审。 */
function auditStateLabel(state?: string): string {
  if (state === 'semantic_audited') return '语义已审（逐条断言核对）';
  if (state === 'structure_only') return '仅结构核对';
  if (state === 'unverified') return '未验证';
  return '未验证';
}

function stateTone(state: string): 'ok' | 'busy' | 'warn' | 'bad' | 'accent' | 'neutral' {
  switch (state) {
    case 'done':
      return 'ok';
    case 'running':
    case 'repairing':
      return 'busy';
    case 'paused_budget':
    case 'awaiting_clarification':
    case 'paused_user':
      return 'warn';
    case 'blocked':
      return 'bad';
    case 'ready':
      return 'accent';
    default:
      return 'neutral';
  }
}

function unitStateLabel(state: string): string {
  switch (state) {
    case 'pending':
      return '排队等待';
    case 'running':
      return '正在努力干活';
    case 'repairing':
      return '原地补齐中';
    case 'done':
      return '已核对通过';
    case 'blocked':
      return '没通过';
    case 'skipped':
      return '已跳过';
    default:
      return state;
  }
}

function factorStatusLabel(status: string): string {
  switch (status) {
    case 'covered':
      return '已查实写入';
    case 'gap_disclosed':
      return '缺口已诚实写明';
    default:
      return '待完成';
  }
}

function roleLabel(role: string): string {
  switch (role) {
    case 'collect':
      return '资料搜集';
    case 'compute':
      return '程序精算';
    case 'analyze':
      return '深度分析';
    case 'synthesize':
      return '成品汇总';
    case 'verify':
      return '核对检查';
    default:
      return '执行';
  }
}

function roleIconText(role: string): string {
  switch (role) {
    case 'collect':
      return '🔍';
    case 'compute':
      return '🧮';
    case 'analyze':
      return '💡';
    case 'synthesize':
      return '🎁';
    case 'verify':
      return '🛡️';
    default:
      return '✨';
  }
}

function effortBadgeOf(
  rawEffort: string | undefined,
  escalatedFrom?: string,
): {
  emoji: string;
  label: string;
  tone: 'ok' | 'accent' | 'warn' | 'bad' | 'neutral';
  escalatedNote?: string;
} {
  const key = (rawEffort ?? '').trim().toLowerCase();
  let badge: { emoji: string; label: string; tone: 'ok' | 'accent' | 'warn' | 'bad' | 'neutral' };
  switch (key) {
    case 'off':
    case 'minimal':
    case 'none':
      badge = { emoji: '⚡', label: '极速直答档', tone: 'ok' };
      break;
    case 'low':
      badge = { emoji: '🍃', label: '轻快省钱档', tone: 'ok' };
      break;
    case 'medium':
      badge = { emoji: '✨', label: '均衡思考档', tone: 'accent' };
      break;
    case 'high':
      badge = { emoji: '🧠', label: '精深思考档', tone: 'warn' };
      break;
    case 'xhigh':
      badge = { emoji: '🔥', label: '深度攻坚档', tone: 'warn' };
      break;
    case 'max':
      badge = { emoji: '🚀', label: '极限推理档', tone: 'bad' };
      break;
    case 'fixed':
      badge = { emoji: '🔒', label: '模型固定档', tone: 'neutral' };
      break;
    default:
      badge = { emoji: '✨', label: rawEffort ? `思考档 · ${rawEffort}` : '智能默认档', tone: 'neutral' };
      break;
  }
  if (escalatedFrom && escalatedFrom !== rawEffort) {
    const prevLabel = effortBadgeOf(escalatedFrom).label;
    return { ...badge, escalatedNote: `↑ 补齐已从「${prevLabel}」自动加力` };
  }
  return badge;
}

function groupUnitsByStage(units: readonly PlanUnitView[]): Array<{
  stageIndex: number;
  label: string;
  units: PlanUnitView[];
  doneCount: number;
  totalCount: number;
  activeCount: number;
}> {
  const byId = new Map<string, PlanUnitView>(units.map((u) => [u.spec.id, u]));
  const computedStage = new Map<string, number>();
  const visiting = new Set<string>();

  const stageOf = (u: PlanUnitView): number => {
    if (typeof u.spec.stageIndex === 'number' && u.spec.stageIndex >= 1) {
      return u.spec.stageIndex;
    }
    const cached = computedStage.get(u.spec.id);
    if (cached !== undefined) return cached;
    if (visiting.has(u.spec.id)) return 1;
    visiting.add(u.spec.id);
    let maxDep = 0;
    for (const dep of u.spec.dependsOn ?? []) {
      const target = byId.get(dep);
      if (target && dep !== u.spec.id) {
        maxDep = Math.max(maxDep, stageOf(target));
      }
    }
    visiting.delete(u.spec.id);
    const s = maxDep + 1;
    computedStage.set(u.spec.id, s);
    return s;
  };

  const buckets = new Map<number, PlanUnitView[]>();
  for (const u of units) {
    const st = stageOf(u);
    const list = buckets.get(st) ?? [];
    list.push(u);
    buckets.set(st, list);
  }

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([stageIndex, list]) => {
      const roles = [...new Set(list.map((u) => roleLabel(u.spec.role)))];
      const doneCount = list.filter((u) => u.state === 'done' || u.state === 'skipped').length;
      const activeCount = list.filter((u) => u.state === 'running' || u.state === 'repairing').length;
      return {
        stageIndex,
        label: `第 ${stageIndex} 阶段 · ${roles.join(' / ')}`,
        units: list,
        doneCount,
        totalCount: list.length,
        activeCount,
      };
    });
}

function computePlanProgress(plan: PlanDetailView): {
  percent: number;
  doneCount: number;
  totalCount: number;
  currentStage: number;
  totalStages: number;
  currentStepText: string;
} {
  const totalCount = plan.units.length;
  const stages = groupUnitsByStage(plan.units);
  const totalStages = stages.length;

  if (totalCount === 0) {
    return {
      percent: plan.state === 'done' ? 100 : 0,
      doneCount: 0,
      totalCount: 0,
      currentStage: 0,
      totalStages: 0,
      currentStepText:
        plan.state === 'awaiting_clarification'
          ? '正在等你回答对话里的关键问题，答完马上为你深度拆解开工'
          : '正在等待初始化步骤…',
    };
  }

  let weightSum = 0;
  let doneCount = 0;
  for (const u of plan.units) {
    if (u.state === 'done' || u.state === 'skipped') {
      doneCount += 1;
      weightSum += 1;
    } else if (u.state === 'repairing') {
      weightSum += 0.75;
    } else if (u.state === 'running') {
      weightSum += 0.45;
    }
  }
  const rawPct = Math.round((weightSum / totalCount) * 100);
  const percent =
    plan.state === 'done'
      ? 100
      : doneCount < totalCount
        ? Math.min(99, rawPct)
        : rawPct;

  const activeUnit =
    plan.units.find((u) => u.state === 'running' || u.state === 'repairing') ??
    plan.units.find((u) => u.state === 'blocked') ??
    plan.units.find((u) => u.state === 'pending');

  const currentStage =
    activeUnit?.spec.stageIndex ??
    stages.find((s) => s.doneCount < s.totalCount)?.stageIndex ??
    totalStages;

  let currentStepText = '所有步骤与最终成品均已核对通过';
  if (plan.state === 'awaiting_clarification') {
    currentStepText = '正在等你回答补充问题，答完后自动接着跑';
  } else if (plan.state === 'paused_user') {
    currentStepText = `已完成 ${doneCount}/${totalCount} 步，点上方暖色按钮就能接着跑完`;
  } else if (plan.state === 'paused_budget') {
    currentStepText = '已到达安全花费上限，点一下放行额度就从断点继续';
  } else if (activeUnit) {
    currentStepText = `${activeUnit.spec.id} · ${activeUnit.spec.title}（${unitStateLabel(activeUnit.state)}）`;
  }

  return {
    percent,
    doneCount,
    totalCount,
    currentStage,
    totalStages,
    currentStepText,
  };
}

function primaryActionOf(plan: PlanDetailView): {
  label: string;
  action: string;
  value?: number;
  autoResume?: boolean;
  tone: 'primary' | 'warn' | 'neutral';
  help: string;
} | null {
  if (plan.sessionOnline === false && plan.state !== 'done' && plan.state !== 'cancelled') {
    return {
      label: '归档收走旧任务',
      action: 'archive',
      tone: 'neutral',
      help: '原对话窗口已关闭，点一下可直接归档收进历史，不占屏幕。',
    };
  }
  switch (plan.state) {
    case 'awaiting_clarification':
      return {
        label: '先回对话回答问题',
        action: 'go_home',
        tone: 'warn',
        help: '点一下回到对话回答几个小问题，答完后我再一口气为你深度拆解开工。',
      };
    case 'ready':
      return { label: '开始执行全部步骤', action: 'run', tone: 'primary', help: '点一下就按阶段自动跑完并逐项核对质量。' };
    case 'running':
      return { label: '先暂停休息一会', action: 'hold', tone: 'neutral', help: '已完成的结果都会安全留着，随时继续。' };
    case 'paused_user':
      return { label: '从断点继续执行', action: 'resume', tone: 'primary', help: '跳过已完成的步骤，接着把剩下的稳稳做完。' };
    case 'paused_budget':
      return {
        label: '再加 40 万额度并继续',
        action: 'budget',
        value: plan.budget.limitTokens + 400_000,
        autoResume: true,
        tone: 'warn',
        help: '前面已完成的进度全都在，点一下放行额度就接着跑完。',
      };
    case 'blocked':
      return { label: '只补做没通过的步骤', action: 'resume', tone: 'primary', help: '已通过的绝不重做，只修补并自动加力没通过的步骤。' };
    case 'done':
      return { label: '一键查看最终成品', action: 'preview_deliverable', tone: 'primary', help: '直接打开核对通过的最终成果，支持网页预览与复制。' };
    default:
      return null;
  }
}

function normalizeList(payload: unknown): PlanDetailView[] {
  if (!payload || typeof payload !== 'object') return [];
  const rec = payload as Record<string, unknown>;
  return Array.isArray(rec.plans) ? (rec.plans as PlanDetailView[]) : [];
}

function controlUrl(planId: string, action: string, value?: number, autoResume?: boolean): string {
  let url = `${CONTROL_ENDPOINT}?planId=${encodeURIComponent(planId)}&action=${encodeURIComponent(action)}`;
  if (value !== undefined) url += `&value=${encodeURIComponent(String(value))}`;
  if (autoResume) url += '&autoResume=1';
  return url;
}

function artifactUrl(planId: string, path: string): string {
  return `${ARTIFACT_ENDPOINT}?planId=${encodeURIComponent(planId)}&path=${encodeURIComponent(path)}`;
}

async function requestJson(url: string, options?: RequestInit): Promise<any> {
  const res = await fetch(url, { credentials: 'same-origin', ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errText =
      body && typeof body === 'object' && typeof (body as Record<string, unknown>).error === 'string'
        ? String((body as Record<string, unknown>).error)
        : `请求失败 (${res.status})`;
    throw new Error(errText);
  }
  return body;
}

function normalizeDetail(payload: unknown): PlanDetailView | null {
  if (!payload || typeof payload !== 'object') return null;
  const rec = payload as Record<string, unknown>;
  return rec.plan && typeof rec.plan === 'object' ? (rec.plan as PlanDetailView) : null;
}

function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(text).then(
        () => true,
        () => false,
      );
    }
  } catch {
    // ignore
  }
  try {
    if (typeof document !== 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Promise.resolve(ok);
    }
  } catch {
    // ignore
  }
  return Promise.resolve(false);
}

/* ── 独立奶油杏桃暖可爱风 CSS（绝不被 DSH 宿主冷灰变量覆盖 + 原生全视口内部滚动） ── */
const STYLE_TEXT = `
.wp12-root, .wp12-root * { box-sizing: border-box; }
.wp12-root {
  --wp-bg: #fff7ef;
  --wp-card: #fffdf9;
  --wp-soft: #fff1e4;
  --wp-soft-2: #ffe5cf;
  --wp-text: #462f23;
  --wp-muted: #7d6152;
  --wp-border: #f5dcc4;
  --wp-border-strong: #ecc4a1;
  --wp-accent: #e06d44;
  --wp-primary: linear-gradient(135deg, #ffba7a 0%, #ff8d68 55%, #ffa7b9 100%);
  --wp-on-primary: #421d0f;
  --wp-primary-shadow: 0 8px 20px rgba(232, 132, 78, .28);
  --wp-shadow: 0 12px 30px rgba(209, 138, 92, .12), 0 3px 8px rgba(209, 138, 92, .06);
  --wp-ok: #258355;
  --wp-ok-bg: #e6f7ee;
  --wp-warn: #a66000;
  --wp-warn-bg: #fff1d4;
  --wp-bad: #c03d2e;
  --wp-bad-bg: #ffe5e0;
  --wp-busy: #d46b1a;
  --wp-busy-bg: #ffedd9;
  --wp-accent-bg: #ffe8d8;
  --wp-neutral-bg: #f6ebe1;
  --wp-radius: 22px;
  --wp-font: ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;

  height: 100%;
  max-height: 100%;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  font-family: var(--wp-font);
  color: var(--wp-text);
  background: radial-gradient(circle at top right, #fff0e2 0%, var(--wp-bg) 52%);
  padding: calc(16px + var(--dsh-frame-top-clearance, 0px)) 16px 56px;
  line-height: 1.55;
}
.wp12-root[data-theme="plain"] {
  --wp-bg: #f6f7f9;
  --wp-card: #ffffff;
  --wp-soft: #f0f3f7;
  --wp-soft-2: #e6ebf2;
  --wp-text: #18222e;
  --wp-muted: #5b6b7d;
  --wp-border: #dfe5ee;
  --wp-border-strong: #c8d2df;
  --wp-accent: #2b6cb0;
  --wp-primary: linear-gradient(135deg, #2b6cb0 0%, #3b82f6 100%);
  --wp-on-primary: #ffffff;
  --wp-primary-shadow: 0 6px 16px rgba(43, 108, 176, .22);
  --wp-shadow: 0 2px 10px rgba(15, 23, 42, .05);
  --wp-ok: #0f6b47;
  --wp-ok-bg: #e7f6ee;
  --wp-warn: #8a4b00;
  --wp-warn-bg: #fff4df;
  --wp-bad: #b3261e;
  --wp-bad-bg: #fdecea;
  --wp-busy: #9a5500;
  --wp-busy-bg: #fff2dc;
  --wp-accent-bg: #eaf1ff;
  --wp-neutral-bg: #eef2f6;
  --wp-radius: 14px;
  --wp-font: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
  background: var(--wp-bg);
}
body[data-ds-dark-theme] .wp12-root {
  --wp-bg: #1f1612;
  --wp-card: #2c201a;
  --wp-soft: #382820;
  --wp-soft-2: #463228;
  --wp-text: #fdf0e6;
  --wp-muted: #d5baa7;
  --wp-border: #4d372b;
  --wp-border-strong: #6b4b3a;
  --wp-accent: #ffa77a;
  --wp-primary: linear-gradient(135deg, #ffb877 0%, #ff9566 55%, #ffa8ba 100%);
  --wp-on-primary: #3a1c0d;
  --wp-primary-shadow: 0 8px 22px rgba(255, 150, 110, .25);
  --wp-shadow: 0 14px 30px rgba(0, 0, 0, .38);
  --wp-ok: #6fe3b0;
  --wp-ok-bg: #17382c;
  --wp-warn: #ffcb7d;
  --wp-warn-bg: #3b2b18;
  --wp-bad: #ff9a91;
  --wp-bad-bg: #3b1e1a;
  --wp-busy: #ffba6b;
  --wp-busy-bg: #3e2815;
  --wp-accent-bg: #41291e;
  --wp-neutral-bg: #372821;
  background: var(--wp-bg);
}
body[data-ds-dark-theme] .wp12-root[data-theme="plain"] {
  --wp-bg: #10151c;
  --wp-card: #18202b;
  --wp-soft: #202a38;
  --wp-soft-2: #283446;
  --wp-text: #edf2f7;
  --wp-muted: #a0b0c2;
  --wp-border: #2c394b;
  --wp-border-strong: #3d4f66;
  --wp-accent: #7aa2ff;
  --wp-primary: linear-gradient(135deg, #3b82f6 0%, #60a5fa 100%);
  --wp-on-primary: #ffffff;
  --wp-ok: #46d39a;
  --wp-ok-bg: #142c22;
  --wp-warn: #ffb454;
  --wp-warn-bg: #2e2212;
  --wp-bad: #ff7a6e;
  --wp-bad-bg: #301b19;
  --wp-busy: #ffb454;
  --wp-busy-bg: #2e2212;
  --wp-accent-bg: #1d2b45;
  --wp-neutral-bg: #212a36;
  background: var(--wp-bg);
}
.wp12-shell {
  max-width: 1180px;
  margin: 0 auto;
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
.wp12-mobile-picker { display: none; max-width: 1180px; margin: 0 auto 12px; }
@media (max-width: 860px) {
  .wp12-shell { grid-template-columns: minmax(0, 1fr); }
  .wp12-sidebar-list { display: none; }
  .wp12-mobile-picker { display: flex; }
}
.wp12-topbar {
  max-width: 1180px;
  margin: 0 auto 14px;
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
}
.wp12-card {
  background: var(--wp-card);
  border: 1.5px solid var(--wp-border);
  border-radius: var(--wp-radius);
  padding: 16px 18px;
  box-shadow: var(--wp-shadow);
}
.wp12-btn {
  border: 1.5px solid var(--wp-border);
  background: var(--wp-card);
  color: var(--wp-text);
  border-radius: 999px;
  padding: 7px 14px;
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
  font-weight: 600;
  transition: transform .12s ease, border-color .15s ease, background .15s ease;
}
.wp12-btn:hover { border-color: var(--wp-accent); transform: translateY(-1px); }
.wp12-btn:active { transform: scale(0.98); }
.wp12-btn-primary {
  background: var(--wp-primary);
  color: var(--wp-on-primary);
  border-color: transparent;
  padding: 11px 22px;
  font-size: 14px;
  font-weight: 700;
  box-shadow: var(--wp-primary-shadow);
}
.wp12-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 700;
  background: var(--wp-soft);
  color: var(--wp-text);
  border: 1px solid var(--wp-border);
}
.wp12-pill[data-tone="ok"] { background: var(--wp-ok-bg); color: var(--wp-ok); border-color: transparent; }
.wp12-pill[data-tone="warn"] { background: var(--wp-warn-bg); color: var(--wp-warn); border-color: transparent; }
.wp12-pill[data-tone="bad"] { background: var(--wp-bad-bg); color: var(--wp-bad); border-color: transparent; }
.wp12-pill[data-tone="busy"] { background: var(--wp-busy-bg); color: var(--wp-busy); border-color: transparent; }
.wp12-pill[data-tone="accent"] { background: var(--wp-accent-bg); color: var(--wp-accent); border-color: transparent; }
.wp12-pill[data-tone="neutral"] { background: var(--wp-neutral-bg); color: var(--wp-muted); border-color: transparent; }

.wp12-bar-bg {
  height: 11px;
  border-radius: 999px;
  background: var(--wp-soft);
  overflow: hidden;
  margin: 8px 0;
  border: 1px solid var(--wp-border);
}
.wp12-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--wp-primary);
  transition: width .3s ease;
}
.wp12-mini-bar {
  height: 6px;
  border-radius: 999px;
  background: var(--wp-soft);
  overflow: hidden;
  margin-top: 8px;
}
.wp12-mini-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--wp-primary);
  transition: width .25s ease;
}
.wp12-stage-block {
  border: 1.5px solid var(--wp-border);
  background: var(--wp-soft);
  border-radius: 18px;
  padding: 12px 14px;
  margin-bottom: 12px;
}
.wp12-unit-card {
  background: var(--wp-card);
  border: 1.5px solid var(--wp-border);
  border-radius: 16px;
  padding: 13px 14px;
  margin-top: 10px;
  transition: border-color .15s ease;
}
.wp12-unit-card[data-expanded="true"] {
  border-color: var(--wp-accent);
}
.wp12-detail-drawer {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px dashed var(--wp-border-strong);
  font-size: 12.5px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wp12-grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
@media (max-width: 720px) {
  .wp12-grid-2 { grid-template-columns: 1fr; }
}
.wp12-modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(66, 36, 22, 0.45);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 9999;
}
.wp12-modal {
  width: min(820px, 100%);
  max-height: 86vh;
  overflow: auto;
  background: var(--wp-card);
  color: var(--wp-text);
  border-radius: 22px;
  padding: 20px;
  border: 1.5px solid var(--wp-border);
  box-shadow: var(--wp-shadow);
}
`;

function injectStyles(): () => void {
  if (typeof document === 'undefined') return () => {};
  let el = document.getElementById(STYLE_ID);
  if (!el) {
    el = document.createElement('style');
    el.id = STYLE_ID;
    el.textContent = STYLE_TEXT;
    document.head.appendChild(el);
  }
  return () => {
    const existing = document.getElementById(STYLE_ID);
    if (existing) existing.remove();
  };
}

function readAppearance(): WpAppearance {
  try {
    if (typeof window === 'undefined') return 'cute';
    return window.localStorage?.getItem(APPEARANCE_KEY) === 'plain' ? 'plain' : 'cute';
  } catch {
    return 'cute';
  }
}

function SidebarIcon(): any {
  return h(
    'svg',
    { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 4 }),
    h('path', { d: 'M7 9h10M7 13h6M7 17h4' }),
    h('circle', { cx: 17.5, cy: 15.5, r: 1.5, fill: 'currentColor' }),
  );
}

function BrandWarmIcon(): any {
  return h(
    'span',
    {
      style: {
        width: 34,
        height: 34,
        borderRadius: 12,
        background: 'var(--wp-primary)',
        color: 'var(--wp-on-primary)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxShadow: 'var(--wp-primary-shadow)',
        flex: 'none',
      },
    },
    h(
      'svg',
      { width: 19, height: 19, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round' },
      h('path', { d: 'M12 3v2M12 19v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M3 12h2M19 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41' }),
      h('circle', { cx: 12, cy: 12, r: 4 }),
    ),
  );
}

function HelpGuideModal(props: { onClose: () => void }): any {
  const tips = [
    {
      title: '1. 暖色进度与唯一主按钮',
      body: '最上面只告诉你“正在干哪一步、到第几阶段、点哪个按钮”，点最大那颗暖橙按钮就一定没错！',
    },
    {
      title: '2. 每步都有“智能推理档位”与原因',
      body: '简单搜资料用「🍃轻快省钱档」帮您省思考额度，核心分析与终稿用「🧠精深思考档」保质量；只有核对发现缺口才会自动加力一档！',
    },
    {
      title: '3. 点一下步骤卡片展开全细节',
      body: '卡片里收进了完整任务目标、复杂度打分、查实的事实、诚实标注的数据缺口、核对通过率与这一步花了多少额度。',
    },
    {
      title: '4. 安全花费刹车绝不乱花钱',
      body: '默认 80 万额度安全刹车，到了会温柔暂停等你点「+40万」继续；成品随时点一下直接网页预览或复制全文。',
    },
  ];
  return h(
    'div',
    { className: 'wp12-modal-mask', role: 'dialog', 'aria-label': '怎么看懂这页' },
    h(
      'div',
      { className: 'wp12-modal' },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 } },
        h('h3', { style: { margin: 0 } }, '🌞 一分钟看懂暖暖工作手账'),
        h('button', { type: 'button', className: 'wp12-btn', onClick: props.onClose }, '知道啦'),
      ),
      h(
        'div',
        { className: 'wp12-grid-2' },
        tips.map((tip) =>
          h(
            'div',
            { key: tip.title, style: { background: 'var(--wp-soft)', borderRadius: 16, padding: 14, border: '1px solid var(--wp-border)' } },
            h('div', { style: { fontWeight: 700, marginBottom: 6, fontSize: 14 } }, tip.title),
            h('div', { style: { fontSize: 13, color: 'var(--wp-muted)' } }, tip.body),
          ),
        ),
      ),
    ),
  );
}

function SettingsModal(props: {
  settings: SettingsView;
  onClose: () => void;
  onSave: (next: SettingsView) => Promise<void>;
}): any {
  const [draft, setDraft] = ReactImpl!.useState<SettingsView>(props.settings);
  const [saving, setSaving] = ReactImpl!.useState(false);

  return h(
    'div',
    { className: 'wp12-modal-mask', role: 'dialog', 'aria-label': '省钱与偏好设置' },
    h(
      'div',
      { className: 'wp12-modal' },
      h('h3', { style: { marginTop: 0 } }, '🍬 智能推理选档与省钱设置'),
      h(
        'div',
        { style: { background: 'var(--wp-soft)', padding: 12, borderRadius: 16, marginBottom: 14, border: '1px solid var(--wp-border)' } },
        h('div', { style: { fontSize: 13, fontWeight: 700, marginBottom: 6 } }, '每个子任务的“质量 vs 省钱”选档策略'),
        h(
          'select',
          {
            value: draft.effortPolicy ?? 'balanced',
            onChange: (e: any) => setDraft({ ...draft, effortPolicy: e.target.value }),
            style: { width: '100%', padding: 9, borderRadius: 12, border: '1px solid var(--wp-border)', background: 'var(--wp-card)', color: 'var(--wp-text)' },
          },
          h('option', { value: 'balanced' }, '✨ 智能平衡省钱档（推荐：搜集用轻快档省钱，深析与成品给足高档）'),
          h('option', { value: 'ultra_saver' }, '🍃 极致省钱优先档（绝大多数步压低，真出缺口再自动加力）'),
          h('option', { value: 'quality_first' }, '🔥 质量优先档（核心分析/计算/终稿全开深思考）'),
        ),
      ),
      h(
        'div',
        { className: 'wp12-grid-2', style: { marginBottom: 14 } },
        h(
          'div',
          null,
          h('div', { style: { fontSize: 13, fontWeight: 700, marginBottom: 4 } }, '新任务默认安全花费上限'),
          h('input', {
            type: 'number',
            value: draft.defaultBudgetTokens,
            onChange: (e: any) => setDraft({ ...draft, defaultBudgetTokens: Math.max(10_000, Number(e.target.value) || 800_000) }),
            style: { width: '100%', padding: 9, borderRadius: 12, border: '1px solid var(--wp-border)', background: 'var(--wp-card)', color: 'var(--wp-text)' },
          }),
        ),
        h(
          'div',
          null,
          h('div', { style: { fontSize: 13, fontWeight: 700, marginBottom: 4 } }, '开工前怎么配合确认'),
          h(
            'select',
            {
              value: draft.clarificationMode,
              onChange: (e: any) => setDraft({ ...draft, clarificationMode: e.target.value }),
              style: { width: '100%', padding: 9, borderRadius: 12, border: '1px solid var(--wp-border)', background: 'var(--wp-card)', color: 'var(--wp-text)' },
            },
            h('option', { value: 'once_fused' }, '最多只问 1 次，且自动融合你在对话里的全部回答'),
            h('option', { value: 'zero_interrupt' }, '尽量不打扰，自动补齐全部关键维度直接开工'),
            h('option', { value: 'confirm_outline' }, '开工前先给我看大纲点确认'),
          ),
        ),
      ),
      h(
        'label',
        { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, fontWeight: 700, fontSize: 13 } },
        h('input', {
          type: 'checkbox',
          checked: draft.sidekick.enabled,
          onChange: (e: any) =>
            setDraft({
              ...draft,
              sidekick: { ...draft.sidekick, enabled: Boolean(e.target.checked) },
            }),
        }),
        '启用可选副手模型（默认关闭，开启后仅把资料搬运与初查分给更省钱的模型）',
      ),
      draft.sidekick.enabled
        ? h(
            'div',
            { style: { background: 'var(--wp-soft)', padding: 12, borderRadius: 14, marginBottom: 14, border: '1px solid var(--wp-border)' } },
            h(
              'div',
              { className: 'wp12-grid-2' },
              h('input', {
                placeholder: '服务商名（如 openrouter）',
                value: draft.sidekick.lightModel?.provider ?? '',
                onChange: (e: any) =>
                  setDraft({
                    ...draft,
                    sidekick: {
                      ...draft.sidekick,
                      lightModel: { provider: e.target.value, model: draft.sidekick.lightModel?.model ?? '' },
                    },
                  }),
                style: { padding: 8, borderRadius: 10, border: '1px solid var(--wp-border)', background: 'var(--wp-card)', color: 'var(--wp-text)' },
              }),
              h('input', {
                placeholder: '模型名称',
                value: draft.sidekick.lightModel?.model ?? '',
                onChange: (e: any) =>
                  setDraft({
                    ...draft,
                    sidekick: {
                      ...draft.sidekick,
                      lightModel: { provider: draft.sidekick.lightModel?.provider ?? '', model: e.target.value },
                    },
                  }),
                style: { padding: 8, borderRadius: 10, border: '1px solid var(--wp-border)', background: 'var(--wp-card)', color: 'var(--wp-text)' },
              }),
            ),
          )
        : null,
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'flex-end', gap: 10 } },
        h('button', { type: 'button', className: 'wp12-btn', onClick: props.onClose }, '取消'),
        h(
          'button',
          {
            type: 'button',
            className: 'wp12-btn wp12-btn-primary',
            disabled: saving,
            onClick: async () => {
              setSaving(true);
              try {
                await props.onSave(draft);
                props.onClose();
              } finally {
                setSaving(false);
              }
            },
          },
          saving ? '保存中…' : '保存设置',
        ),
      ),
    ),
  );
}

function Dashboard(props: { t: TranslateFn; onHome?: () => void }): any {
  const [plans, setPlans] = ReactImpl!.useState<PlanDetailView[]>([]);
  const [selectedId, setSelectedId] = ReactImpl!.useState<string>('');
  const [settings, setSettings] = ReactImpl!.useState<SettingsView>({
    defaultBudgetTokens: 800_000,
    maxConcurrency: 3,
    clarificationMode: 'once_fused',
    effortPolicy: 'balanced',
    sidekick: { enabled: false },
  });
  const [loading, setLoading] = ReactImpl!.useState(true);
  const [error, setError] = ReactImpl!.useState<string | null>(null);
  const [toast, setToast] = ReactImpl!.useState<string | null>(null);
  const [showSettings, setShowSettings] = ReactImpl!.useState(false);
  const [showHelp, setShowHelp] = ReactImpl!.useState(false);
  const [showMoreActions, setShowMoreActions] = ReactImpl!.useState(false);
  const [expandedUnits, setExpandedUnits] = ReactImpl!.useState<Record<string, boolean>>({});
  const [openSection, setOpenSection] = ReactImpl!.useState<'none' | 'ledger' | 'factors' | 'events'>('none');
  const [artifactModal, setArtifactModal] = ReactImpl!.useState<{ path: string; content: string; viewMode: 'preview' | 'source' } | null>(null);
  const [appearance, setAppearance] = ReactImpl!.useState<WpAppearance>(readAppearance());

  const loadAll = ReactImpl!.useCallback(async () => {
    try {
      const [plansRaw, settingsRaw] = await Promise.all([
        requestJson(PLANS_ENDPOINT),
        requestJson(SETTINGS_ENDPOINT).catch(() => null),
      ]);
      const list = normalizeList(plansRaw);
      setPlans(list);
      setSelectedId((prev) => (prev && list.some((p) => p.id === prev) ? prev : list[0]?.id ?? ''));
      if (settingsRaw && typeof settingsRaw === 'object' && (settingsRaw as Record<string, unknown>).settings) {
        setSettings((settingsRaw as Record<string, unknown>).settings as SettingsView);
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '读取计划列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  ReactImpl!.useEffect(() => {
    void loadAll();
    const timer = setInterval(() => void loadAll(), POLL_MS);
    return () => clearInterval(timer);
  }, [loadAll]);

  const active = plans.find((p) => p.id === selectedId) ?? plans[0] ?? null;

  async function handleAction(action: string, value?: number, autoResume?: boolean): Promise<void> {
    if (action === 'go_home') {
      props.onHome?.();
      return;
    }
    if (!active && action !== 'cleanup_stale') return;
    if (action === 'preview_deliverable' && active) {
      const delivUnit = active.units.find((u) => u.spec.deliverable) ?? active.units[active.units.length - 1];
      const path = delivUnit?.spec.outputs[0];
      if (!path) {
        setToast('当前计划还没有可预览的成品文件');
        return;
      }
      await openArtifact(active.id, path);
      return;
    }
    try {
      const targetId = active?.id ?? 'cleanup';
      const res = (await requestJson(controlUrl(targetId, action, value, autoResume), { method: 'POST' })) as {
        note?: string;
        archivedCount?: number;
      };
      setToast(
        res.note || (typeof res.archivedCount === 'number' ? `已归档清理 ${res.archivedCount} 个旧计划` : '操作已完成'),
      );
      setShowMoreActions(false);
      await loadAll();
    } catch (e) {
      setToast(e instanceof Error ? e.message : '操作未成功');
    }
  }

  async function openArtifact(planId: string, path: string): Promise<void> {
    try {
      const res = (await requestJson(artifactUrl(planId, path))) as { path: string; content: string };
      const isHtml = res.path.toLowerCase().endsWith('.html');
      setArtifactModal({ path: res.path, content: res.content, viewMode: isHtml ? 'preview' : 'source' });
    } catch (e) {
      setToast(e instanceof Error ? e.message : '打开文件失败');
    }
  }

  const toggleTheme = (): void => {
    const next: WpAppearance = appearance === 'cute' ? 'plain' : 'cute';
    setAppearance(next);
    try {
      window.localStorage?.setItem(APPEARANCE_KEY, next);
    } catch {
      // ignore
    }
  };

  const toggleUnit = (unitId: string): void => {
    setExpandedUnits((prev) => ({ ...prev, [unitId]: !prev[unitId] }));
  };

  const progress = active ? computePlanProgress(active) : null;
  const stages = active ? groupUnitsByStage(active.units) : [];
  const budgetPct = active
    ? Math.min(100, Math.round((active.usage.billedTokens / Math.max(1, active.budget.limitTokens)) * 100))
    : 0;
  const primaryAction = active ? primaryActionOf(active) : null;
  const coveredFactorsCount = active
    ? active.factors.filter((f) => f.status === 'covered' || f.status === 'gap_disclosed').length
    : 0;

  return h(
    'div',
    { className: 'wp12-root', 'data-theme': appearance },
    // 顶部暖心工具条
    h(
      'div',
      { className: 'wp12-topbar' },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 10 } },
        h(BrandWarmIcon, null),
        h(
          'div',
          null,
          h('div', { style: { fontSize: 18, fontWeight: 800, letterSpacing: '-0.01em' } }, props.t('title')),
          h('div', { style: { fontSize: 12, color: 'var(--wp-muted)' } }, props.t('subtitle')),
        ),
      ),
      h(
        'div',
        { style: { display: 'flex', gap: 7, flexWrap: 'wrap', alignItems: 'center' } },
        props.onHome ? h('button', { type: 'button', className: 'wp12-btn', onClick: props.onHome }, `← ${props.t('backHome')}`) : null,
        h('button', { type: 'button', className: 'wp12-btn', onClick: () => setShowHelp(true) }, props.t('helpGuide')),
        h('button', { type: 'button', className: 'wp12-btn', onClick: () => setShowSettings(true) }, props.t('settings')),
        h(
          'button',
          { type: 'button', className: 'wp12-btn', onClick: toggleTheme },
          appearance === 'cute' ? props.t('plainMode') : props.t('cuteMode'),
        ),
        h('button', { type: 'button', className: 'wp12-btn', onClick: () => void loadAll() }, props.t('refresh')),
      ),
    ),

    // 手机窄屏专属紧凑任务切换胶囊（绝不占满半屏）
    plans.length > 0
      ? h(
          'div',
          { className: 'wp12-mobile-picker' },
          h(
            'select',
            {
              'aria-label': '切换当前工作计划',
              value: active?.id ?? '',
              onChange: (e: any) => setSelectedId(e.target.value),
              style: {
                width: '100%',
                padding: '10px 14px',
                borderRadius: 16,
                border: '1.5px solid var(--wp-border)',
                background: 'var(--wp-card)',
                color: 'var(--wp-text)',
                fontWeight: 700,
                fontSize: 13.5,
                fontFamily: 'inherit',
              },
            },
            plans.map((p) => {
              const prog = computePlanProgress(p);
              return h(
                'option',
                { key: p.id, value: p.id },
                `${p.title}（${stateLabel(p.state)} · ${prog.doneCount}/${prog.totalCount}步）`,
              );
            }),
          ),
        )
      : null,

    toast
      ? h(
          'div',
          {
            className: 'wp12-card',
            style: {
              maxWidth: 1180,
              margin: '0 auto 12px',
              background: 'var(--wp-soft)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
            },
          },
          h('span', { style: { fontSize: 13, fontWeight: 600 } }, toast),
          h('button', { type: 'button', className: 'wp12-btn', onClick: () => setToast(null) }, '知道啦'),
        )
      : null,

    // 主内容栅格
    h(
      'div',
      { className: 'wp12-shell' },
      // 桌面左侧任务清单（手机自动隐去改用顶部胶囊）
      h(
        'div',
        { className: 'wp12-card wp12-sidebar-list' },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 } },
          h('strong', { style: { fontSize: 14 } }, `工作手账列表 (${plans.length})`),
          plans.some((p) => p.sessionOnline === false && p.state !== 'done')
            ? h(
                'button',
                { type: 'button', className: 'wp12-btn', style: { padding: '3px 9px', fontSize: 11 }, onClick: () => void handleAction('cleanup_stale') },
                '清理离线',
              )
            : null,
        ),
        loading
          ? h('div', { style: { fontSize: 13, color: 'var(--wp-muted)' } }, LOADING_LABEL)
          : error
            ? h('div', { style: { fontSize: 13, color: 'var(--wp-bad)' } }, error)
            : plans.length === 0
              ? h('div', { style: { fontSize: 13, color: 'var(--wp-muted)' } }, '还没有复杂任务计划，回对话里发一条复杂任务就会自动出现暖暖卡片～')
              : plans.map((item) => {
                  const prog = computePlanProgress(item);
                  const selected = item.id === active?.id;
                  return h(
                    'div',
                    {
                      key: item.id,
                      onClick: () => setSelectedId(item.id),
                      style: {
                        padding: '10px 12px',
                        borderRadius: 16,
                        marginBottom: 8,
                        cursor: 'pointer',
                        border: selected ? '2px solid var(--wp-accent)' : '1px solid var(--wp-border)',
                        background: selected ? 'var(--wp-soft)' : 'transparent',
                      },
                    },
                    h('div', { style: { fontWeight: 700, fontSize: 13, marginBottom: 5 } }, item.title),
                    h(
                      'div',
                      { style: { fontSize: 11.5, color: 'var(--wp-muted)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
                      h('span', { className: 'wp12-pill', 'data-tone': stateTone(item.state), style: { fontSize: 11, padding: '2px 8px' } }, stateLabel(item.state)),
                      h('span', null, `${prog.percent}% · ${prog.doneCount}/${prog.totalCount}步`),
                    ),
                  );
                }),
      ),

      // 右侧主画布
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 14, minWidth: 0 } },
        !active || !progress
          ? h('div', { className: 'wp12-card' }, loading ? LOADING_LABEL : '请在上方或左侧选择一个工作计划查看详情。')
          : [
              // 1. 首屏四句话总览卡 + 呼吸暖色进度条 + 唯一主按钮 + 更多收拢
              h(
                'div',
                { key: 'hero', className: 'wp12-card' },
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' } },
                  h(
                    'div',
                    { style: { flex: '1 1 280px', minWidth: 0 } },
                    h(
                      'div',
                      { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                      h('span', { className: 'wp12-pill', 'data-tone': stateTone(active.state) }, stateLabel(active.state)),
                      active.state === 'done' || active.criticReport
                        ? h(
                            'span',
                            {
                              className: 'wp12-pill',
                              'data-tone': active.criticReport?.auditState === 'semantic_audited' ? 'ok' : 'warn',
                            },
                            `终审：${auditStateLabel(active.criticReport?.auditState)}`,
                          )
                        : null,
                      progress.totalStages > 0
                        ? h(
                            'span',
                            { className: 'wp12-pill', 'data-tone': 'accent' },
                            `第 ${progress.currentStage}/${progress.totalStages} 阶段 · 总进度 ${progress.percent}%`,
                          )
                        : null,
                    ),
                    h('h2', { style: { margin: '8px 0 4px', fontSize: 19, lineHeight: 1.3 } }, active.title),
                    h('div', { style: { fontSize: 13, color: 'var(--wp-muted)' } }, `当前动态：${progress.currentStepText}`),
                    active.criticReport?.summary
                      ? h(
                          'div',
                          { style: { fontSize: 12.5, color: 'var(--wp-muted)' } },
                          `终审结论：${active.criticReport.summary}`,
                        )
                      : null,
                    active.foundation?.userModelPolicy
                      ? h(
                          'div',
                          { style: { fontSize: 12.5, color: 'var(--wp-muted)' } },
                          `模型：${active.foundation.userModelPolicy.provider ?? '?'} / ${active.foundation.userModelPolicy.model ?? '?'} · 档位上限：${active.foundation.userModelPolicy.ceilingEffort ?? '未知'} · 主规划/终审档：${active.foundation.userModelPolicy.mainEffort ?? '未知'}`,
                        )
                      : null,
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8 } },
                    primaryAction
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: primaryAction.tone === 'neutral' ? 'wp12-btn' : 'wp12-btn wp12-btn-primary',
                            onClick: () => void handleAction(primaryAction.action, primaryAction.value, primaryAction.autoResume),
                          },
                          primaryAction.label,
                        )
                      : null,
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'wp12-btn',
                        style: { fontSize: 12, padding: '4px 11px' },
                        onClick: () => setShowMoreActions((v) => !v),
                      },
                      showMoreActions ? '收起更多 ▲' : '更多操作 ▾',
                    ),
                  ),
                ),
                // 总进度条
                h('div', { className: 'wp12-bar-bg', style: { marginTop: 12 } }, h('div', { className: 'wp12-bar-fill', style: { width: `${progress.percent}%` } })),
                primaryAction
                  ? h('div', { style: { fontSize: 12, color: 'var(--wp-muted)' } }, `💡 ${primaryAction.help}`)
                  : null,
                active.pacerNote
                  ? h(
                      'div',
                      { style: { marginTop: 8, padding: '8px 12px', borderRadius: 12, background: 'var(--wp-soft)', fontSize: 12.5 } },
                      active.pacerNote,
                    )
                  : null,
                showMoreActions
                  ? h(
                      'div',
                      { style: { marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--wp-border)', display: 'flex', gap: 8, flexWrap: 'wrap' } },
                      active.state === 'running'
                        ? h('button', { type: 'button', className: 'wp12-btn', onClick: () => void handleAction('hold') }, '暂停')
                        : h('button', { type: 'button', className: 'wp12-btn', onClick: () => void handleAction('replan') }, '重新深度拆解'),
                      h('button', { type: 'button', className: 'wp12-btn', onClick: () => void handleAction('archive') }, '归档收走'),
                      active.state !== 'done' && active.state !== 'cancelled'
                        ? h('button', { type: 'button', className: 'wp12-btn', onClick: () => void handleAction('cancel') }, '取消计划')
                        : null,
                      h('button', { type: 'button', className: 'wp12-btn', onClick: () => void handleAction('cleanup_stale') }, '一键清理离线旧任务'),
                    )
                  : null,
              ),

              // 2. 花费与安全刹车条（带一键快捷加额度胶囊）
              h(
                'div',
                { key: 'budget', className: 'wp12-card' },
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 } },
                  h('strong', { style: { fontSize: 14 } }, '🛡️ 花费与安全刹车条'),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
                    h(
                      'span',
                      { style: { fontSize: 12.5, color: 'var(--wp-muted)' } },
                      `已用 ${fmtNum(active.usage.billedTokens)} / token 上限 ${fmtNum(active.budget.limitTokens)}（缓存读取 ${fmtNum(active.usage.cacheReadTokens)}，单独按缓存价核算）${typeof active.budget.usdLimit === 'number' ? ` · 美元上限 $${active.budget.usdLimit.toFixed(2)}` : ''}`,
                    ),
                    [200_000, 400_000, 800_000].map((inc) =>
                      h(
                        'button',
                        {
                          key: inc,
                          type: 'button',
                          className: 'wp12-btn',
                          style: { fontSize: 12, padding: '4px 10px' },
                          onClick: () =>
                            void handleAction('budget', active.budget.limitTokens + inc, active.state === 'paused_budget'),
                        },
                        `+${Math.round(inc / 10_000)}万`,
                      ),
                    ),
                  ),
                ),
                h('div', { className: 'wp12-bar-bg' }, h('div', { className: 'wp12-bar-fill', style: { width: `${budgetPct}%` } })),
              ),

              // 3. 大模型整体深度拆解思路提示条
              active.decompositionRationale
                ? h(
                    'div',
                    { key: 'rationale', className: 'wp12-card', style: { background: 'var(--wp-soft)', padding: '12px 16px' } },
                    h('div', { style: { fontSize: 12.5, fontWeight: 700, marginBottom: 4 } }, '🧠 AI 深度拆解与省钱思路'),
                    h('div', { style: { fontSize: 13, color: 'var(--wp-muted)' } }, active.decompositionRationale),
                  )
                : null,

              // 4. 分阶段（第1/2/3阶段）暖色手账子任务卡片（点开看全细节）
              h(
                'div',
                { key: 'stages', className: 'wp12-card' },
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: 12 } },
                  h('strong', { style: { fontSize: 15 } }, `📋 分阶段子任务明细（共 ${stages.length} 个阶段 · ${active.units.length} 步）`),
                  h('span', { style: { fontSize: 12, color: 'var(--wp-muted)' } }, '点一下任意步骤卡片，即可展开完整目标、依据与核对详情'),
                ),
                stages.length === 0
                  ? h(
                      'div',
                      { style: { padding: 14, borderRadius: 14, background: 'var(--wp-soft)', fontSize: 13, color: 'var(--wp-muted)' } },
                      active.state === 'awaiting_clarification'
                        ? '正在等你回答对话里的关键问题；一收到你的答复，马上为你深度拆解成多阶段子任务！'
                        : '暂无步骤明细。',
                    )
                  : stages.map((stage) => {
                      const stagePct =
                        stage.totalCount > 0 ? Math.round((stage.doneCount / stage.totalCount) * 100) : 0;
                      return h(
                        'div',
                        { key: `stage-${stage.stageIndex}`, className: 'wp12-stage-block' },
                        h(
                          'div',
                          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                          h('strong', { style: { fontSize: 13.5 } }, stage.label),
                          h(
                            'span',
                            { className: 'wp12-pill', 'data-tone': stage.doneCount === stage.totalCount ? 'ok' : stage.activeCount > 0 ? 'busy' : 'neutral' },
                            stage.doneCount === stage.totalCount
                              ? `本阶段已完成 (${stage.doneCount}/${stage.totalCount})`
                              : `已完成 ${stage.doneCount}/${stage.totalCount} 步 (${stagePct}%)`,
                          ),
                        ),
                        stage.units.map((u) => {
                          const isExpanded = Boolean(expandedUnits[u.spec.id]);
                          const effortInfo = effortBadgeOf(
                            u.resolvedEffort ?? u.spec.effort,
                            u.escalatedFromEffort,
                          );
                          const effortExplain = u.effortReason ?? u.spec.effortReason ?? '';
                          const unitPct =
                            u.state === 'done' || u.state === 'skipped'
                              ? 100
                              : u.state === 'repairing'
                                ? 75
                                : u.state === 'running'
                                  ? 45
                                  : 0;
                          const vr = u.verifyResult;
                          const durationTxt = fmtDuration(u.startedAt, u.finishedAt);

                          return h(
                            'div',
                            {
                              key: u.spec.id,
                              className: 'wp12-unit-card',
                              'data-expanded': isExpanded ? 'true' : 'false',
                            },
                            // 卡片头部（点击展开/收起全细节）
                            h(
                              'div',
                              {
                                onClick: () => toggleUnit(u.spec.id),
                                style: { cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8, flexWrap: 'wrap' },
                              },
                              h(
                                'div',
                                { style: { flex: '1 1 240px', minWidth: 0 } },
                                h(
                                  'strong',
                                  { style: { fontSize: 14 } },
                                  `${roleIconText(u.spec.role)} ${u.spec.id} · ${u.spec.title}${u.spec.deliverable ? ' 🎁最终成品' : ''}`,
                                ),
                                h(
                                  'div',
                                  { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6, alignItems: 'center' } },
                                  h('span', { className: 'wp12-pill', 'data-tone': stateTone(u.state) }, `${roleLabel(u.spec.role)} · ${unitStateLabel(u.state)}`),
                                  h('span', { className: 'wp12-pill', 'data-tone': effortInfo.tone }, `${effortInfo.emoji} ${effortInfo.label}`),
                                  effortInfo.escalatedNote
                                    ? h('span', { className: 'wp12-pill', 'data-tone': 'warn' }, effortInfo.escalatedNote)
                                    : null,
                                  u.spec.computeToCode ? h('span', { className: 'wp12-pill', 'data-tone': 'accent' }, '🧮 程序精确算') : null,
                                  u.modelUsed?.isSidekick ? h('span', { className: 'wp12-pill' }, `副手:${u.modelUsed.model}`) : null,
                                  vr
                                    ? h(
                                        'span',
                                        { className: 'wp12-pill', 'data-tone': vr.passed ? 'ok' : 'warn' },
                                        `核对 ${vr.passedCount}/${vr.totalCount}`,
                                      )
                                    : null,
                                ),
                              ),
                              h(
                                'span',
                                { style: { fontSize: 12, color: 'var(--wp-accent)', fontWeight: 700, flex: 'none' } },
                                isExpanded ? '收起细节 ▲' : '点看全细节 ▾',
                              ),
                            ),

                            // 摘要行 + 推理选档大白话理由
                            h(
                              'div',
                              { style: { fontSize: 13, color: 'var(--wp-muted)', marginTop: 8 } },
                              u.report?.summary || u.spec.objective,
                            ),
                            effortExplain
                              ? h(
                                  'div',
                                  { style: { fontSize: 12, color: 'var(--wp-muted)', marginTop: 5 } },
                                  `🎯 选档原因：${effortExplain}`,
                                )
                              : null,

                            // 单步迷你进度条
                            h('div', { className: 'wp12-mini-bar' }, h('div', { className: 'wp12-mini-fill', style: { width: `${unitPct}%` } })),

                            u.failureMessage
                              ? h('div', { style: { fontSize: 12.5, color: 'var(--wp-bad)', marginTop: 6, fontWeight: 600 } }, `⚠️ 卡点提示：${u.failureMessage}`)
                              : null,

                            // 关联要素徽章 + 产物预览按钮
                            h(
                              'div',
                              { style: { marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
                              (u.spec.factorIds ?? []).map((fid) =>
                                h('span', { key: fid, className: 'wp12-pill', style: { fontSize: 11, padding: '2px 7px' } }, fid),
                              ),
                              u.spec.outputs.map((outPath) =>
                                h(
                                  'button',
                                  {
                                    key: outPath,
                                    type: 'button',
                                    className: 'wp12-btn',
                                    style: { fontSize: 12, padding: '4px 11px' },
                                    onClick: (e: any) => {
                                      e?.stopPropagation?.();
                                      void openArtifact(active.id, outPath);
                                    },
                                  },
                                  `📄 预览 ${outPath}`,
                                ),
                              ),
                            ),

                            // 展开全细节抽屉
                            isExpanded
                              ? h(
                                  'div',
                                  { className: 'wp12-detail-drawer' },
                                  h('div', null, h('strong', null, '📌 本步完整目标：'), u.spec.objective),
                                  h(
                                    'div',
                                    { style: { display: 'flex', gap: 14, flexWrap: 'wrap', color: 'var(--wp-muted)' } },
                                    h(
                                      'span',
                                      null,
                                      `🔗 前置依赖：${(u.spec.dependsOn?.length ?? 0) > 0 ? u.spec.dependsOn!.join('、') : '无（第 1 阶段直接开跑）'}`,
                                    ),
                                    typeof u.spec.complexityScore === 'number'
                                      ? h('span', null, `📊 复杂度评估：${u.spec.complexityScore}/100`)
                                      : null,
                                    durationTxt ? h('span', null, `⏱️ 用时：${durationTxt}`) : null,
                                    h('span', null, `💰 本步消耗：${fmtNum(u.tokens?.billedTokens)}`),
                                  ),
                                  u.report?.facts && u.report.facts.length > 0
                                    ? h(
                                        'div',
                                        null,
                                        h('strong', null, '✅ 已核实写入的关键事实：'),
                                        u.report.facts.map((fact, idx) => h('div', { key: idx, style: { paddingLeft: 10 } }, `• ${fact}`)),
                                      )
                                    : null,
                                  u.report?.gaps && u.report.gaps.length > 0
                                    ? h(
                                        'div',
                                        { style: { color: 'var(--wp-warn)' } },
                                        h('strong', null, '📝 诚实披露的数据缺口：'),
                                        u.report.gaps.map((g, idx) => h('div', { key: idx, style: { paddingLeft: 10 } }, `• ${g}`)),
                                      )
                                    : null,
                                  vr && vr.gaps.length > 0
                                    ? h(
                                        'div',
                                        { style: { color: 'var(--wp-bad)' } },
                                        h('strong', null, '🔧 核对发现需补齐项：'),
                                        vr.gaps.map((g, idx) => h('div', { key: idx, style: { paddingLeft: 10 } }, `• ${g}`)),
                                      )
                                    : null,
                                )
                              : null,
                          );
                        }),
                      );
                    }),
              ),

              // 5. 可折叠辅助详情卡（我的全部要求 / 全方位分析维度 / 实时工作小记）
              h(
                'div',
                { key: 'drawers', className: 'wp12-card', style: { display: 'flex', flexDirection: 'column', gap: 10 } },
                h(
                  'div',
                  { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: openSection === 'ledger' ? 'wp12-btn wp12-btn-primary' : 'wp12-btn',
                      onClick: () => setOpenSection((s) => (s === 'ledger' ? 'none' : 'ledger')),
                    },
                    `📌 我的全部要求 (${active.ledger.mandatoryClauses.length})`,
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: openSection === 'factors' ? 'wp12-btn wp12-btn-primary' : 'wp12-btn',
                      onClick: () => setOpenSection((s) => (s === 'factors' ? 'none' : 'factors')),
                    },
                    `🧭 全方位分析维度 (${coveredFactorsCount}/${active.factors.length})`,
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: openSection === 'events' ? 'wp12-btn wp12-btn-primary' : 'wp12-btn',
                      onClick: () => setOpenSection((s) => (s === 'events' ? 'none' : 'events')),
                    },
                    `📝 实时工作小记 (${active.events?.length ?? 0})`,
                  ),
                ),
                openSection === 'ledger'
                  ? h(
                      'div',
                      { style: { paddingTop: 8, borderTop: '1px dashed var(--wp-border)' } },
                      active.ledger.mandatoryClauses.map((clause) =>
                        h(
                          'div',
                          {
                            key: clause.id,
                            style: { fontSize: 13, marginBottom: 8, paddingLeft: 10, borderLeft: '3px solid var(--wp-accent)' },
                          },
                          `${clause.id}. ${clause.text}`,
                        ),
                      ),
                    )
                  : null,
                openSection === 'factors'
                  ? h(
                      'div',
                      { style: { paddingTop: 8, borderTop: '1px dashed var(--wp-border)' } },
                      active.factors.length === 0
                        ? h('div', { style: { fontSize: 13, color: 'var(--wp-muted)' } }, '等待澄清后自动生成全维度分析清单。')
                        : active.factors.map((f) =>
                            h(
                              'div',
                              { key: f.id, style: { fontSize: 13, marginBottom: 10, display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'flex-start' } },
                              h(
                                'div',
                                null,
                                h('strong', null, `${f.id} · ${f.title}`),
                                h('div', { style: { fontSize: 12, color: 'var(--wp-muted)' } }, f.whyItMatters),
                              ),
                              h(
                                'span',
                                { className: 'wp12-pill', 'data-tone': f.status === 'covered' ? 'ok' : f.status === 'gap_disclosed' ? 'warn' : 'neutral', style: { flex: 'none' } },
                                factorStatusLabel(f.status),
                              ),
                            ),
                          ),
                    )
                  : null,
                openSection === 'events'
                  ? h(
                      'div',
                      { style: { paddingTop: 8, borderTop: '1px dashed var(--wp-border)' } },
                      [...(active.events ?? [])]
                        .slice(-20)
                        .reverse()
                        .map((ev, idx) =>
                          h(
                            'div',
                            { key: idx, style: { fontSize: 12.5, marginBottom: 6, color: 'var(--wp-muted)' } },
                            `${fmtClock(ev.timestamp)} · ${ev.text}`,
                          ),
                        ),
                    )
                  : null,
              ),
            ],
      ),
    ),

    showSettings
      ? h(SettingsModal, {
          settings,
          onClose: () => setShowSettings(false),
          onSave: async (next: SettingsView) => {
            const res = (await requestJson(SETTINGS_ENDPOINT, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(next),
            })) as { settings: SettingsView };
            setSettings(res.settings);
            setToast('设置已保存，新任务立即按你的偏好智能选档');
          },
        })
      : null,

    showHelp ? h(HelpGuideModal, { onClose: () => setShowHelp(false) }) : null,

    artifactModal
      ? h(
          'div',
          { className: 'wp12-modal-mask', role: 'dialog', 'aria-label': '成品文件预览' },
          h(
            'div',
            { className: 'wp12-modal' },
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 8, flexWrap: 'wrap' } },
              h('strong', { style: { fontSize: 14 } }, `📄 ${artifactModal.path}`),
              h(
                'div',
                { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                artifactModal.path.toLowerCase().endsWith('.html')
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'wp12-btn',
                        onClick: () =>
                          setArtifactModal((prev) =>
                            prev ? { ...prev, viewMode: prev.viewMode === 'preview' ? 'source' : 'preview' } : null,
                          ),
                      },
                      artifactModal.viewMode === 'preview' ? '查看源码' : '网页效果预览',
                    )
                  : null,
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'wp12-btn',
                    onClick: async () => {
                      const ok = await copyTextSafe(artifactModal.content);
                      setToast(ok ? '已复制全文到剪贴板！' : '复制未能触发，可手动全选文本复制');
                    },
                  },
                  '一键复制全文',
                ),
                h('button', { type: 'button', className: 'wp12-btn wp12-btn-primary', onClick: () => setArtifactModal(null) }, '关闭'),
              ),
            ),
            artifactModal.path.toLowerCase().endsWith('.html') && artifactModal.viewMode === 'preview'
              ? h('iframe', {
                  title: artifactModal.path,
                  sandbox: '',
                  srcDoc: artifactModal.content,
                  style: {
                    width: '100%',
                    height: '62vh',
                    border: '1.5px solid var(--wp-border)',
                    borderRadius: 14,
                    background: '#ffffff',
                  },
                })
              : h(
                  'pre',
                  {
                    style: {
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      background: 'var(--wp-soft)',
                      padding: 14,
                      borderRadius: 14,
                      fontSize: 12.5,
                      border: '1px solid var(--wp-border)',
                    },
                  },
                  artifactModal.content,
                ),
          ),
        )
      : null,
  );
}

function createErrorBoundaryClass(reactApi: ReactApi | null): any {
  const BaseComponent = (reactApi && reactApi.Component ? reactApi.Component : Object) as new (
    props: AnyProps,
  ) => AnyProps;
  return class ErrorBoundary extends BaseComponent {
    state = { hasError: false, message: '' };
    static getDerivedStateFromError(error: unknown) {
      return { hasError: true, message: error instanceof Error ? error.message : String(error) };
    }
    render() {
      if (this.state.hasError) {
        return h('div', { className: 'wp12-card' }, `面板展示遇到小问题：${this.state.message}`);
      }
      return (this as any).props?.children ?? null;
    }
  };
}

function makeTranslator(ctx: PluginContext): TranslateFn {
  const bound = ctx.locale.bind?.(NAMESPACE);
  return (key: string): string => bound?.(key) ?? LOCALE.zh[key] ?? key;
}

const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : undefined;
if (loader) {
  try {
    loader.load({
      id: MODULE_ID,
      factory: (requireFn: (id: string) => unknown) => {
        ReactImpl = requireFn('react') as ReactApi;
        const ErrorBoundary = createErrorBoundaryClass(ReactImpl);
        return {
          id: MODULE_ID,
          inject: ['slots', 'locale', 'layout'],
          components: { Dashboard, SettingsModal, HelpGuideModal, SidebarIcon, ErrorBoundary },
          locales: LOCALE,
          internals: {
            normalizeList,
            normalizeDetail,
            controlUrl,
            artifactUrl,
            requestJson,
            stateLabel,
            unitStateLabel,
            factorStatusLabel,
            roleLabel,
            primaryActionOf,
            fmtNum,
            groupUnitsByStage,
            effortBadgeOf,
            computePlanProgress,
            STYLE_TEXT,
            PLANS_ENDPOINT,
            CONTROL_ENDPOINT,
            ARTIFACT_ENDPOINT,
            SETTINGS_ENDPOINT,
            LOADING_LABEL,
          },
          apply(ctx: PluginContext): void {
            ctx.effect(() => injectStyles());
            ctx.effect(() => {
              const d1 = ctx.locale.register?.(NAMESPACE, 'zh', { ...LOCALE.zh });
              let d2: (() => void) | void;
              try {
                d2 = ctx.locale.register?.(NAMESPACE, 'en', { ...LOCALE.en });
              } catch (err) {
                if (typeof d1 === 'function') d1();
                throw err;
              }
              return () => {
                if (typeof d1 === 'function') d1();
                if (typeof d2 === 'function') d2();
              };
            });
            const translate = makeTranslator(ctx);
            const onHome = (): void => {
              try {
                ctx.layout?.selectPanel?.('conversation');
              } catch {
                // 宿主未提供 layout 切换时静默降级
              }
            };
            const Guarded = (props: AnyProps): any =>
              ReactImpl!.createElement(
                ErrorBoundary as never,
                null,
                ReactImpl!.createElement(Dashboard as never, { ...props, t: translate, onHome } as never),
              );
            ctx.slots.inject('main', () =>
              ctx.slots.register({ name: 'main', key: 'workplan', locale: NAMESPACE, inject: () => ({ t: translate }) }, Guarded),
            );
            ctx.slots.inject('sidebar.panellist', () =>
              ctx.slots.register(
                { name: 'sidebar.panellist', id: 'workplan', order: 6, label: () => translate('panel'), locale: NAMESPACE },
                SidebarIcon,
              ),
            );
          },
        };
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('duplicate factory registration')) {
      throw error;
    }
  }
}
})();
