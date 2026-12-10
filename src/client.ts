// dsh-workplan 9.1.0 · 看板（浏览器端，单文件经典脚本；第六次全量重写）
//
// 这一版整份重写，但对外一切照旧：同样的标题栏 / 状态卡 / 三个数字 / 计划列表 /
// 子任务卡 / 证据折叠，同样的配色、间距、字体与文案，同样的 `window.__ModuleLoader__.load`
// 单文件结构与 `{ id, factory }` 接口。界面上的"成本信息"仍然只有三条，且只在数据真的
// 带了新字段时才出现（旧数据一个像素都不变）：
//   1. 子任务档位标签后面追加"把握 90% · 约 4100 tokens"（有 effortConfidence / effortCost 时）；
//      定档理由 effortReason 仍然只做悬停提示，不占版面。
//   2. 计划头部追加"质量模式：质量优先 / 平衡 / 省钱"（有 qualityMode 时）。
//   3. 子任务带起跑档（effortStartTier）且与计划档不同时，档位标签前面加"起跑 轻 · low → "
//      （第六次重写新增：让人一眼看出"这一跑从哪档起跑、目标哪档"）；缺失或相同都不显示。
//
// 仍然必须守住的既有修复（任何一条退化都算事故）：
//   · skipped 不算完成：只有 done 计入完成数；skipped 显示"已跳过"，绝不显示成"已通过"；
//   · waiting（等待上游）单独成态：不计完成，也不按失败染色、不展示上游带来的原因；
//   · 计划 8 态齐全：awaiting-confirm 逐条展示待确认问题，blocked 展示真实卡住原因；
//   · 评审"通过"时即使模型把 gaps 写成"无"或别的文字，也绝不进问题区；
//   · 默认隐藏已取消计划，可一键展开；当前选中的已取消计划仍然显示；
//   · 详情接口两种形态都兼容：{ ok, plan } 信封与裸 plan；{ ok:false } 按读取失败处理；
//   · 接口失败 / 字段缺失 / 渲染异常一律降级成"读取失败，可重试"，绝不整页白屏；
//   · legacy 计划（legacy:true）只读展示，暂停 / 取消按钮禁用。
//
// 数据：GET /dsh-workplan/v9/plans（列表）、/dsh-workplan/v9/plans?planId=（详情）；
// 控制：POST /dsh-workplan/v9/control?planId=&action=hold|cancel|budget。
// 不引入任何新依赖：React 由宿主通过 require('react') 提供。
//
// 本版内部仍按"常量 → 文案 → 样式 → 字典 → 展示辅助 → 数据收窄 → 选择判断 → 接口 → 界面"
// 九段重排；所有对外的 HTML 结构、类名、属性顺序与文案保持逐字节一致。

interface Window {
  __ModuleLoader__?: {
    load(registration: { id: string; factory: (require: (id: string) => unknown) => unknown }): void
  }
}

// ───────────────────────────── 一、常量 ─────────────────────────────

const MODULE_ID = 'dsh-workplan'
const NAMESPACE = 'dsh-workplan'
const STYLE_ID = 'dsh-workplan-v9-styles'
const PLANS_ENDPOINT = '/dsh-workplan/v9/plans'
const CONTROL_ENDPOINT = '/dsh-workplan/v9/control'
/** 列表与详情共用的轮询间隔（毫秒） */
const POLL_MS = 5000

// ───────────────────────────── 二、视图模型 ─────────────────────────────
// 接口回来的东西一律先当 unknown，逐字段收窄；下面这些类型是"收窄之后"的可信结构。

/** 列表行：后端 payload().plans 的元素（legacy 为旧档，只读） */
interface UiPlanRow {
  planId: string
  sessionId: string | null
  task: string
  state: string
  done: number
  total: number
  updatedAt: number
  legacy: boolean
}

/** 列表接口：GET /dsh-workplan/v9/plans → { ok, version, updatedAt, plans, active } */
interface PlanListPayload {
  ok: boolean
  version: string
  updatedAt: number
  plans: UiPlanRow[]
  active: UiPlanRow[]
}

interface CheckView {
  id: string
  criterion: string
  result: string
  evidence: string
}

interface ArtifactView {
  kind: string
  ref: string
}

interface SubtaskView {
  id: string
  title: string
  goal: string
  deliverable: string
  dependsOn: string[]
  acceptance: Array<{ id: string; text: string }>
  kind: string
  readOnly: boolean
  /** 难度档（计划档）：旧数据没有这个字段，界面就不显示档位标签 */
  effortTier?: string
  /** 定档理由：只用于标签的悬停提示（title），不占版面 */
  effortReason?: string
  /** 起跑档：与计划档不同时在标签前显示"起跑 X → "；旧数据没有这个字段就不显示 */
  effortStartTier?: string
  /** 期望值给出的成功率（0-1）：有值时在档位标签后追加"把握 N%" */
  effortConfidence?: number
  /** 期望值给出的预估 token 花费：有值时在档位标签后追加"约 N tokens" */
  effortCost?: number
}

interface ReportView {
  status: string
  summary: string
  acceptance: CheckView[]
  artifacts: ArtifactView[]
}

interface VerifyView {
  passed: boolean
  gaps: string[]
}

interface JudgeView {
  passed: boolean
  score: number
  gaps: string[]
  reason: string
}

interface FailureView {
  code: string
  publicMessage: string
}

interface RecordView {
  subtaskId: string
  state: string
  attempts: number
  repairs: number
  report: ReportView | null
  verify: VerifyView | null
  judge: JudgeView | null
  failure: FailureView | null
}

/** 详情接口：GET /dsh-workplan/v9/plans?planId=（后端返回 { ok, plan } 信封里的 plan） */
interface PlanDetail {
  planId: string
  task: string
  taskSummary: string
  intent: string
  state: string
  subtasks: SubtaskView[]
  records: Record<string, RecordView>
  pendingQuestions: string[]
  budget: { maxTokens: number; reserveTokens: number }
  usage: {
    requests: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
    estimatedTokens: number
  }
  /** 降级说明（拆解兜底等），不允许静默：有值就必须在界面上说出来 */
  degradation: string
  legacy: boolean
  /** 质量目标：quality / balanced / economy；旧数据没有这个字段，就不显示"质量模式" */
  qualityMode?: string
}

interface Counts {
  done: number
  total: number
  skipped: number
  blocked: number
}

type Translate = (key: string) => string
type SetState<T> = (value: T | ((previous: T) => T)) => void
type ControlAction = 'hold' | 'cancel' | 'budget'

// ───────────────────────────── 三、React 形状 ─────────────────────────────
// 不引第三方类型，只声明本文件真正用到的部分。

interface MutableRef<T> {
  current: T
}
interface ComponentInstance {
  props: Record<string, unknown>
  state: Record<string, unknown>
  render(): unknown
}
interface ComponentCtor {
  new (props: Record<string, unknown>): ComponentInstance
}
type FnComponent = (props: Record<string, unknown>) => unknown
/** 组件函数的通用形态：任何"接收具体 props 的函数组件"都能赋给它（逆变安全） */
type AnyComponent = (props: never) => unknown
type ElementType = string | AnyComponent | ComponentCtor

interface ReactApi {
  createElement: (type: ElementType, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown
  useState: <T>(initial: T) => [T, SetState<T>]
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void
  useMemo: <T>(factory: () => T, deps: readonly unknown[]) => T
  useCallback: <A extends unknown[], R>(fn: (...args: A) => R, deps: readonly unknown[]) => (...args: A) => R
  useRef: <T>(initial: T) => MutableRef<T>
  Component: ComponentCtor
}

interface DashboardViewProps {
  data: PlanListPayload | null
  /** 详情原始数据：{ok, plan} 信封或裸 plan 都接受 */
  detail: unknown
  activeId: string | null
  t: Translate
  onSelect: (planId: string) => void
  onRefresh: () => void
  onHold: (planId: string) => void
  onCancel: (planId: string) => void
  showCancelled: boolean
  onToggleCancelled: () => void
  dataError?: boolean
  detailError?: boolean
  onRetryDetail?: () => void
}

/** 插件运行时注入的最小上下文（只声明本文件用到的成员） */
interface LocaleFacade {
  register?(namespace: string, lang: string, messages: Record<string, string>): (() => void) | void
  bind?(namespace: string): ((key: string) => string) | undefined
}
interface SlotsFacade {
  inject(name: string, factory: () => unknown): void
  register(options: Record<string, unknown>, component: unknown): unknown
}
interface PluginContext {
  effect(run: () => void | (() => void)): void
  slots: SlotsFacade
  locale: LocaleFacade
}

// ───────────────────────────── 四、文案（中文 / 英文） ─────────────────────────────
// 用一张三列表（key、中文、英文）做唯一事实来源，再生成宿主需要的两份字典；
// 这样两种语言永远同 key、同数量，不会漏翻。

type MessageSpec = readonly [key: string, zh: string, en: string]

const MESSAGES: readonly MessageSpec[] = [
  ['panel', '任务进度', 'Task progress'],
  ['title', '工作计划', 'Workplan'],
  ['subtitle', '拆解 · 验收 · 用量', 'Decompose · Verify · Cost'],
  ['refresh', '刷新', 'Refresh'],
  ['hold', '暂停', 'Pause'],
  ['cancel', '取消', 'Cancel'],
  ['empty', '还没有计划', 'No plan yet'],
  ['emptyHint', '在对话里发起一个复杂任务，这里会自动出现拆解与验收进度。', 'Start a complex task in the chat and progress will appear here.'],
  ['loading', '正在读取…', 'Loading…'],
  ['failed', '读取失败，可重试', 'Failed to load. Try again.'],
  ['failedHint', '点下面的刷新再试一次；也可以稍等几秒自动重试。', 'Tap refresh below, or wait a few seconds for the automatic retry.'],
  ['plan', '计划', 'Plan'],
  ['plans', '全部计划', 'All plans'],
  ['subtasks', '子任务', 'Subtasks'],
  ['progress', '完成', 'Done'],
  ['usage', '用量', 'Usage'],
  ['requests', '请求', 'Requests'],
  ['limit', '上限', 'limit'],
  ['allPassed', '全部通过', 'all passed'],
  ['cumulative', '本计划累计', 'this plan'],
  ['state_draft', '待启动', 'Draft'],
  ['state_awaiting', '需要确认', 'Needs confirmation'],
  ['state_ready', '待执行', 'Ready'],
  ['state_running', '进行中', 'Running'],
  ['state_paused', '已暂停', 'Paused'],
  ['state_blocked', '受阻', 'Blocked'],
  ['state_done', '已完成', 'Done'],
  ['state_cancelled', '已取消', 'Cancelled'],
  ['state_unknown', '未知状态', 'Unknown'],
  ['st_pending', '等待前置', 'Waiting'],
  ['st_ready', '可开工', 'Ready'],
  ['st_waiting', '等待上游', 'Waiting on upstream'],
  ['st_running', '正在做', 'Running'],
  ['st_judging', '核验中', 'Verifying'],
  ['st_repairing', '返修中', 'Repairing'],
  ['st_done', '已通过', 'Passed'],
  ['st_blocked', '未通过', 'Failed'],
  ['st_skipped', '已跳过', 'Skipped'],
  ['st_unknown', '状态未知', 'Unknown'],
  ['evidence', '证据', 'Evidence'],
  ['deliverable', '产物', 'Artifact'],
  ['depends', '依赖', 'Depends on'],
  ['readOnly', '只读', 'Read-only'],
  ['judge', '评审', 'Review'],
  ['failure', '问题', 'Issue'],
  ['resumeHint', '要继续执行，请在对话里让助手恢复', 'To resume, ask the assistant in the chat'],
  ['waitingHint', '等待上游完成后再继续（不是自身失败）', 'Waits for upstream to finish (not its own failure)'],
  ['score', '分', 'pts'],
  ['expand', '查看证据', 'Show evidence'],
  ['collapse', '收起证据', 'Hide evidence'],
  ['showCancelled', '显示已取消', 'Show cancelled'],
  ['hideCancelled', '隐藏已取消', 'Hide cancelled'],
  ['hiddenCancelled', '已取消的计划已隐藏', 'Cancelled plans are hidden'],
  ['noIssue', '无', 'none'],
  ['needConfirm', '需要先确认', 'Needs your confirmation'],
  ['confirmHint', '在对话里回答上面的问题后才会开始执行', 'It will only start after you answer in the chat'],
  ['blockedReason', '卡住原因', 'Blocked by'],
  ['blockedNoDetail', '已受阻，暂无更细的原因记录', 'Blocked; no detailed reason recorded'],
  ['legacyReadOnly', '旧版计划（只读），不能暂停或取消', 'Legacy plan (read-only), pause and cancel are disabled'],
  ['degradation', '降级说明', 'Degraded'],
  ['effort_light', '轻', 'Light'],
  ['effort_heavy', '重', 'Heavy'],
  ['effort_critical', '关键', 'Critical'],
  ['effort_dist', '难度分布', 'Difficulty'],
  // 期望值选档：档位标签后的成功率 / 预计花费，以及计划质量模式
  ['effort_confidence', '把握', 'confidence'],
  ['effort_about', '约', '~'],
  // 阶梯执行：起跑档与计划档不同时，标签前加"起跑 X → "
  ['effort_start', '起跑', 'start'],
  ['quality_mode', '质量模式', 'Quality mode'],
  ['quality_priority', '质量优先', 'Quality first'],
  ['quality_balanced', '平衡', 'Balanced'],
  ['quality_economy', '省钱', 'Economy'],
]

interface LocaleDict {
  zh: Record<string, string>
  en: Record<string, string>
}

function buildLocales(): LocaleDict {
  const zh: Record<string, string> = {}
  const en: Record<string, string> = {}
  for (const entry of MESSAGES) {
    zh[entry[0]] = entry[1]
    en[entry[0]] = entry[2]
  }
  return { zh, en }
}

const LOCALE: LocaleDict = buildLocales()

// ───────────────────────────── 五、样式（与上一版视觉一致） ─────────────────────────────

const THEME_VARIABLES: readonly string[] = [
  '--wp9-text: var(--dsw-alias-label-primary, var(--dsh-text-primary, #101828))',
  '--wp9-muted: var(--dsw-alias-label-secondary, var(--dsh-text-secondary, #667085))',
  '--wp9-card: var(--dsw-alias-card-fill, var(--dsh-bg-primary, #ffffff))',
  '--wp9-bg: var(--dsw-alias-bg-layer-1, var(--dsh-bg-secondary, #f6f7f9))',
  '--wp9-layer: var(--dsw-alias-bg-layer-2, var(--dsh-bg-tertiary, #eef1f6))',
  '--wp9-border: var(--dsw-alias-border-l1, var(--dsh-border, rgba(16,24,40,.10)))',
  '--wp9-hover: var(--dsw-alias-card-fill-hover, var(--dsh-bg-hover, rgba(16,24,40,.05)))',
  '--wp9-accent: var(--dsw-alias-state-business-primary, var(--dsh-accent, #3b6cf6))',
  '--wp9-accent-2: var(--dsw-alias-brand-primary, #7aa2ff)',
  '--wp9-ok: var(--dsw-alias-state-success-primary, #12b76a)',
  '--wp9-warn: var(--dsw-alias-state-warning-primary, #b7791f)',
  '--wp9-bad: var(--dsw-alias-state-error-primary, #e5484d)',
  '--wp9-tint-ok: rgba(18,183,106,.12)',
  '--wp9-tint-warn: rgba(183,121,31,.14)',
  '--wp9-tint-busy: rgba(183,121,31,.14)',
  '--wp9-tint-bad: rgba(229,72,77,.12)',
  '--wp9-tint-bad-strong: rgba(229,72,77,.38)',
  '--wp9-tint-accent: rgba(59,108,246,.10)',
]

const PANEL_CSS = `
/* 基础：盒模型、页面骨架、纵向滚动（横向绝不溢出） */
.wp9-scope, .wp9-scope * { box-sizing: border-box; min-width: 0; }
.wp9-root {
  height: 100%;
  min-height: 0;
  width: 100%;
  overflow-x: hidden;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: 14px 14px calc(28px + env(safe-area-inset-bottom, 0px));
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--wp9-text);
  font-size: 13px;
  line-height: 1.5;
  background: var(--wp9-bg);
}

/* 标题栏 */
.wp9-header { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.wp9-brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.wp9-logo {
  width: 34px; height: 34px; flex: none; border-radius: 11px;
  display: flex; align-items: center; justify-content: center;
  color: #fff; background: linear-gradient(135deg, var(--wp9-accent), var(--wp9-accent-2));
  box-shadow: 0 6px 16px -8px var(--wp9-accent);
}
.wp9-title { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: .2px; }
.wp9-subtitle { margin: 1px 0 0; font-size: 11px; color: var(--wp9-muted); }
.wp9-icon-btn {
  width: 34px; height: 34px; flex: none; border-radius: 11px;
  border: 1px solid var(--wp9-border); background: var(--wp9-card);
  color: var(--wp9-text); display: flex; align-items: center; justify-content: center;
  cursor: pointer; transition: transform .15s ease, background .15s ease;
}
.wp9-icon-btn:active { transform: scale(.94); }
.wp9-icon-btn:hover { background: var(--wp9-hover); }

/* 当前计划状态卡 */
.wp9-hero {
  border: 1px solid var(--wp9-border); border-radius: 16px;
  background: var(--wp9-card); padding: 14px;
  box-shadow: 0 10px 28px -22px rgba(15, 23, 42, .55);
  display: flex; flex-direction: column; gap: 10px;
}
.wp9-hero[data-tone="ok"] { background: linear-gradient(180deg, var(--wp9-tint-ok), var(--wp9-card) 72%); }
.wp9-hero[data-tone="bad"] { background: linear-gradient(180deg, var(--wp9-tint-bad), var(--wp9-card) 72%); }
.wp9-hero[data-tone="busy"] { background: linear-gradient(180deg, var(--wp9-tint-busy), var(--wp9-card) 72%); }
.wp9-hero-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wp9-hero-id { font-size: 11px; color: var(--wp9-muted); font-variant-numeric: tabular-nums; }
.wp9-hero-title {
  margin: 0; font-size: 15px; font-weight: 600; line-height: 1.45;
  overflow-wrap: anywhere;
}
.wp9-pill {
  display: inline-flex; align-items: center; gap: 5px; flex: none;
  border-radius: 999px; padding: 2px 9px; font-size: 11px; font-weight: 600;
  color: var(--wp9-muted); background: var(--wp9-layer); border: 1px solid transparent;
}
.wp9-pill[data-tone="ok"] { color: var(--wp9-ok); background: var(--wp9-tint-ok); }
.wp9-pill[data-tone="bad"] { color: var(--wp9-bad); background: var(--wp9-tint-bad); }
.wp9-pill[data-tone="busy"] { color: var(--wp9-warn); background: var(--wp9-tint-busy); }
.wp9-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }

/* 进度条与数字 */
.wp9-progress { height: 8px; border-radius: 999px; background: var(--wp9-layer); overflow: hidden; }
.wp9-progress > i {
  display: block; height: 100%; border-radius: 999px;
  background: linear-gradient(90deg, var(--wp9-accent), var(--wp9-accent-2));
  transition: width .35s ease;
}
.wp9-hero-bottom { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.wp9-big { font-size: 22px; font-weight: 700; letter-spacing: -.4px; font-variant-numeric: tabular-nums; }
.wp9-hero-bottom span { color: var(--wp9-muted); font-size: 12px; }
.wp9-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.wp9-btn {
  min-height: 34px; padding: 0 14px; border-radius: 11px; cursor: pointer;
  border: 1px solid var(--wp9-border); background: var(--wp9-card); color: var(--wp9-text);
  font-size: 12px; font-weight: 600;
}
.wp9-btn:hover { background: var(--wp9-hover); }
.wp9-btn[data-variant="danger"] { color: var(--wp9-bad); border-color: var(--wp9-tint-bad-strong); }
.wp9-btn[disabled] { opacity: .5; cursor: not-allowed; }

/* 三个数字 */
.wp9-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.wp9-kpi {
  border: 1px solid var(--wp9-border); border-radius: 14px; background: var(--wp9-card);
  padding: 10px 11px; display: flex; flex-direction: column; gap: 1px; overflow: hidden;
}
.wp9-kpi-label { font-size: 10.5px; color: var(--wp9-muted); letter-spacing: .3px; text-transform: uppercase; }
.wp9-kpi-value { font-size: 19px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: -.3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wp9-kpi-hint { font-size: 10.5px; color: var(--wp9-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* 分区标题 */
.wp9-section { display: flex; flex-direction: column; gap: 8px; }
.wp9-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 2px; }
.wp9-section-title { font-size: 12px; font-weight: 650; color: var(--wp9-muted); letter-spacing: .4px; }
.wp9-row-actions { display: inline-flex; align-items: center; gap: 8px; }
.wp9-section-count { font-size: 11px; color: var(--wp9-muted); font-variant-numeric: tabular-nums; }

/* 计划列表 */
.wp9-plans { display: flex; flex-direction: column; gap: 6px; max-height: 168px; overflow-y: auto; }
.wp9-plan-row {
  display: flex; align-items: center; gap: 9px; width: 100%;
  border: 1px solid transparent; border-radius: 12px; background: var(--wp9-layer);
  padding: 9px 11px; cursor: pointer; text-align: left; color: inherit; font: inherit;
}
.wp9-plan-row[data-active="true"] { border-color: var(--wp9-accent); background: var(--wp9-tint-accent); }
.wp9-plan-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.wp9-plan-frac { flex: none; font-size: 11px; color: var(--wp9-muted); font-variant-numeric: tabular-nums; }

/* 子任务卡：左侧色条按状态着色 */
.wp9-subtask {
  border: 1px solid var(--wp9-border); border-left-width: 3px; border-left-color: var(--wp9-border);
  border-radius: 14px; background: var(--wp9-card); padding: 11px 12px;
  display: flex; flex-direction: column; gap: 7px;
}
.wp9-subtask[data-state="done"] { border-left-color: var(--wp9-ok); }
.wp9-subtask[data-state="blocked"] { border-left-color: var(--wp9-bad); }
.wp9-subtask[data-state="skipped"] { border-left-color: var(--wp9-muted); }
.wp9-subtask[data-state="waiting"] { border-left-color: var(--wp9-muted); }
.wp9-subtask[data-state="running"], .wp9-subtask[data-state="judging"], .wp9-subtask[data-state="repairing"], .wp9-subtask[data-state="ready"] { border-left-color: var(--wp9-warn); }
.wp9-subtask-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wp9-subtask-id { font-size: 11px; font-weight: 700; color: var(--wp9-muted); font-variant-numeric: tabular-nums; }
.wp9-subtask-title { flex: 1 1 140px; font-size: 13.5px; font-weight: 600; overflow-wrap: anywhere; }
.wp9-subtask-meta { font-size: 11.5px; color: var(--wp9-muted); overflow-wrap: anywhere; }
.wp9-subtask-summary { font-size: 12.5px; color: var(--wp9-text); overflow-wrap: anywhere; }
.wp9-effort {
  flex: none; border-radius: 999px; padding: 1px 8px; white-space: nowrap;
  font-size: 10.5px; font-weight: 600; color: var(--wp9-muted);
  background: var(--wp9-layer); font-variant-numeric: tabular-nums;
}
.wp9-note { font-size: 11.5px; color: var(--wp9-muted); overflow-wrap: anywhere; }
.wp9-note[data-tone="bad"] { color: var(--wp9-bad); }
.wp9-note[data-tone="busy"] { color: var(--wp9-warn); }
.wp9-questions { display: flex; flex-direction: column; gap: 4px; }
.wp9-question { font-size: 12.5px; overflow-wrap: anywhere; }
.wp9-link {
  align-self: flex-start; background: none; border: none; padding: 2px 0; cursor: pointer;
  color: var(--wp9-accent); font-size: 12px; font-weight: 600;
}
.wp9-evidence { display: flex; flex-direction: column; gap: 6px; border-top: 1px dashed var(--wp9-border); padding-top: 8px; }
.wp9-check { display: flex; gap: 7px; align-items: flex-start; font-size: 12px; overflow-wrap: anywhere; }
.wp9-check-id { flex: none; font-weight: 700; color: var(--wp9-muted); font-variant-numeric: tabular-nums; }
.wp9-check-body { min-width: 0; }
.wp9-check-body em { font-style: normal; color: var(--wp9-muted); }

/* 空态与首屏骨架 */
.wp9-empty {
  border: 1px dashed var(--wp9-border); border-radius: 16px; padding: 28px 18px;
  text-align: center; color: var(--wp9-muted); display: flex; flex-direction: column; gap: 6px;
}
.wp9-empty b { color: var(--wp9-text); font-size: 14px; }
.wp9-skeleton { height: 92px; border-radius: 16px; background: linear-gradient(90deg, var(--wp9-layer), var(--wp9-hover), var(--wp9-layer)); background-size: 200% 100%; animation: wp9-shimmer 1.2s infinite linear; }
@keyframes wp9-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
.wp9-icon { display: flex; align-items: center; justify-content: center; width: 100%; height: 100%; }
`

function injectStyles(): () => void {
  if (document.getElementById(STYLE_ID)) return () => {}
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.wp9-scope {
  ${THEME_VARIABLES.join(';')} }
${PANEL_CSS}`
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}

// ───────────────────────────── 六、状态字典 ─────────────────────────────

const PLAN_STATES: ReadonlySet<string> = new Set([
  'draft',
  'awaiting-confirm',
  'ready',
  'running',
  'paused',
  'blocked',
  'done',
  'cancelled',
])

const SUBTASK_STATES: ReadonlySet<string> = new Set([
  'pending',
  'ready',
  'waiting',
  'running',
  'judging',
  'repairing',
  'done',
  'blocked',
  'skipped',
])

const STATE_LABEL: Record<string, string> = {
  draft: 'state_draft',
  'awaiting-confirm': 'state_awaiting',
  ready: 'state_ready',
  running: 'state_running',
  paused: 'state_paused',
  blocked: 'state_blocked',
  done: 'state_done',
  cancelled: 'state_cancelled',
  unknown: 'state_unknown',
}

const SUBTASK_LABEL: Record<string, string> = {
  pending: 'st_pending',
  ready: 'st_ready',
  waiting: 'st_waiting',
  running: 'st_running',
  judging: 'st_judging',
  repairing: 'st_repairing',
  done: 'st_done',
  blocked: 'st_blocked',
  skipped: 'st_skipped',
  unknown: 'st_unknown',
}

/** 暂停有意义的计划状态：已结束 / 已取消的不给按钮 */
const HOLDABLE: ReadonlySet<string> = new Set(['draft', 'awaiting-confirm', 'ready', 'running', 'paused'])
/** 取消有意义的计划状态：done / cancelled 是终态 */
const CANCELLABLE: ReadonlySet<string> = new Set(['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked'])

/** 模型常把"没问题"写成这些词；它们不是缺口，绝不能当问题展示 */
const NO_ISSUE_TEXTS: ReadonlySet<string> = new Set([
  '无',
  '无问题',
  '暂无',
  'none',
  'n/a',
  'na',
  '-',
  '--',
  '—',
  'nil',
  'nothing',
])

/** 计划状态到色调：只有 done=ok、blocked=bad，其余进行中=busy，中性与未知=muted */
function toneOf(state: string): string {
  if (state === 'done') return 'ok'
  if (state === 'blocked') return 'bad'
  if (
    state === 'running' ||
    state === 'judging' ||
    state === 'repairing' ||
    state === 'ready' ||
    state === 'paused' ||
    state === 'awaiting-confirm'
  ) {
    return 'busy'
  }
  return 'muted'
}

/** 列表行左侧小圆点：只区分成功 / 失败，其余保持中性 */
function dotColor(state: string): string {
  const tone = toneOf(state)
  if (tone === 'ok') return 'var(--wp9-ok)'
  if (tone === 'bad') return 'var(--wp9-bad)'
  return 'var(--wp9-muted)'
}

function planLabelKey(state: string): string {
  return STATE_LABEL[state] ?? 'state_unknown'
}

function subtaskLabelKey(state: string): string {
  return SUBTASK_LABEL[state] ?? 'st_unknown'
}

// ───────────────────────────── 七、难度档与质量模式（纯附加信息） ─────────────────────────────

/** 只认三档；旧数据 / 脏值一律当"没有"，绝不显示成奇怪标签 */
const EFFORT_TIERS: ReadonlySet<string> = new Set(['light', 'heavy', 'critical'])

/** 档位 → 文案 key（轻 / 重 / 关键） */
const EFFORT_LABEL: Record<string, string> = {
  light: 'effort_light',
  heavy: 'effort_heavy',
  critical: 'effort_critical',
}

/** 档位 → 推理等级（与 effort.ts 的档位映射保持一致） */
const EFFORT_LEVEL: Record<string, string> = { light: 'low', heavy: 'high', critical: 'max' }

/** 质量模式 → 文案 key（质量优先 / 平衡 / 省钱） */
const QUALITY_LABEL: Record<string, string> = {
  quality: 'quality_priority',
  balanced: 'quality_balanced',
  economy: 'quality_economy',
}

const QUALITY_MODES: ReadonlySet<string> = new Set(['quality', 'balanced', 'economy'])

function normalizeEffortTier(value: unknown): string {
  const text = asText(value).trim()
  return EFFORT_TIERS.has(text) ? text : ''
}

function effortLabelKey(tier: string): string {
  return EFFORT_LABEL[tier] ?? 'st_unknown'
}

function effortLevelOf(tier: string): string {
  return EFFORT_LEVEL[tier] ?? ''
}

/** 质量模式收窄：旧数据 / 非法值返回空串（界面据此整行不渲染） */
function normalizeQualityMode(value: unknown): string {
  const text = asText(value).trim()
  return QUALITY_MODES.has(text) ? text : ''
}

function qualityLabelKey(mode: string): string {
  return QUALITY_LABEL[mode] ?? ''
}

function qualityModeOf(plan: PlanDetail): string {
  return normalizeQualityMode(plan.qualityMode)
}

/** 档位标签的全部展示信息：档位、理由、起跑档、成功率、花费；理由只进 title */
interface EffortMeta {
  tier: string
  reason: string
  /** 起跑档：合法时才有；与计划档相同表示"没有阶梯"，界面上不显示箭头 */
  startTier?: string
  confidence?: number
  cost?: number
}

/**
 * 只有计划档合法才谈得上"档位标签"；起跑档 / 成功率 / 花费都与档位绑定，档位不合法时
 * 一并丢弃，绝不出现"半截标签"或孤立的"把握 NaN%"。
 * 起跑档只认三档（旧档 / 脏值当作没给）；成功率只认 0..1 的有限数字（0 也是合法值）；
 * 花费只认非负的有限数字并按 tokens 取整。
 */
function effortMetaOf(subtask: SubtaskView): EffortMeta | null {
  const tier = normalizeEffortTier(subtask.effortTier)
  if (!tier) return null
  const meta: EffortMeta = { tier, reason: (subtask.effortReason ?? '').trim() }
  const startTier = normalizeEffortTier(subtask.effortStartTier)
  if (startTier) meta.startTier = startTier
  const confidence = confidenceOf(subtask.effortConfidence)
  if (confidence !== null) meta.confidence = confidence
  const cost = costOf(subtask.effortCost)
  if (cost !== null) meta.cost = cost
  return meta
}

/** 档位的展示文字：`轻 · low`（档位名 · 推理等级）；等级缺失时只显示档位名 */
function tierLabelText(tier: string, t: Translate): string {
  const level = effortLevelOf(tier)
  return level ? `${t(effortLabelKey(tier))} · ${level}` : t(effortLabelKey(tier))
}

/**
 * "起跑档 → 计划档"的前缀：只有起跑档存在、且与计划档不同才有；
 * 缺失或两档相同都返回空串（不显示），所以旧数据与"没有阶梯"的计划外观完全不变。
 */
function effortLadderText(meta: EffortMeta, t: Translate): string {
  const startTier = meta.startTier
  if (!startTier || startTier === meta.tier) return ''
  return `${t('effort_start')} ${tierLabelText(startTier, t)} → `
}

/**
 * 标签文字：基础部分永远是"轻 · low"这种格式（与上一版逐字节一致），
 * 有起跑档时变成"起跑 轻 · low → 重 · high"，
 * 只有带新字段时才在后面追加"把握 90% · 约 4100 tokens"。
 */
function effortBadgeText(meta: EffortMeta, t: Translate): string {
  const head = `${effortLadderText(meta, t)}${tierLabelText(meta.tier, t)}`
  const extra: string[] = []
  if (meta.confidence !== undefined) {
    extra.push(`${t('effort_confidence')} ${Math.round(meta.confidence * 100)}%`)
  }
  if (meta.cost !== undefined) {
    extra.push(`${t('effort_about')} ${meta.cost} tokens`)
  }
  return extra.length > 0 ? `${head} · ${extra.join(' · ')}` : head
}

interface EffortCounts {
  light: number
  heavy: number
  critical: number
  /** 带档位的子任务总数：0 表示旧数据，界面不显示"难度分布" */
  total: number
}

/** 计划级难度分布：一条档位都没有就返回 null（旧数据正常显示、不报错） */
function effortSummaryOf(subtasks: readonly SubtaskView[]): EffortCounts | null {
  const counts: EffortCounts = { light: 0, heavy: 0, critical: 0, total: 0 }
  for (const subtask of subtasks) {
    const tier = normalizeEffortTier(subtask.effortTier)
    if (tier === 'light') counts.light += 1
    else if (tier === 'heavy') counts.heavy += 1
    else if (tier === 'critical') counts.critical += 1
    else continue
    counts.total += 1
  }
  return counts.total > 0 ? counts : null
}

// ───────────────────────────── 八、展示辅助 ─────────────────────────────

/** 长路径压成文件名：界面上给人看，不展示一长串目录 */
function shortenPath(text: string): string {
  return text.replace(/(?:\/[\w.@+-]+){2,}\/([\w.@+-]+)/g, '$1')
}

function formatTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return ''
  try {
    return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    // 时间只是辅助信息：格式化失败不能拖垮整个面板
    return ''
  }
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

// ───────────────────────────── 九、数据收窄（接口返回一律未知） ─────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 去空白后的非空文本：空串 / 空白 / 非字符串一律当作"没给" */
function nonEmptyText(value: unknown): string | null {
  const text = asText(value).trim()
  return text ? text : null
}

function asNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function asCount(value: unknown): number {
  return Math.max(0, Math.floor(asNumber(value)))
}

function asFlag(value: unknown): boolean {
  return value === true
}

/**
 * 成功率口径与工具层/领域层保持一致：必须是 0..1 的有限数字，0 也是合法值；
 * 字符串、布尔、越界值一律当作没给（宁可不显示，也不展示一个错误的把握度）。
 */
function confidenceOf(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < 0 || value > 1) return null
  return value
}

/** 预估花费口径同上：有限非负数字，四舍五入到整数 tokens；0 也是合法值 */
function costOf(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < 0) return null
  return Math.round(value)
}

function textList(value: unknown): string[] {
  const out: string[] = []
  for (const item of asArray(value)) {
    const text = asText(item).trim()
    if (text) out.push(text)
  }
  return out
}

function isNotNull<T>(value: T | null): value is T {
  return value !== null
}

function normalizePlanState(value: string): string {
  return PLAN_STATES.has(value) ? value : 'unknown'
}

function normalizeSubtaskState(value: string): string {
  return SUBTASK_STATES.has(value) ? value : 'unknown'
}

function normalizeChecks(input: unknown): CheckView[] {
  const out: CheckView[] = []
  for (const item of asArray(input)) {
    const record = asRecord(item)
    if (!record) continue
    const id = nonEmptyText(record['id'])
    if (!id) continue
    out.push({
      id,
      criterion: asText(record['criterion']),
      result: asText(record['result']),
      evidence: asText(record['evidence']),
    })
  }
  return out
}

function normalizeArtifacts(input: unknown): ArtifactView[] {
  const out: ArtifactView[] = []
  for (const item of asArray(input)) {
    const record = asRecord(item)
    if (!record) continue
    const ref = nonEmptyText(record['ref'])
    if (!ref) continue
    out.push({ kind: asText(record['kind']) || 'file', ref })
  }
  return out
}

function normalizeReport(input: unknown): ReportView | null {
  const record = asRecord(input)
  if (!record) return null
  return {
    status: asText(record['status']),
    summary: asText(record['summary']),
    acceptance: normalizeChecks(record['acceptance']),
    artifacts: normalizeArtifacts(record['artifacts']),
  }
}

function normalizeVerify(input: unknown): VerifyView | null {
  const record = asRecord(input)
  if (!record) return null
  return { passed: asFlag(record['passed']), gaps: textList(record['gaps']) }
}

function normalizeJudge(input: unknown): JudgeView | null {
  const record = asRecord(input)
  if (!record) return null
  return {
    passed: asFlag(record['passed']),
    score: Math.max(0, Math.round(asNumber(record['score']))),
    gaps: textList(record['gaps']),
    reason: asText(record['reason']),
  }
}

function normalizeFailure(input: unknown): FailureView | null {
  const record = asRecord(input)
  if (!record) return null
  return { code: asText(record['code']), publicMessage: asText(record['publicMessage']) }
}

function normalizeRecord(input: unknown, fallbackId: string): RecordView | null {
  const record = asRecord(input)
  if (!record) return null
  return {
    subtaskId: asText(record['subtaskId']) || fallbackId,
    state: normalizeSubtaskState(asText(record['state'])),
    attempts: asCount(record['attempts']),
    repairs: asCount(record['repairs']),
    report: normalizeReport(record['report']),
    verify: normalizeVerify(record['verify']),
    judge: normalizeJudge(record['judge']),
    failure: normalizeFailure(record['failure']),
  }
}

function normalizeSubtasks(input: unknown): SubtaskView[] {
  const out: SubtaskView[] = []
  for (const item of asArray(input)) {
    const record = asRecord(item)
    if (!record) continue
    const id = nonEmptyText(record['id'])
    if (!id) continue
    const acceptance: Array<{ id: string; text: string }> = []
    for (const rawCheck of asArray(record['acceptance'])) {
      const check = asRecord(rawCheck)
      if (!check) continue
      const checkId = nonEmptyText(check['id'])
      if (!checkId) continue
      acceptance.push({ id: checkId, text: asText(check['text']) })
    }
    const view: SubtaskView = {
      id,
      title: asText(record['title']) || id,
      goal: asText(record['goal']),
      deliverable: asText(record['deliverable']),
      dependsOn: textList(record['dependsOn']),
      acceptance,
      kind: asText(record['kind']),
      readOnly: asFlag(record['readOnly']),
    }
    // 档位是"附加信息"的入口：没有合法计划档就整组字段都不带，界面保持旧样子；
    // 理由只解释档位、起跑档只与计划档成组解释，计划档不合法时一并丢弃（不展示孤立信息）
    const tier = normalizeEffortTier(record['effortTier'])
    if (tier) {
      view.effortTier = tier
      const reason = asText(record['effortReason']).trim()
      if (reason) view.effortReason = reason
      const startTier = normalizeEffortTier(record['effortStartTier'])
      if (startTier) view.effortStartTier = startTier
      const confidence = confidenceOf(record['effortConfidence'])
      if (confidence !== null) view.effortConfidence = confidence
      const cost = costOf(record['effortCost'])
      if (cost !== null) view.effortCost = cost
    }
    out.push(view)
  }
  return out
}

function normalizePlanRow(input: unknown): UiPlanRow | null {
  const record = asRecord(input)
  if (!record) return null
  const planId = nonEmptyText(record['planId'])
  if (!planId) return null
  return {
    planId,
    sessionId: typeof record['sessionId'] === 'string' ? record['sessionId'] : null,
    task: asText(record['task']),
    state: normalizePlanState(asText(record['state'])),
    done: asCount(record['done']),
    total: asCount(record['total']),
    updatedAt: asNumber(record['updatedAt']),
    // 后端 UiPlanRow 的 legacy 是可选字段：缺省即"不是旧档"
    legacy: asFlag(record['legacy']),
  }
}

function normalizePlanRows(input: unknown): UiPlanRow[] {
  return asArray(input).map(normalizePlanRow).filter(isNotNull)
}

/**
 * 列表接口：结构不对就返回 null（界面显示"读取失败，可重试"，绝不拿半个 payload 去渲染）。
 * 空数组是合法的；有数据但一行都认不出来，说明字段整体错位了，按失败处理。
 */
function normalizeListPayload(input: unknown): PlanListPayload | null {
  const record = asRecord(input)
  if (!record) return null
  if (record['ok'] === false) return null
  const rawPlans = record['plans']
  if (!Array.isArray(rawPlans)) return null
  const plans = normalizePlanRows(rawPlans)
  if (rawPlans.length > 0 && plans.length === 0) return null
  return {
    ok: true,
    version: asText(record['version']),
    updatedAt: asNumber(record['updatedAt']),
    plans,
    active: normalizePlanRows(record['active']),
  }
}

/** 详情：subtasks 必须是数组、planId 必须有，否则结构不对 */
function normalizePlanDetail(input: unknown): PlanDetail | null {
  const record = asRecord(input)
  if (!record) return null
  const planId = nonEmptyText(record['planId'])
  if (!planId) return null
  if (!Array.isArray(record['subtasks'])) return null
  const records: Record<string, RecordView> = {}
  const rawRecords = asRecord(record['records'])
  if (rawRecords) {
    for (const key of Object.keys(rawRecords)) {
      const normalized = normalizeRecord(rawRecords[key], key)
      if (normalized) records[key] = normalized
    }
  }
  const budget = asRecord(record['budget'])
  const usage = asRecord(record['usage'])
  const detail: PlanDetail = {
    planId,
    task: asText(record['task']),
    taskSummary: asText(record['taskSummary']),
    intent: asText(record['intent']),
    state: normalizePlanState(asText(record['state'])),
    subtasks: normalizeSubtasks(record['subtasks']),
    records,
    pendingQuestions: textList(record['pendingQuestions']),
    budget: {
      maxTokens: asCount(budget?.['maxTokens']),
      reserveTokens: asCount(budget?.['reserveTokens']),
    },
    usage: {
      requests: asCount(usage?.['requests']),
      inputTokens: asCount(usage?.['inputTokens']),
      outputTokens: asCount(usage?.['outputTokens']),
      cacheReadTokens: asCount(usage?.['cacheReadTokens']),
      cacheWriteTokens: asCount(usage?.['cacheWriteTokens']),
      estimatedTokens: asCount(usage?.['estimatedTokens']),
    },
    degradation: asText(record['degradation']),
    legacy: asFlag(record['legacy']),
  }
  // 只有合法质量模式才带字段：旧数据 / 脏值保持"没有这个字段"，界面据此不显示
  const qualityMode = normalizeQualityMode(record['qualityMode'])
  if (qualityMode) detail.qualityMode = qualityMode
  return detail
}

/**
 * 详情接口两种形态都兼容：
 *   { ok: true, plan: {...} }  ← 后端实际返回
 *   {...}                       ← 裸 plan（测试与服务端渲染直接传对象时）
 * { ok:false } 或结构不对 → null（界面按读取失败处理，不假装成功）
 */
function detailFromEnvelope(input: unknown): PlanDetail | null {
  const outer = asRecord(input)
  if (!outer) return null
  if (outer['ok'] === false) return null
  const nested = asRecord(outer['plan'])
  return normalizePlanDetail(nested ?? input)
}

// ───────────────────────────── 十、选择与判断 ─────────────────────────────

/** 只有 done 算完成；skipped / waiting / blocked 一律不算（曾经的假完成病根） */
function countsOf(plan: PlanDetail): Counts {
  let done = 0
  let skipped = 0
  let blocked = 0
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    const state = record ? record.state : 'pending'
    if (state === 'done') done += 1
    else if (state === 'skipped') skipped += 1
    else if (state === 'blocked') blocked += 1
  }
  return { done, total: plan.subtasks.length, skipped, blocked }
}

/**
 * 一条记录真正的问题：
 *   先 failure.publicMessage，再"未通过"核验的缺口，再"未通过"评审的缺口。
 * 已通过时它们写的 gaps（包括"无"）一律不算问题；waiting / skipped 不是失败，也不展示问题。
 */
function issuesOf(state: string, record: RecordView | null): string[] {
  if (!record) return []
  if (state === 'waiting' || state === 'skipped') return []
  const out: string[] = []
  const push = (value: string): void => {
    const text = value.trim()
    if (!text) return
    if (NO_ISSUE_TEXTS.has(text.toLowerCase())) return
    if (out.includes(text)) return
    out.push(text)
  }
  if (record.failure) push(record.failure.publicMessage)
  if (record.verify && !record.verify.passed) {
    for (const gap of record.verify.gaps) push(gap)
  }
  if (record.judge && !record.judge.passed) {
    for (const gap of record.judge.gaps) push(gap)
  }
  return out
}

/** 计划级"卡在哪"：只收集受阻子任务（blocked）的原因，去重后由界面截断展示 */
function planIssues(plan: PlanDetail): string[] {
  const out: string[] = []
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record || record.state !== 'blocked') continue
    for (const issue of issuesOf(record.state, record)) {
      if (!out.includes(issue)) out.push(issue)
    }
  }
  return out
}

/** 在列表里找第一条满足条件的行（找不到就是 null） */
function firstMatching(
  plans: readonly UiPlanRow[],
  predicate: (row: UiPlanRow) => boolean,
): UiPlanRow | null {
  const found = plans.find(predicate)
  return found ?? null
}

/**
 * 当前看哪张计划：先看用户手动选的（还存在于列表里），再按"活着的优先"排序，
 * 最后才轮到已完成 / 已取消——终态计划不霸占"当前计划"位。
 */
function pickActiveId(plans: readonly UiPlanRow[], activeRows: readonly UiPlanRow[], selected: string | null): string | null {
  if (selected && plans.some((row) => row.planId === selected)) return selected
  // 优先展示"正在发生"的计划，顺序即产品口径
  for (const state of ['running', 'awaiting-confirm', 'ready', 'paused', 'blocked', 'draft']) {
    const found = firstMatching(plans, (row) => row.state === state)
    if (found) return found.planId
  }
  const activeIds = new Set(activeRows.map((row) => row.planId))
  const byActive = firstMatching(plans, (row) => activeIds.has(row.planId))
  if (byActive) return byActive.planId
  const liveRow = firstMatching(plans, (row) => row.state !== 'done' && row.state !== 'cancelled')
  if (liveRow) return liveRow.planId
  const nonCancelled = firstMatching(plans, (row) => row.state !== 'cancelled')
  if (nonCancelled) return nonCancelled.planId
  const first = plans[0]
  return first ? first.planId : null
}

// ───────────────────────────── 十一、接口 ─────────────────────────────

function requestJson(url: string): Promise<unknown> {
  return fetch(url, { headers: { accept: 'application/json' } }).then((response) => {
    if (!response.ok) return Promise.reject(new Error(`HTTP ${response.status}`))
    return response.json() as Promise<unknown>
  })
}

/** 控制接口 URL：hold / cancel / budget（budget 需要 value） */
function controlUrl(planId: string, action: ControlAction, value?: number): string {
  const params = new URLSearchParams({ planId, action })
  if (typeof value === 'number' && Number.isFinite(value)) {
    params.set('value', String(Math.max(0, Math.round(value))))
  }
  return `${CONTROL_ENDPOINT}?${params.toString()}`
}

/**
 * 发控制请求。看板只做"尽力而为"：控制失败不打断页面，下一轮轮询会让用户看到真实状态。
 * 返回 Promise 只是为了测试能等到请求真正发出，界面上按 fire-and-forget 调用。
 */
function submitControl(planId: string, action: ControlAction, value?: number): Promise<void> {
  return fetch(controlUrl(planId, action, value), { method: 'POST', headers: { accept: 'application/json' } })
    .then(() => undefined)
    .catch(() => {
      // 吞掉的原因：这里没有错误展示位，且下一轮轮询（5s）会显示真实状态；用户可再点一次
      return undefined
    })
}

// ───────────────────────────── 十二、模块注册与界面 ─────────────────────────────

window.__ModuleLoader__?.load({
  id: MODULE_ID,
  factory(require: (id: string) => unknown) {
    const React = require('react') as ReactApi
    const h = React.createElement
    const useState = React.useState
    const useEffect = React.useEffect
    const useMemo = React.useMemo
    const useCallback = React.useCallback
    const useRef = React.useRef

    // —— 图标（纯 SVG，不依赖外部资源） ——

    function IconRefresh(): unknown {
      return h(
        'svg',
        {
          width: 17,
          height: 17,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
        h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
        h('path', { d: 'M21 3v6h-6' }),
      )
    }

    function IconLogo(): unknown {
      return h(
        'svg',
        {
          width: 19,
          height: 19,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
        h('path', { d: 'M4 7h9M4 12h16M4 17h6' }),
        h('circle', { cx: 17.5, cy: 7, r: 2 }),
        h('circle', { cx: 13.5, cy: 17, r: 2 }),
      )
    }

    // —— 数据 hooks：列表 5s 轮询；详情随选中计划轮询 ——

    /** 列表：5 秒一轮；失败保留上一份数据，只置失败标记（界面提示"读取失败，可重试"） */
    function usePlanList(): { data: PlanListPayload | null; failed: boolean; reload: () => void } {
      const [data, setData] = useState<PlanListPayload | null>(null)
      const [failed, setFailed] = useState(false)
      const inFlight = useRef(false)
      const alive = useRef(true)
      const load = useCallback(() => {
        // 上一次请求还没回来就跳过这一次：慢网络下不堆积请求
        if (inFlight.current) return
        inFlight.current = true
        requestJson(PLANS_ENDPOINT)
          .then((raw) => {
            if (!alive.current) return
            const payload = normalizeListPayload(raw)
            if (!payload) {
              setFailed(true)
              return
            }
            setData(payload)
            setFailed(false)
          })
          .catch(() => {
            if (!alive.current) return
            setFailed(true)
          })
          .finally(() => {
            inFlight.current = false
          })
      }, [])
      useEffect(() => {
        alive.current = true
        load()
        const timer = setInterval(load, POLL_MS)
        return () => {
          alive.current = false
          clearInterval(timer)
        }
      }, [load])
      return { data, failed, reload: load }
    }

    /** 详情：选中计划一变就重拉；读不到就置失败并清空详情，避免展示上一张计划的内容 */
    function usePlanDetail(planId: string | null): { detail: PlanDetail | null; failed: boolean; retry: () => void } {
      const [detail, setDetail] = useState<PlanDetail | null>(null)
      const [failed, setFailed] = useState(false)
      const [attempt, setAttempt] = useState(0)
      const retry = useCallback(() => setAttempt((value) => value + 1), [])
      useEffect(() => {
        if (!planId) {
          setDetail(null)
          setFailed(false)
          return
        }
        let alive = true
        const load = (): void => {
          requestJson(`${PLANS_ENDPOINT}?planId=${encodeURIComponent(planId)}`)
            .then((raw) => {
              if (!alive) return
              const plan = detailFromEnvelope(raw)
              if (!plan) {
                setDetail(null)
                setFailed(true)
                return
              }
              setDetail(plan)
              setFailed(false)
            })
            .catch(() => {
              if (!alive) return
              setDetail(null)
              setFailed(true)
            })
        }
        load()
        const timer = setInterval(load, POLL_MS)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [planId, attempt])
      return { detail, failed, retry }
    }

    // —— 展示组件（纯数据进、DOM 出，便于无浏览器环境做渲染校验） ——

    function Pill(props: { text: string; tone?: string }): unknown {
      const tone = props.tone ?? 'muted'
      return h(
        'span',
        { className: 'wp9-pill', 'data-tone': tone },
        tone === 'muted' ? null : h('i', { className: 'wp9-dot' }),
        props.text,
      )
    }

    function Kpi(props: { label: string; value: string; hint: string }): unknown {
      return h(
        'div',
        { className: 'wp9-kpi' },
        h('span', { className: 'wp9-kpi-label' }, props.label),
        h('span', { className: 'wp9-kpi-value' }, props.value),
        h('span', { className: 'wp9-kpi-hint' }, props.hint),
      )
    }

    /**
     * 档位标签：中性小字，紧挨状态标签。
     * 没有合法计划档（旧数据）时返回 null，DOM 里根本不出现；
     * 起跑档存在且与计划档不同时，文字前面加"起跑 轻 · low → "，并带 data-start-tier 便于核对；
     * 有 effortConfidence / effortCost 时文字后面追加"把握 90% · 约 4100 tokens"；
     * effortReason 只做 title 悬停提示，没有理由就不渲染空 title。
     */
    function EffortBadge(props: { subtask: SubtaskView; t: Translate }): unknown {
      const meta = effortMetaOf(props.subtask)
      if (!meta) return null
      const ladder = effortLadderText(meta, props.t)
      return h(
        'span',
        {
          className: 'wp9-effort',
          'data-tier': meta.tier,
          // 只有真的显示了"起跑档 → 计划档"才带这个属性；缺失或两档相同都不带
          'data-start-tier': ladder ? meta.startTier : undefined,
          title: meta.reason ? meta.reason : undefined,
        },
        effortBadgeText(meta, props.t),
      )
    }

    function PlanRowItem(props: {
      plan: UiPlanRow
      selected: boolean
      done: number
      total: number
      onSelect: (planId: string) => void
      t: Translate
    }): unknown {
      const plan = props.plan
      return h(
        'button',
        {
          type: 'button',
          className: 'wp9-plan-row',
          'data-active': String(props.selected),
          'data-legacy': String(plan.legacy),
          title: plan.task || plan.planId,
          onClick: () => props.onSelect(plan.planId),
        },
        h('i', { className: 'wp9-dot', style: { color: dotColor(plan.state) } }),
        h(
          'span',
          { className: 'wp9-plan-name', style: plan.state === 'cancelled' ? { opacity: 0.55 } : null },
          // 标题用完整任务原文；超长时交给 CSS 省略号，不再提前截断内容
          plan.task.trim() || plan.planId,
        ),
        h('span', { className: 'wp9-plan-frac' }, `${props.done}/${props.total}`),
        h(Pill, { text: props.t(planLabelKey(plan.state)), tone: toneOf(plan.state) }),
      )
    }

    function SubtaskCard(props: { subtask: SubtaskView; record: RecordView | undefined; t: Translate }): unknown {
      const subtask = props.subtask
      const record = props.record
      const t = props.t
      const [open, setOpen] = useState(false)
      const state = record ? record.state : 'pending'
      const issues = issuesOf(state, record ?? null)
      const checks = record && record.report ? record.report.acceptance : []
      const summary = record && record.report ? record.report.summary : ''
      const judge = record ? record.judge : null
      // 已跳过 / 等待上游即使带着评审记录，也不展示"✓ 通过"：那会看起来像完成
      const showJudge = judge !== null && state !== 'skipped' && state !== 'waiting'
      const hasDetail = checks.length > 0 || issues.length > 0 || showJudge
      const meta: string[] = []
      if (subtask.deliverable) meta.push(`${t('deliverable')}：${shortenPath(subtask.deliverable)}`)
      if (subtask.dependsOn.length > 0) meta.push(`${t('depends')}：${subtask.dependsOn.join('、')}`)
      if (subtask.readOnly) meta.push(t('readOnly'))

      return h(
        'article',
        { className: 'wp9-subtask', 'data-state': state },
        h(
          'div',
          { className: 'wp9-subtask-head' },
          h('span', { className: 'wp9-subtask-id' }, subtask.id),
          h('span', { className: 'wp9-subtask-title' }, subtask.title),
          h(Pill, { text: t(subtaskLabelKey(state)), tone: toneOf(state) }),
          h(EffortBadge, { subtask, t }),
        ),
        meta.length > 0 ? h('div', { className: 'wp9-subtask-meta' }, meta.join(' · ')) : null,
        summary ? h('div', { className: 'wp9-subtask-summary' }, summary) : null,
        state === 'waiting' ? h('div', { className: 'wp9-note' }, t('waitingHint')) : null,
        issues.length > 0
          ? h('div', { className: 'wp9-note', 'data-tone': 'bad' }, `${t('failure')}：${issues.slice(0, 2).join('；')}`)
          : null,
        showJudge && judge
          ? h(
              'div',
              { className: 'wp9-note' },
              `${t('judge')}：${judge.passed ? '✓' : '✗'} ${judge.score} ${t('score')}${judge.reason ? ` · ${judge.reason}` : ''}`,
            )
          : null,
        hasDetail
          ? h(
              'button',
              { type: 'button', className: 'wp9-link', onClick: () => setOpen(!open) },
              `${open ? t('collapse') : t('expand')}${checks.length > 0 ? ` · ${checks.length}` : ''} ${open ? '▴' : '▾'}`,
            )
          : null,
        open && checks.length > 0
          ? h(
              'div',
              { className: 'wp9-evidence' },
              ...checks.map((check) =>
                h(
                  'div',
                  { className: 'wp9-check', key: check.id },
                  h('span', { className: 'wp9-check-id' }, check.id),
                  h(
                    'span',
                    { className: 'wp9-check-body' },
                    h('em', null, `${check.result === 'pass' ? '✓' : check.result === 'fail' ? '✗' : '?'} `),
                    check.evidence || '—',
                  ),
                ),
              ),
            )
          : null,
      )
    }

    interface PlanHeroProps {
      plan: PlanDetail
      activeId: string
      legacy: boolean
      counts: Counts
      t: Translate
      onHold: (planId: string) => void
      onCancel: (planId: string) => void
    }

    /** 当前计划状态卡：状态、标题、进度、分布、质量模式、问题与操作按钮 */
    function PlanHero(props: PlanHeroProps): unknown {
      const plan = props.plan
      const t = props.t
      const state = plan.state
      const tone = toneOf(plan.state)
      const canHold = HOLDABLE.has(state)
      const canCancel = CANCELLABLE.has(state)
      const showResumeHint = state === 'paused' || state === 'blocked'
      const percent = props.counts.total > 0 ? Math.round((props.counts.done / props.counts.total) * 100) : 0
      // 难度分布：只统计带合法档位的子任务；一条都没有（旧数据）就不显示这一行
      const effort = effortSummaryOf(plan.subtasks)
      // 质量模式：只有新档才有的字段；旧数据此行为空，界面完全不变
      const qualityMode = qualityModeOf(plan)
      const questions = plan.pendingQuestions
      const needsConfirm = state === 'awaiting-confirm' || questions.length > 0
      const issues = state === 'blocked' ? planIssues(plan) : []
      // 标题用完整任务原文，不截断成 intent
      const title = (plan.task || plan.taskSummary || plan.intent || plan.planId).trim()

      return h(
        'section',
        { className: 'wp9-hero', 'data-tone': tone },
        h(
          'div',
          { className: 'wp9-hero-top' },
          h(Pill, { text: t(planLabelKey(plan.state)), tone }),
          h('span', { className: 'wp9-hero-id' }, plan.planId),
        ),
        h('h2', { className: 'wp9-hero-title', title }, title || plan.planId),
        h('div', { className: 'wp9-progress' }, h('i', { style: { width: `${percent}%` } })),
        h(
          'div',
          { className: 'wp9-hero-bottom' },
          h('b', { className: 'wp9-big' }, `${props.counts.done}/${props.counts.total}`),
          h(
            'span',
            null,
            `${t('progress')} · ${percent}%${props.counts.skipped > 0 ? ` · ${t('st_skipped')} ${props.counts.skipped}` : ''}`,
          ),
        ),
        effort
          ? h(
              'div',
              { className: 'wp9-note' },
              `${t('effort_dist')}：${t('effort_light')} ${effort.light} / ${t('effort_heavy')} ${effort.heavy} / ${t('effort_critical')} ${effort.critical}`,
            )
          : null,
        qualityMode
          ? h('div', { className: 'wp9-note' }, `${t('quality_mode')}：${t(qualityLabelKey(qualityMode))}`)
          : null,
        needsConfirm ? h('div', { className: 'wp9-note', 'data-tone': 'busy' }, h('b', null, t('needConfirm'))) : null,
        questions.length > 0
          ? h(
              'div',
              { className: 'wp9-questions' },
              ...questions.map((question, index) => h('div', { className: 'wp9-question', key: `q${index}` }, `Q${index + 1}. ${question}`)),
            )
          : null,
        needsConfirm ? h('div', { className: 'wp9-note' }, t('confirmHint')) : null,
        plan.degradation ? h('div', { className: 'wp9-note', 'data-tone': 'busy' }, `${t('degradation')}：${plan.degradation}`) : null,
        state === 'blocked'
          ? h(
              'div',
              { className: 'wp9-note', 'data-tone': 'bad' },
              issues.length > 0
                ? `${t('blockedReason')}：${issues.slice(0, 2).join('；')}${issues.length > 2 ? '…' : ''}`
                : t('blockedNoDetail'),
            )
          : null,
        showResumeHint ? h('div', { className: 'wp9-note' }, t('resumeHint')) : null,
        props.legacy ? h('div', { className: 'wp9-note' }, t('legacyReadOnly')) : null,
        canHold || canCancel
          ? h(
              'div',
              { className: 'wp9-actions' },
              canHold
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'wp9-btn',
                      disabled: props.legacy,
                      onClick: () => {
                        if (!props.legacy && props.activeId) props.onHold(props.activeId)
                      },
                    },
                    t('hold'),
                  )
                : null,
              canCancel
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'wp9-btn',
                      'data-variant': 'danger',
                      disabled: props.legacy,
                      onClick: () => {
                        if (!props.legacy && props.activeId) props.onCancel(props.activeId)
                      },
                    },
                    t('cancel'),
                  )
                : null,
            )
          : null,
      )
    }

    interface PlanListSectionProps {
      plans: readonly UiPlanRow[]
      visiblePlans: readonly UiPlanRow[]
      cancelledCount: number
      showCancelled: boolean
      activeId: string | null
      activeCounts: Counts | null
      onSelect: (planId: string) => void
      onToggleCancelled: () => void
      t: Translate
    }

    /** 全部计划：默认隐藏已取消，可一键展开 */
    function PlanListSection(props: PlanListSectionProps): unknown {
      const t = props.t
      if (props.plans.length === 0) {
        return h('div', { className: 'wp9-empty' }, h('b', null, t('empty')), h('span', null, t('emptyHint')))
      }
      const rows = props.visiblePlans.map((row) => {
        const onActive = row.planId === props.activeId && props.activeCounts !== null
        // 当前计划的数字以详情为准：列表里的 done 不能把 skipped 算进去
        const done = onActive && props.activeCounts ? props.activeCounts.done : row.done
        const total = onActive && props.activeCounts ? props.activeCounts.total : row.total
        return h(PlanRowItem, {
          key: row.planId,
          plan: row,
          selected: row.planId === props.activeId,
          done,
          total,
          onSelect: props.onSelect,
          t,
        })
      })
      return h(
        'section',
        { className: 'wp9-section' },
        h(
          'div',
          { className: 'wp9-section-head' },
          h('span', { className: 'wp9-section-title' }, t('plans')),
          h(
            'span',
            { className: 'wp9-row-actions' },
            h('span', { className: 'wp9-section-count' }, String(props.visiblePlans.length)),
            props.cancelledCount > 0
              ? h(
                  'button',
                  { type: 'button', className: 'wp9-link', onClick: props.onToggleCancelled },
                  `${props.showCancelled ? t('hideCancelled') : t('showCancelled')} (${props.cancelledCount})`,
                )
              : null,
          ),
        ),
        rows.length > 0
          ? h('div', { className: 'wp9-plans' }, ...rows)
          : h('div', { className: 'wp9-note' }, `${t('hiddenCancelled')} (${props.cancelledCount})`),
      )
    }

    function DashboardView(props: DashboardViewProps): unknown {
      const t = props.t
      const activeId = props.activeId
      // 传进来的可能是已归一化的数据，也可能是原始 payload：这里统一再收窄一次，缺字段绝不崩
      const payload = normalizeListPayload(props.data)
      const plans: readonly UiPlanRow[] = payload ? payload.plans : []
      const dataError = props.dataError === true || (props.data !== null && payload === null)
      const detailProvided = props.detail !== null && props.detail !== undefined
      const normalizedDetail = detailProvided ? detailFromEnvelope(props.detail) : null
      // 详情与当前选中的计划对不上（切换计划的空窗期）就先不显示，避免张冠李戴
      const plan = normalizedDetail !== null && activeId !== null && normalizedDetail.planId === activeId ? normalizedDetail : null
      const detailFailed = plan === null && (props.detailError === true || (detailProvided && normalizedDetail === null))
      const cancelledCount = plans.filter((row) => row.state === 'cancelled').length
      const visiblePlans =
        props.showCancelled || cancelledCount === 0
          ? plans
          : plans.filter((row) => row.state !== 'cancelled' || row.planId === activeId)
      const activeRow = activeId === null ? null : plans.find((row) => row.planId === activeId) ?? null
      const legacy = (activeRow !== null && activeRow.legacy) || (plan !== null && plan.legacy)
      const counts = plan !== null ? countsOf(plan) : { done: 0, total: 0, skipped: 0, blocked: 0 }
      const usage = plan !== null ? plan.usage : null
      const usedTokens = usage !== null ? usage.inputTokens + usage.outputTokens : 0
      const limitTokens = plan !== null ? plan.budget.maxTokens : 0
      const time = formatTime(payload !== null ? payload.updatedAt : 0)
      // 第三个数字的提示语：全部完成 > 有跳过 > 普通进度
      const subtaskHint =
        counts.total > 0 && counts.done === counts.total
          ? t('allPassed')
          : counts.skipped > 0
            ? `${t('st_skipped')} ${counts.skipped}`
            : t('progress')

      return h(
        'div',
        { className: 'wp9-root wp9-scope' },
        h(
          'div',
          { className: 'wp9-header' },
          h(
            'div',
            { className: 'wp9-brand' },
            h('div', { className: 'wp9-logo' }, h(IconLogo)),
            h(
              'div',
              null,
              h('h1', { className: 'wp9-title' }, t('title')),
              h('p', { className: 'wp9-subtitle' }, time ? `${t('subtitle')} · ${time}` : t('subtitle')),
            ),
          ),
          h(
            'button',
            { type: 'button', className: 'wp9-icon-btn', title: t('refresh'), 'aria-label': t('refresh'), onClick: props.onRefresh },
            h(IconRefresh),
          ),
        ),

        dataError
          ? h(
              'div',
              { className: 'wp9-note', 'data-tone': 'bad' },
              `${t('failed')} `,
              h('button', { type: 'button', className: 'wp9-link', onClick: props.onRefresh }, t('refresh')),
            )
          : null,

        plan !== null
          ? h(PlanHero, {
              plan,
              activeId: activeId ?? '',
              legacy,
              counts,
              t,
              onHold: props.onHold,
              onCancel: props.onCancel,
            })
          : detailFailed
            ? h(
                'div',
                { className: 'wp9-empty' },
                h('b', null, t('failed')),
                h('span', null, t('failedHint')),
                props.onRetryDetail ? h('button', { type: 'button', className: 'wp9-link', onClick: props.onRetryDetail }, t('refresh')) : null,
              )
            : null,

        h(
          'section',
          { className: 'wp9-kpis' },
          h(Kpi, { label: t('usage'), value: formatNumber(usedTokens), hint: `${t('limit')} ${formatNumber(limitTokens)}` }),
          h(Kpi, { label: t('requests'), value: String(usage ? usage.requests : 0), hint: t('cumulative') }),
          h(Kpi, { label: t('subtasks'), value: `${counts.done}/${counts.total}`, hint: subtaskHint }),
        ),

        h(PlanListSection, {
          plans,
          visiblePlans,
          cancelledCount,
          showCancelled: props.showCancelled,
          activeId,
          activeCounts: plan !== null ? counts : null,
          onSelect: props.onSelect,
          onToggleCancelled: props.onToggleCancelled,
          t,
        }),

        plan !== null && plan.subtasks.length > 0
          ? h(
              'section',
              { className: 'wp9-section' },
              h(
                'div',
                { className: 'wp9-section-head' },
                h('span', { className: 'wp9-section-title' }, t('subtasks')),
                h('span', { className: 'wp9-section-count' }, `${counts.done}/${counts.total}`),
              ),
              ...plan.subtasks.map((subtask) => h(SubtaskCard, { key: subtask.id, subtask, record: plan.records[subtask.id], t })),
            )
          : null,
      )
    }

    /** 整页失败态：接口彻底读不到时用，绝不是白屏 */
    function FailedView(props: { t: Translate; onRetry?: () => void }): unknown {
      return h(
        'div',
        { className: 'wp9-root wp9-scope' },
        h('div', { className: 'wp9-empty' }, h('b', null, props.t('failed')), h('span', null, props.t('failedHint'))),
        h('button', { type: 'button', className: 'wp9-btn', onClick: props.onRetry }, props.t('refresh')),
      )
    }

    /** 首屏骨架：还没拿到数据时先占位，避免白屏闪烁 */
    function LoadingView(props: { t: Translate }): unknown {
      return h(
        'div',
        { className: 'wp9-root wp9-scope' },
        h(
          'div',
          { className: 'wp9-header' },
          h(
            'div',
            { className: 'wp9-brand' },
            h('div', { className: 'wp9-logo' }, h(IconLogo)),
            h('div', null, h('h1', { className: 'wp9-title' }, props.t('title')), h('p', { className: 'wp9-subtitle' }, props.t('subtitle'))),
          ),
        ),
        h('div', { className: 'wp9-skeleton' }),
        h('div', { className: 'wp9-skeleton' }),
      )
    }

    function Dashboard(props: { t: Translate }): unknown {
      const t = props.t
      const feed = usePlanList()
      const [selected, setSelected] = useState<string | null>(null)
      const [showCancelled, setShowCancelled] = useState(false)
      const data = feed.data
      const plans: readonly UiPlanRow[] = data ? data.plans : []
      const activeRows: readonly UiPlanRow[] = data ? data.active : []
      // 先定"当前看哪张计划"，再按它拉详情（顺序不能反，否则会拿到别的计划的详情）
      const activeId = useMemo(() => pickActiveId(plans, activeRows, selected), [data, selected])
      const planState = usePlanDetail(activeId)

      // 接口一次都没读成功：整页给出"读取失败，可重试"，不能假装"还没有计划"
      if (feed.failed && data === null) return h(FailedView, { t, onRetry: feed.reload })
      // 还没拿到数据：骨架屏
      if (data === null) return h(LoadingView, { t })

      return h(DashboardView, {
        data,
        detail: activeId === null ? null : planState.detail,
        activeId,
        t,
        onSelect: setSelected,
        onRefresh: feed.reload,
        onHold: (planId: string) => {
          void submitControl(planId, 'hold')
        },
        onCancel: (planId: string) => {
          void submitControl(planId, 'cancel')
        },
        showCancelled,
        onToggleCancelled: () => setShowCancelled(!showCancelled),
        detailError: activeId === null ? false : planState.failed,
        dataError: feed.failed && data !== null,
        onRetryDetail: planState.retry,
      })
    }

    // 错误边界（类组件）：渲染出错时只降级这一块，绝不让整页白屏，
    // 也不在渲染期间 setState（那会触发 React 警告与重复渲染）。
    class PanelErrorBoundary extends React.Component {
      constructor(props: Record<string, unknown>) {
        super(props)
        this.state = { failed: false }
      }

      static getDerivedStateFromError(): Record<string, unknown> {
        return { failed: true }
      }

      componentDidCatch(): void {
        // 保持安静：错误已降级展示，不再重复抛给上层
      }

      render(): unknown {
        if (this.state['failed'] === true) {
          const label = typeof this.props['label'] === 'string' ? this.props['label'] : ''
          return h('div', { className: 'wp9-root wp9-scope' }, h('div', { className: 'wp9-empty' }, h('b', null, label)))
        }
        return this.props['children'] ?? null
      }
    }

    /** 把任意组件包进错误边界：出错时整块降级，不牵连页面其它部分 */
    function guardComponent(component: AnyComponent, label: string): FnComponent {
      return function Guarded(props: Record<string, unknown>): unknown {
        return h(PanelErrorBoundary, { label }, h(component, props))
      }
    }

    /** 文案翻译：宿主字典优先，异常或空值退回内置中文，界面文案绝不消失 */
    function makeTranslator(lookup: (key: string) => unknown, fallback: Record<string, string>): Translate {
      return (key: string) => {
        try {
          const value = lookup(key)
          if (typeof value === 'string' && value && value !== key) return value
        } catch {
          // 继续用内置兜底：界面文案不能因为宿主 locale 异常而消失
        }
        return fallback[key] ?? key
      }
    }

    function SidebarIcon(): unknown {
      return h('span', { className: 'wp9-icon' }, h(IconLogo))
    }

    return {
      inject: ['slots', 'locale'],
      // 纯展示组件与文案对外暴露：没有浏览器时也能用服务端渲染做结构校验
      components: { DashboardView, FailedView, LoadingView, Dashboard, ErrorBoundary: PanelErrorBoundary },
      locales: LOCALE,
      // 仅供测试直接调用的纯函数入口（运行时无人使用，不改变界面行为）
      internals: {
        normalizeListPayload,
        normalizePlanDetail,
        detailFromEnvelope,
        countsOf,
        issuesOf,
        planIssues,
        pickActiveId,
        requestJson,
        controlUrl,
        submitControl,
        planLabelKey,
        subtaskLabelKey,
        toneOf,
        effortSummaryOf,
        effortLabelKey,
        effortLevelOf,
        effortMetaOf,
        effortBadgeText,
        effortLadderText,
        tierLabelText,
        confidenceOf,
        costOf,
        normalizeEffortTier,
        normalizeQualityMode,
        qualityLabelKey,
        qualityModeOf,
      },
      apply(ctx: PluginContext) {
        ctx.effect(() => injectStyles())
        ctx.effect(() => {
          const disposers = [
            ctx.locale.register?.(NAMESPACE, 'zh', { ...LOCALE.zh }),
            ctx.locale.register?.(NAMESPACE, 'en', { ...LOCALE.en }),
          ]
          return () => {
            for (const dispose of disposers) {
              if (typeof dispose === 'function') dispose()
            }
          }
        })
        const bound = ctx.locale.bind?.(NAMESPACE)
        const t = makeTranslator((key: string) => (typeof bound === 'function' ? bound(key) : key), LOCALE.zh)
        const Guarded = guardComponent(Dashboard, t('failed'))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'workplan', locale: NAMESPACE, inject: () => ({ t }) }, Guarded))
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'workplan', order: 6, label: () => t('panel'), locale: NAMESPACE }, SidebarIcon),
        )
      },
    }
  },
})
