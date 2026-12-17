import type { PlanV12 } from './types.js';

/**
 * DSH 协作权威的唯一判断层。
 *
 * 插件有两套会“自己往下走”的机制：DSH 的 /plan、/goal，以及插件自己的工作计划。
 * 这里只回答谁说了算，不读文件、不发模型请求，也不修改 DSH 的状态。
 */

export type DshAuthorityMode = 'normal' | 'plan' | 'goal' | 'plan+goal';
export type DshGoalPhase = 'active' | 'paused' | 'blocked' | 'complete';

export interface DshGoalView {
  readonly id: string;
  readonly objectiveFingerprint: string;
  readonly phase: DshGoalPhase;
  readonly roundsStarted: number;
  readonly maxGoalRounds: number;
}

/** 计划模式事实：pending 只在宿主提供该字段时存在。 */
export type DshPlanModeFacts =
  | { readonly installed: false }
  | { readonly installed: true; readonly known: false }
  | {
      readonly installed: true;
      readonly known: true;
      readonly loggedActive: boolean;
      readonly pending?: boolean;
      readonly effectiveActive: boolean;
    };

export type DshGoalFacts =
  | { readonly installed: false }
  | { readonly installed: true; readonly known: false }
  | { readonly installed: true; readonly known: true; readonly current?: DshGoalView };

export interface DshAuthorityFacts {
  readonly planMode: DshPlanModeFacts;
  readonly goal: DshGoalFacts;
}

export interface DshAuthorityDecision {
  readonly mode: DshAuthorityMode;
  /** 真正用于拦截自动规划和启动的“计划模式此刻有效”判断。 */
  readonly planModeActive: boolean;
  /** DSH 记录里仍处于计划模式，或刚批准、即将提交退出。用于释放文件封条。 */
  readonly planModeEngaged: boolean;
  /** 计划刚被批准、DSH 正在提交退出计划模式的那一步。 */
  readonly planModeHandoff: boolean;
  readonly planModeKnown: boolean;
  /** 目标服务存在但读不出状态；这时不能用“不知道”冒充“没有目标”。 */
  readonly goalStateUnknown: boolean;
  readonly goalPresent: boolean;
  readonly goal?: DshGoalView;
  /** 自动规划是否需要让路。目标本身不是自动规划触发源，真正的用户消息仍按原逻辑。 */
  readonly autoPlanAllowed: boolean;
  /** 工作计划的执行、续跑、重计划是否允许越过 DSH 计划模式。 */
  readonly executeAllowed: boolean;
  readonly goalLifecycleExternal: boolean;
  readonly headline: string;
  readonly message: string;
}

function goalPhaseLabel(phase: DshGoalPhase): string {
  switch (phase) {
    case 'active': return '进行中';
    case 'paused': return '已暂停';
    case 'blocked': return '受阻';
    case 'complete': return '已完成';
  }
}

export function resolveDshAuthority(facts: DshAuthorityFacts): DshAuthorityDecision {
  const pm = facts.planMode;
  const planUnknown = pm.installed && !pm.known;
  const planModeActive = pm.installed && (!pm.known || pm.effectiveActive);
  const loggedActive = pm.installed && pm.known ? pm.loggedActive : false;
  const planModeEngaged = pm.installed && (!pm.known || loggedActive || planModeActive);
  const planModeHandoff = pm.installed && pm.known && loggedActive && !pm.effectiveActive;

  const goalUnknown = facts.goal.installed && !facts.goal.known;
  const goal = facts.goal.installed && facts.goal.known ? facts.goal.current : undefined;
  const goalPresent = goal !== undefined;

  let mode: DshAuthorityMode;
  if (planModeActive && goalPresent) mode = 'plan+goal';
  else if (planModeActive) mode = 'plan';
  else if (goalPresent) mode = 'goal';
  else mode = 'normal';

  let headline = '正常执行';
  let message = '';
  if (planUnknown) {
    headline = 'DSH 计划模式状态未知：插件先让路';
    message =
      '暂时读不到 DSH 当前是不是计划模式。为避免抢跑，dsh-workplan 现在不自动规划、不执行工作计划；读清楚后再继续。这条让路不影响 DSH 自己的计划功能。';
  } else if (planModeActive) {
    headline = goalPresent ? 'DSH 计划模式优先：插件让路' : 'DSH 计划模式：插件让路';
    message =
      '当前是 DSH 计划模式。dsh-workplan 不自动建立、也不执行工作计划，请先按 DSH 的 exit_plan_mode 流程完成计划评审。旧工作计划已冻结，不会自己恢复。' +
      (goalPresent ? ' DSH 目标仍由目标系统管理，本插件不会改动它。' : '');
  } else if (planModeHandoff) {
    headline = 'DSH 计划刚刚处理：旧工作计划需你确认';
    message =
      'DSH 的计划评审刚结束，路线可能变化。dsh-workplan 不会自动续跑旧计划；只有你明确确认后，才会按旧计划继续。';
  } else if (goalUnknown) {
    headline = 'DSH 目标状态未知：插件先让路';
    message =
      '暂时读不到 DSH 当前目标的状态。为避免在目标已经暂停、完成或被修改时继续抢跑，dsh-workplan 暂不自动规划或执行工作计划；本插件不会修改目标。';
  } else if (goalPresent && goal) {
    headline = `DSH 目标进行中（第 ${goal.roundsStarted}/${goal.maxGoalRounds} 轮，${goalPhaseLabel(goal.phase)}）`;
    message =
      `当前有 DSH 目标（第 ${goal.roundsStarted}/${goal.maxGoalRounds} 轮，阶段：${goalPhaseLabel(goal.phase)}）。` +
      '目标何时继续或结束由 DSH 目标管理；dsh-workplan 的计划完成只代表当前这一段工作完成，不代表目标完成，也不会替目标写完成状态。';
  }

  return {
    mode,
    planModeActive,
    planModeEngaged,
    planModeHandoff,
    planModeKnown: !planUnknown,
    goalStateUnknown: goalUnknown,
    goalPresent,
    ...(goal ? { goal } : {}),
    autoPlanAllowed: !planModeActive && !goalUnknown,
    executeAllowed: !planModeActive && !goalUnknown,
    goalLifecycleExternal: facts.goal.installed,
    headline,
    message,
  };
}

export interface PlanAuthorityContext {
  readonly planModeActive: boolean;
  readonly planModeEngaged: boolean;
  readonly planModeHandoff: boolean;
  readonly goalPresent: boolean;
  readonly goal?: DshGoalView;
}

export function authorityContextOf(decision: DshAuthorityDecision): PlanAuthorityContext {
  return {
    planModeActive: decision.planModeActive,
    planModeEngaged: decision.planModeEngaged,
    planModeHandoff: decision.planModeHandoff,
    goalPresent: decision.goalPresent,
    ...(decision.goal ? { goal: decision.goal } : {}),
  };
}

export function isTerminalPlan(plan: PlanV12): boolean {
  return plan.state === 'done' || plan.state === 'done_with_gaps' || plan.state === 'cancelled';
}

/**
 * 判断这份工作计划的成品封条是否要让路。
 * - DSH 计划模式（含刚批准退出的一步）接管时让路，避免正式计划被旧封条卡住；
 * - 有 DSH 目标的当前会话里，已经完成的计划不再锁死目标后续轮次；
 * - 已进入待确认/已释放状态的计划不再作为文件墙。
 */
export function planProtectionSuspended(plan: PlanV12, authority: PlanAuthorityContext): boolean {
  if (plan.collaboration?.hold || plan.collaboration?.protectionReleased) return true;
  if (authority.planModeEngaged) return true;
  if (authority.goalPresent && isTerminalPlan(plan)) return true;
  return false;
}
