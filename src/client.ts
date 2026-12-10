// dsh-workplan 9.1.0 看板（浏览器端，经典脚本）
//
// 外观与 9.0.0 保持一致（用户明确要求"外观保持现在这样"）：同样的标题栏、状态卡、
// 三个数字、计划列表、子任务卡与证据折叠。9.1.0 只重写内部数据层与状态处理，修掉这些病根：
//   1. skipped 不再被当成"完成/已通过"：只有 done 算完成，skipped 显示"已跳过"且不计入完成数。
//   2. 计划多出 awaiting-confirm（需要先确认）与 ready（待执行）两态，并展示待确认问题。
//   3. blocked 显示真实卡住原因（failure.publicMessage / verify.gaps / judge.gaps），最多两条，不刷屏。
//   4. 评审"通过"时即使模型在 gaps 里写了"无"，也绝不进问题区。
//   5. 默认隐藏已取消、可一键展开；标题用完整任务原文，不再用被截断的 intent。
//   6. 接口失败、字段缺失、渲染异常一律降级成"读取失败，可重试"，不整页白屏。
//   7. legacy 计划（legacy:true）只读展示，暂停/取消按钮禁用。
//
// 数据：GET /dsh-workplan/v9/plans（列表）、?planId=（详情）；控制：POST /dsh-workplan/v9/control
// 单文件经典脚本：不引入任何新依赖，React 从 require('react') 取。

interface Window {
  __ModuleLoader__?: {
    load(module: { id: string; factory: (require: (id: string) => any) => unknown }): void
  }
}

/** 列表行：后端 payload().plans 的元素（legacy 为 9.0.0 旧档，只读） */
interface PlanRow {
  planId: string
  sessionId: string | null
  task: string
  state: string
  done: number
  total: number
  updatedAt: number
  legacy: boolean
}

/** 列表接口：GET /dsh-workplan/v9/plans */
interface Payload {
  ok: boolean
  version: string
  updatedAt: number
  plans: PlanRow[]
  active: PlanRow[]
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

/** 详情接口：GET /dsh-workplan/v9/plans?planId=（后端返回的是 Plan） */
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
  legacy?: boolean
}

interface Counts {
  done: number
  total: number
  skipped: number
  blocked: number
}

interface ViewProps {
  data: Payload | null
  detail: PlanDetail | null
  activeId: string | null
  t: (key: string) => string
  onSelect: (id: string) => void
  onRefresh: () => void
  onHold: (id: string) => void
  onCancel: (id: string) => void
  showCancelled: boolean
  onToggleCancelled: () => void
  detailError?: boolean
  dataError?: boolean
  onRetryDetail?: () => void
}

const LOCALE: { zh: Record<string, string>; en: Record<string, string> } = {
  zh: {
    panel: '任务进度',
    title: '工作计划',
    subtitle: '拆解 · 验收 · 用量',
    refresh: '刷新',
    hold: '暂停',
    cancel: '取消',
    empty: '还没有计划',
    emptyHint: '在对话里发起一个复杂任务，这里会自动出现拆解与验收进度。',
    loading: '正在读取…',
    failed: '读取失败，可重试',
    failedHint: '点下面的刷新再试一次；也可以稍等几秒自动重试。',
    plan: '计划',
    plans: '全部计划',
    subtasks: '子任务',
    progress: '完成',
    usage: '用量',
    requests: '请求',
    limit: '上限',
    allPassed: '全部通过',
    cumulative: '本计划累计',
    state_draft: '待启动',
    state_awaiting: '需要确认',
    state_ready: '待执行',
    state_running: '进行中',
    state_paused: '已暂停',
    state_blocked: '受阻',
    state_done: '已完成',
    state_cancelled: '已取消',
    state_unknown: '未知状态',
    st_pending: '等待前置',
    st_ready: '可开工',
    st_running: '正在做',
    st_judging: '核验中',
    st_repairing: '返修中',
    st_done: '已通过',
    st_blocked: '未通过',
    st_skipped: '已跳过',
    st_unknown: '状态未知',
    evidence: '证据',
    deliverable: '产物',
    depends: '依赖',
    readOnly: '只读',
    judge: '评审',
    failure: '问题',
    resumeHint: '要继续执行，请在对话里让助手恢复',
    score: '分',
    expand: '查看证据',
    collapse: '收起证据',
    showCancelled: '显示已取消',
    hideCancelled: '隐藏已取消',
    hiddenCancelled: '已取消的计划已隐藏',
    noIssue: '无',
    needConfirm: '需要先确认',
    confirmHint: '在对话里回答上面的问题后才会开始执行',
    blockedReason: '卡住原因',
    blockedNoDetail: '已受阻，暂无更细的原因记录',
    legacyReadOnly: '旧版计划（只读），不能暂停或取消',
  },
  en: {
    panel: 'Task progress',
    title: 'Workplan',
    subtitle: 'Decompose · Verify · Cost',
    refresh: 'Refresh',
    hold: 'Pause',
    cancel: 'Cancel',
    empty: 'No plan yet',
    emptyHint: 'Start a complex task in the chat and progress will appear here.',
    loading: 'Loading…',
    failed: 'Failed to load. Try again.',
    failedHint: 'Tap refresh below, or wait a few seconds for the automatic retry.',
    plan: 'Plan',
    plans: 'All plans',
    subtasks: 'Subtasks',
    progress: 'Done',
    usage: 'Usage',
    requests: 'Requests',
    limit: 'limit',
    allPassed: 'all passed',
    cumulative: 'this plan',
    state_draft: 'Draft',
    state_awaiting: 'Needs confirmation',
    state_ready: 'Ready',
    state_running: 'Running',
    state_paused: 'Paused',
    state_blocked: 'Blocked',
    state_done: 'Done',
    state_cancelled: 'Cancelled',
    state_unknown: 'Unknown',
    st_pending: 'Waiting',
    st_ready: 'Ready',
    st_running: 'Running',
    st_judging: 'Verifying',
    st_repairing: 'Repairing',
    st_done: 'Passed',
    st_blocked: 'Failed',
    st_skipped: 'Skipped',
    st_unknown: 'Unknown',
    evidence: 'Evidence',
    deliverable: 'Artifact',
    depends: 'Depends on',
    readOnly: 'Read-only',
    judge: 'Review',
    failure: 'Issue',
    resumeHint: 'To resume, ask the assistant in the chat',
    score: 'pts',
    expand: 'Show evidence',
    collapse: 'Hide evidence',
    showCancelled: 'Show cancelled',
    hideCancelled: 'Hide cancelled',
    hiddenCancelled: 'Cancelled plans are hidden',
    noIssue: 'none',
    needConfirm: 'Needs your confirmation',
    confirmHint: 'It will only start after you answer in the chat',
    blockedReason: 'Blocked by',
    blockedNoDetail: 'Blocked; no detailed reason recorded',
    legacyReadOnly: 'Legacy plan (read-only), pause and cancel are disabled',
  },
}

const STYLE_ID = 'dsh-workplan-v9-styles'

const PANEL_CSS = `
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

.wp9-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.wp9-kpi {
  border: 1px solid var(--wp9-border); border-radius: 14px; background: var(--wp9-card);
  padding: 10px 11px; display: flex; flex-direction: column; gap: 1px; overflow: hidden;
}
.wp9-kpi-label { font-size: 10.5px; color: var(--wp9-muted); letter-spacing: .3px; text-transform: uppercase; }
.wp9-kpi-value { font-size: 19px; font-weight: 700; font-variant-numeric: tabular-nums; letter-spacing: -.3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wp9-kpi-hint { font-size: 10.5px; color: var(--wp9-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.wp9-section { display: flex; flex-direction: column; gap: 8px; }
.wp9-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 0 2px; }
.wp9-section-title { font-size: 12px; font-weight: 650; color: var(--wp9-muted); letter-spacing: .4px; }
.wp9-row-actions { display: inline-flex; align-items: center; gap: 8px; }
.wp9-section-count { font-size: 11px; color: var(--wp9-muted); font-variant-numeric: tabular-nums; }

.wp9-plans { display: flex; flex-direction: column; gap: 6px; max-height: 168px; overflow-y: auto; }
.wp9-plan-row {
  display: flex; align-items: center; gap: 9px; width: 100%;
  border: 1px solid transparent; border-radius: 12px; background: var(--wp9-layer);
  padding: 9px 11px; cursor: pointer; text-align: left; color: inherit; font: inherit;
}
.wp9-plan-row[data-active="true"] { border-color: var(--wp9-accent); background: var(--wp9-tint-accent); }
.wp9-plan-name { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; }
.wp9-plan-frac { flex: none; font-size: 11px; color: var(--wp9-muted); font-variant-numeric: tabular-nums; }

.wp9-subtask {
  border: 1px solid var(--wp9-border); border-left-width: 3px; border-left-color: var(--wp9-border);
  border-radius: 14px; background: var(--wp9-card); padding: 11px 12px;
  display: flex; flex-direction: column; gap: 7px;
}
.wp9-subtask[data-state="done"] { border-left-color: var(--wp9-ok); }
.wp9-subtask[data-state="blocked"] { border-left-color: var(--wp9-bad); }
.wp9-subtask[data-state="skipped"] { border-left-color: var(--wp9-muted); }
.wp9-subtask[data-state="running"], .wp9-subtask[data-state="judging"], .wp9-subtask[data-state="repairing"], .wp9-subtask[data-state="ready"] { border-left-color: var(--wp9-warn); }
.wp9-subtask-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wp9-subtask-id { font-size: 11px; font-weight: 700; color: var(--wp9-muted); font-variant-numeric: tabular-nums; }
.wp9-subtask-title { flex: 1 1 140px; font-size: 13.5px; font-weight: 600; overflow-wrap: anywhere; }
.wp9-subtask-meta { font-size: 11.5px; color: var(--wp9-muted); overflow-wrap: anywhere; }
.wp9-subtask-summary { font-size: 12.5px; color: var(--wp9-text); overflow-wrap: anywhere; }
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
  ${[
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
  ].join(';')} }
${PANEL_CSS}`
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}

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
  running: 'st_running',
  judging: 'st_judging',
  repairing: 'st_repairing',
  done: 'st_done',
  blocked: 'st_blocked',
  skipped: 'st_skipped',
  unknown: 'st_unknown',
}

const PLAN_STATES = new Set<string>(['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked', 'done', 'cancelled'])
const SUBTASK_STATES = new Set<string>(['pending', 'ready', 'running', 'judging', 'repairing', 'done', 'blocked', 'skipped'])

/** 暂停有意义的计划状态：已结束/已取消的不给按钮 */
const HOLDABLE = new Set<string>(['draft', 'awaiting-confirm', 'ready', 'running', 'paused'])
/** 取消有意义的计划状态：done / cancelled 是终态 */
const CANCELLABLE = new Set<string>(['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked'])

/** 模型常把"没问题"写成这些词；它们不是缺口，不能当问题展示 */
const PLACEHOLDERS = new Set<string>(['无', '无问题', '暂无', 'none', 'n/a', 'na', '-', '--', '—', 'nil', 'nothing'])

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

/** 列表行左侧小圆点：只区分成功/失败，其余保持中性（与 9.0.0 一致） */
function dotColor(state: string): string {
  const tone = toneOf(state)
  if (tone === 'ok') return 'var(--wp9-ok)'
  if (tone === 'bad') return 'var(--wp9-bad)'
  return 'var(--wp9-muted)'
}

/** 长路径压成文件名：界面上给人看，不展示一长串目录 */
function shorten(text: string): string {
  return text.replace(/(?:\/[\w.@+-]+){2,}\/([\w.@+-]+)/g, '$1')
}

/** 展示用：压掉长路径，并去掉被截断的半个路径 */
function shortenDisplay(text: string): string {
  return shorten(text)
    .replace(/\/[\w.@+-]*$/, '')
    .replace(/[：:、，,\s]+$/, '')
    .trim()
}

function formatTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return ''
  try {
    return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    // 时间只是辅助信息，格式化失败不能拖垮整个面板
    return ''
  }
}

function formatNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.max(0, Math.round(value)))
}

// ── 数据层：接口回来的东西一律当 unknown，逐字段收窄，缺字段绝不让渲染崩 ───────────────

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function asBool(value: unknown): boolean {
  return value === true
}

function stringList(input: unknown): string[] {
  const out: string[] = []
  for (const item of asArray(input)) {
    const text = asString(item).trim()
    if (text) out.push(text)
  }
  return out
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
    const value = asObject(item)
    if (!value) continue
    const id = asString(value['id']).trim()
    if (!id) continue
    out.push({
      id,
      criterion: asString(value['criterion']),
      result: asString(value['result']),
      evidence: asString(value['evidence']),
    })
  }
  return out
}

function normalizeArtifacts(input: unknown): ArtifactView[] {
  const out: ArtifactView[] = []
  for (const item of asArray(input)) {
    const value = asObject(item)
    if (!value) continue
    const ref = asString(value['ref']).trim()
    if (!ref) continue
    out.push({ kind: asString(value['kind']) || 'file', ref })
  }
  return out
}

function normalizeReport(input: unknown): ReportView | null {
  const value = asObject(input)
  if (!value) return null
  return {
    status: asString(value['status']),
    summary: asString(value['summary']),
    acceptance: normalizeChecks(value['acceptance']),
    artifacts: normalizeArtifacts(value['artifacts']),
  }
}

function normalizeVerify(input: unknown): VerifyView | null {
  const value = asObject(input)
  if (!value) return null
  return { passed: asBool(value['passed']), gaps: stringList(value['gaps']) }
}

function normalizeJudge(input: unknown): JudgeView | null {
  const value = asObject(input)
  if (!value) return null
  return {
    passed: asBool(value['passed']),
    score: Math.max(0, Math.round(asNumber(value['score']))),
    gaps: stringList(value['gaps']),
    reason: asString(value['reason']),
  }
}

function normalizeFailure(input: unknown): FailureView | null {
  const value = asObject(input)
  if (!value) return null
  return { code: asString(value['code']), publicMessage: asString(value['publicMessage']) }
}

function normalizeRecord(input: unknown, fallbackId: string): RecordView | null {
  const value = asObject(input)
  if (!value) return null
  return {
    subtaskId: asString(value['subtaskId']) || fallbackId,
    state: normalizeSubtaskState(asString(value['state'])),
    attempts: Math.max(0, Math.floor(asNumber(value['attempts']))),
    repairs: Math.max(0, Math.floor(asNumber(value['repairs']))),
    report: normalizeReport(value['report']),
    verify: normalizeVerify(value['verify']),
    judge: normalizeJudge(value['judge']),
    failure: normalizeFailure(value['failure']),
  }
}

function normalizeSubtask(input: unknown): SubtaskView | null {
  const value = asObject(input)
  if (!value) return null
  const id = asString(value['id']).trim()
  if (!id) return null
  const acceptance: Array<{ id: string; text: string }> = []
  for (const item of asArray(value['acceptance'])) {
    const entry = asObject(item)
    if (!entry) continue
    const checkId = asString(entry['id']).trim()
    if (!checkId) continue
    acceptance.push({ id: checkId, text: asString(entry['text']) })
  }
  return {
    id,
    title: asString(value['title']) || id,
    goal: asString(value['goal']),
    deliverable: asString(value['deliverable']),
    dependsOn: stringList(value['dependsOn']),
    acceptance,
    kind: asString(value['kind']),
    readOnly: asBool(value['readOnly']),
  }
}

function normalizePlanRow(input: unknown): PlanRow | null {
  const value = asObject(input)
  if (!value) return null
  const planId = asString(value['planId']).trim()
  if (!planId) return null
  return {
    planId,
    sessionId: typeof value['sessionId'] === 'string' ? value['sessionId'] : null,
    task: asString(value['task']),
    state: normalizePlanState(asString(value['state'])),
    done: Math.max(0, Math.floor(asNumber(value['done']))),
    total: Math.max(0, Math.floor(asNumber(value['total']))),
    updatedAt: asNumber(value['updatedAt']),
    legacy: asBool(value['legacy']),
  }
}

function normalizePlanRows(input: unknown): PlanRow[] {
  const out: PlanRow[] = []
  for (const item of asArray(input)) {
    const row = normalizePlanRow(item)
    if (row) out.push(row)
  }
  return out
}

/** 列表接口：结构不对就返回 null（界面显示"读取失败，可重试"，绝不拿半个 payload 去渲染） */
function normalizePayload(input: unknown): Payload | null {
  const value = asObject(input)
  if (!value) return null
  const rawPlans = value['plans']
  if (!Array.isArray(rawPlans)) return null
  const plans = normalizePlanRows(rawPlans)
  // 有数据但一行都认不出来，说明字段全错位了，按失败处理
  if (rawPlans.length > 0 && plans.length === 0) return null
  return {
    ok: value['ok'] !== false,
    version: asString(value['version']),
    updatedAt: asNumber(value['updatedAt']),
    plans,
    active: normalizePlanRows(value['active']),
  }
}

/** 详情接口：subtasks 不是数组就算结构不对 */
function normalizeDetail(input: unknown): PlanDetail | null {
  const value = asObject(input)
  if (!value) return null
  const planId = asString(value['planId']).trim()
  if (!planId) return null
  const rawSubtasks = value['subtasks']
  if (!Array.isArray(rawSubtasks)) return null
  const subtasks: SubtaskView[] = []
  for (const item of rawSubtasks) {
    const subtask = normalizeSubtask(item)
    if (subtask) subtasks.push(subtask)
  }
  const records: Record<string, RecordView> = {}
  const rawRecords = asObject(value['records'])
  if (rawRecords) {
    for (const [key, entry] of Object.entries(rawRecords)) {
      const record = normalizeRecord(entry, key)
      if (record) records[key] = record
    }
  }
  const budget = asObject(value['budget'])
  const usage = asObject(value['usage'])
  return {
    planId,
    task: asString(value['task']),
    taskSummary: asString(value['taskSummary']),
    intent: asString(value['intent']),
    state: normalizePlanState(asString(value['state'])),
    subtasks,
    records,
    pendingQuestions: stringList(value['pendingQuestions']),
    budget: {
      maxTokens: Math.max(0, Math.floor(asNumber(budget?.['maxTokens']))),
      reserveTokens: Math.max(0, Math.floor(asNumber(budget?.['reserveTokens']))),
    },
    usage: {
      requests: Math.max(0, Math.floor(asNumber(usage?.['requests']))),
      inputTokens: Math.max(0, Math.floor(asNumber(usage?.['inputTokens']))),
      outputTokens: Math.max(0, Math.floor(asNumber(usage?.['outputTokens']))),
      cacheReadTokens: Math.max(0, Math.floor(asNumber(usage?.['cacheReadTokens']))),
      cacheWriteTokens: Math.max(0, Math.floor(asNumber(usage?.['cacheWriteTokens']))),
      estimatedTokens: Math.max(0, Math.floor(asNumber(usage?.['estimatedTokens']))),
    },
    legacy: asBool(value['legacy']),
  }
}

/** 只有 done 算完成；skipped / blocked 一律不算（9.0.0 的假完成病根） */
function countsOf(plan: PlanDetail): Counts {
  let done = 0
  let skipped = 0
  let blocked = 0
  for (const subtask of plan.subtasks) {
    const state = plan.records[subtask.id]?.state ?? 'pending'
    if (state === 'done') done += 1
    else if (state === 'skipped') skipped += 1
    else if (state === 'blocked') blocked += 1
  }
  return { done, total: plan.subtasks.length, skipped, blocked }
}

/** 一条记录的问题：先 failure.publicMessage，再未通过核验的缺口，再未通过评审的缺口 */
function realIssues(record: RecordView | undefined): string[] {
  if (!record) return []
  const out: string[] = []
  const push = (value: string): void => {
    const text = value.trim()
    if (!text) return
    if (PLACEHOLDERS.has(text.toLowerCase())) return
    if (!out.includes(text)) out.push(text)
  }
  const failure = record.failure
  if (failure) push(failure.publicMessage)
  // 评审/核验"通过"时它们写的 gaps 一律不算问题（9.0.0 会把"无"显示成问题）
  const verify = record.verify
  if (verify && !verify.passed) {
    for (const gap of verify.gaps) push(gap)
  }
  const judge = record.judge
  if (judge && !judge.passed) {
    for (const gap of judge.gaps) push(gap)
  }
  return out
}

/** 计划级"卡在哪"：只收集受阻子任务的原因，去重后由界面截断展示（不刷屏） */
function planIssues(plan: PlanDetail): string[] {
  const out: string[] = []
  for (const subtask of plan.subtasks) {
    const record = plan.records[subtask.id]
    if (!record || record.state !== 'blocked') continue
    for (const issue of realIssues(record)) {
      if (!out.includes(issue)) out.push(issue)
    }
  }
  return out
}

window.__ModuleLoader__?.load({
  id: 'dsh-workplan',
  factory(require: (id: string) => any) {
    const React = require('react')
    const h = React.createElement as (type: any, props?: any, ...children: any[]) => any
    type SetState<T> = (value: T | ((prev: T) => T)) => void
    const useState = React.useState as <T>(initial: T) => [T, SetState<T>]
    const useEffect = React.useEffect as (effect: () => void | (() => void), deps?: readonly unknown[]) => void
    const useMemo = React.useMemo as <T>(factory: () => T, deps: readonly unknown[]) => T
    const useCallback = React.useCallback as <T extends (...args: any[]) => any>(fn: T, deps: readonly unknown[]) => T

    function IconRefresh() {
      return h(
        'svg',
        { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }),
        h('path', { d: 'M21 3v6h-6' }),
      )
    }

    function IconLogo() {
      return h(
        'svg',
        { width: 19, height: 19, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M4 7h9M4 12h16M4 17h6' }),
        h('circle', { cx: 17.5, cy: 7, r: 2 }),
        h('circle', { cx: 13.5, cy: 17, r: 2 }),
      )
    }

    function usePayload() {
      const [data, setData] = useState<Payload | null>(null)
      const [error, setError] = useState(false)
      const load = useCallback(() => {
        fetch('/dsh-workplan/v9/plans', { headers: { accept: 'application/json' } })
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
          .then((value: unknown) => {
            const payload = normalizePayload(value)
            if (!payload) {
              setError(true)
              return
            }
            setData(payload)
            setError(false)
          })
          .catch(() => setError(true))
      }, [])
      useEffect(() => {
        load()
        const timer = setInterval(load, 5000)
        return () => clearInterval(timer)
      }, [load])
      return { data, error, load }
    }

    function useDetail(planId: string | null) {
      const [detail, setDetail] = useState<PlanDetail | null>(null)
      const [error, setError] = useState(false)
      const [tick, setTick] = useState(0)
      const reload = useCallback(() => setTick((value) => value + 1), [])
      useEffect(() => {
        if (!planId) {
          setDetail(null)
          setError(false)
          return
        }
        let cancelled = false
        const load = (): void => {
          fetch(`/dsh-workplan/v9/plans?planId=${encodeURIComponent(planId)}`, { headers: { accept: 'application/json' } })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
            .then((value: unknown) => {
              if (cancelled) return
              const envelope = asObject(value)
              const plan = normalizeDetail(envelope ? envelope['plan'] : null)
              if (plan) {
                setDetail(plan)
                setError(false)
              } else {
                setDetail(null)
                setError(true)
              }
            })
            .catch(() => {
              if (cancelled) return
              setDetail(null)
              setError(true)
            })
        }
        load()
        const timer = setInterval(load, 5000)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [planId, tick])
      return { detail, error, reload }
    }

    /** 控制接口：hold / cancel / budget（budget 需要 value） */
    function submitAction(planId: string, action: 'hold' | 'cancel' | 'budget', value?: number): void {
      const params = new URLSearchParams({ planId, action })
      if (typeof value === 'number' && Number.isFinite(value)) params.set('value', String(value))
      fetch(`/dsh-workplan/v9/control?${params.toString()}`, { method: 'POST', headers: { accept: 'application/json' } }).catch(() => {
        // 控制失败不打断看板：下一轮轮询会显示真实状态，用户可再点一次
      })
    }

    function Pill(props: { text: string; tone?: string }) {
      const tone = props.tone ?? 'muted'
      return h('span', { className: 'wp9-pill', 'data-tone': tone }, tone === 'muted' ? null : h('i', { className: 'wp9-dot' }), props.text)
    }

    function Kpi(props: { label: string; value: string; hint: string }) {
      return h(
        'div',
        { className: 'wp9-kpi' },
        h('span', { className: 'wp9-kpi-label' }, props.label),
        h('span', { className: 'wp9-kpi-value' }, props.value),
        h('span', { className: 'wp9-kpi-hint' }, props.hint),
      )
    }

    function PlanRowView(props: {
      plan: PlanRow
      selected: boolean
      counts: { done: number; total: number }
      onSelect: (id: string) => void
      t: (key: string) => string
    }) {
      const { plan, selected, counts, onSelect, t } = props
      return h(
        'button',
        {
          type: 'button',
          className: 'wp9-plan-row',
          'data-active': String(selected),
          'data-legacy': String(plan.legacy),
          title: plan.task || plan.planId,
          onClick: () => onSelect(plan.planId),
        },
        h('i', { className: 'wp9-dot', style: { color: dotColor(plan.state) } }),
        h(
          'span',
          { className: 'wp9-plan-name', style: plan.state === 'cancelled' ? { opacity: 0.55 } : undefined },
          // 标题用完整任务原文；超长时由 CSS 省略号处理，不再提前截断内容
          plan.task.trim() || plan.planId,
        ),
        h('span', { className: 'wp9-plan-frac' }, `${counts.done}/${counts.total}`),
        h(Pill, { text: t(STATE_LABEL[plan.state] ?? 'state_unknown'), tone: toneOf(plan.state) }),
      )
    }

    function SubtaskCard(props: { subtask: SubtaskView; record: RecordView | undefined; t: (key: string) => string }) {
      const { subtask, record, t } = props
      const state = record?.state ?? 'pending'
      const issues = realIssues(record)
      const checks = record?.report?.acceptance ?? []
      const judge = record?.judge ?? null
      const [open, setOpen] = useState(false)
      // 已跳过的子任务即使带着评审记录，也不展示"✓ 通过"，否则看起来像完成
      const showJudge = judge !== null && state !== 'skipped'
      const hasDetail = checks.length > 0 || issues.length > 0 || showJudge
      const summary = record?.report?.summary ?? ''

      return h(
        'article',
        { className: 'wp9-subtask', 'data-state': state },
        h(
          'div',
          { className: 'wp9-subtask-head' },
          h('span', { className: 'wp9-subtask-id' }, subtask.id),
          h('span', { className: 'wp9-subtask-title' }, subtask.title),
          h(Pill, { text: t(SUBTASK_LABEL[state] ?? 'st_unknown'), tone: toneOf(state) }),
        ),
        h(
          'div',
          { className: 'wp9-subtask-meta' },
          `${t('deliverable')}：${shorten(subtask.deliverable)}`,
          subtask.dependsOn.length > 0 ? ` · ${t('depends')}：${subtask.dependsOn.join('、')}` : '',
          subtask.readOnly ? ` · ${t('readOnly')}` : '',
        ),
        summary ? h('div', { className: 'wp9-subtask-summary' }, summary) : null,
        issues.length > 0 ? h('div', { className: 'wp9-note', 'data-tone': 'bad' }, `${t('failure')}：${issues.slice(0, 2).join('；')}`) : null,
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

    // 纯展示组件：只吃数据、不自己取数，便于在没有浏览器的环境里做渲染校验。
    function DashboardView(props: ViewProps) {
      const { data, detail, activeId, t, onSelect, onRefresh, onHold, onCancel, showCancelled, onToggleCancelled } = props
      const plans = normalizePlanRows(data?.plans)
      const normalized = detail ? normalizeDetail(detail) : null
      // 详情与当前选中的计划对不上（切换计划的空窗期）就先不显示，避免张冠李戴
      const plan = normalized && (!activeId || normalized.planId === activeId) ? normalized : null
      const detailFailed = plan === null && (props.detailError === true || (detail !== null && normalized === null))
      const cancelledCount = plans.filter((row) => row.state === 'cancelled').length
      const visiblePlans = showCancelled || cancelledCount === 0
        ? plans
        : plans.filter((row) => row.state !== 'cancelled' || row.planId === activeId)
      const activeRow = activeId ? plans.find((row) => row.planId === activeId) ?? null : null
      const legacy = Boolean(activeRow?.legacy) || plan?.legacy === true
      const state = plan?.state ?? ''
      const canHold = plan !== null && HOLDABLE.has(state)
      const canCancel = plan !== null && CANCELLABLE.has(state)
      const showResumeHint = state === 'paused' || state === 'blocked'
      const counts = plan ? countsOf(plan) : { done: 0, total: 0, skipped: 0, blocked: 0 }
      const percent = counts.total > 0 ? Math.round((counts.done / counts.total) * 100) : 0
      const usage = plan?.usage ?? null
      const usedTokens = usage ? usage.inputTokens + usage.outputTokens : 0
      const limitTokens = plan?.budget.maxTokens ?? 0
      const questions = plan?.pendingQuestions ?? []
      const issues = plan && state === 'blocked' ? planIssues(plan) : []
      // 标题用完整任务原文，不截断成 intent
      const heroTitle = plan ? (plan.task || plan.taskSummary || plan.intent || plan.planId).trim() : ''
      const updatedAt = data?.updatedAt ?? 0
      const time = formatTime(updatedAt)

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
          h('button', { type: 'button', className: 'wp9-icon-btn', title: t('refresh'), 'aria-label': t('refresh'), onClick: onRefresh }, h(IconRefresh)),
        ),

        props.dataError === true
          ? h(
              'div',
              { className: 'wp9-note', 'data-tone': 'bad' },
              `${t('failed')} `,
              h('button', { type: 'button', className: 'wp9-link', onClick: onRefresh }, t('refresh')),
            )
          : null,

        plan
          ? h(
              'section',
              { className: 'wp9-hero', 'data-tone': toneOf(plan.state) },
              h(
                'div',
                { className: 'wp9-hero-top' },
                h(Pill, { text: t(STATE_LABEL[plan.state] ?? 'state_unknown'), tone: toneOf(plan.state) }),
                h('span', { className: 'wp9-hero-id' }, plan.planId),
              ),
              h('h2', { className: 'wp9-hero-title', title: heroTitle }, heroTitle || plan.planId),
              h('div', { className: 'wp9-progress' }, h('i', { style: { width: `${percent}%` } })),
              h(
                'div',
                { className: 'wp9-hero-bottom' },
                h('b', { className: 'wp9-big' }, `${counts.done}/${counts.total}`),
                h('span', null, `${t('progress')} · ${percent}%${counts.skipped > 0 ? ` · ${t('st_skipped')} ${counts.skipped}` : ''}`),
              ),
              questions.length > 0
                ? h('div', { className: 'wp9-note', 'data-tone': 'busy' }, h('b', null, t('needConfirm')))
                : null,
              questions.length > 0
                ? h(
                    'div',
                    { className: 'wp9-questions' },
                    ...questions.map((question, index) => h('div', { className: 'wp9-question', key: `q${index}` }, `Q${index + 1}. ${question}`)),
                  )
                : null,
              questions.length > 0 ? h('div', { className: 'wp9-note' }, t('confirmHint')) : null,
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
              legacy ? h('div', { className: 'wp9-note' }, t('legacyReadOnly')) : null,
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
                            disabled: legacy,
                            onClick: () => {
                              if (!legacy && activeId) onHold(activeId)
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
                            disabled: legacy,
                            onClick: () => {
                              if (!legacy && activeId) onCancel(activeId)
                            },
                          },
                          t('cancel'),
                        )
                      : null,
                  )
                : null,
            )
          : detailFailed
            ? h(
                'div',
                { className: 'wp9-empty' },
                h('b', null, t('failed')),
                h('span', null, t('failedHint')),
                props.onRetryDetail
                  ? h('button', { type: 'button', className: 'wp9-link', onClick: props.onRetryDetail }, t('refresh'))
                  : null,
              )
            : null,

        h(
          'section',
          { className: 'wp9-kpis' },
          h(Kpi, { label: t('usage'), value: formatNumber(usedTokens), hint: `${t('limit')} ${formatNumber(limitTokens)}` }),
          h(Kpi, { label: t('requests'), value: String(usage?.requests ?? 0), hint: t('cumulative') }),
          h(Kpi, {
            label: t('subtasks'),
            value: `${counts.done}/${counts.total}`,
            hint:
              counts.total > 0 && counts.done === counts.total
                ? t('allPassed')
                : counts.skipped > 0
                  ? `${t('st_skipped')} ${counts.skipped}`
                  : t('progress'),
          }),
        ),

        plans.length > 0
          ? h(
              'section',
              { className: 'wp9-section' },
              h(
                'div',
                { className: 'wp9-section-head' },
                h('span', { className: 'wp9-section-title' }, t('plans')),
                h(
                  'span',
                  { className: 'wp9-row-actions' },
                  h('span', { className: 'wp9-section-count' }, String(visiblePlans.length)),
                  cancelledCount > 0
                    ? h(
                        'button',
                        { type: 'button', className: 'wp9-link', onClick: onToggleCancelled },
                        `${showCancelled ? t('hideCancelled') : t('showCancelled')} (${cancelledCount})`,
                      )
                    : null,
                ),
              ),
              visiblePlans.length > 0
                ? h(
                    'div',
                    { className: 'wp9-plans' },
                    ...visiblePlans.map((row) =>
                      h(PlanRowView, {
                        key: row.planId,
                        plan: row,
                        selected: row.planId === activeId,
                        // 当前计划的数字以详情为准：列表里的 done 不能把 skipped 算进去
                        counts: row.planId === activeId && plan ? { done: counts.done, total: counts.total } : { done: row.done, total: row.total },
                        onSelect,
                        t,
                      }),
                    ),
                  )
                : h('div', { className: 'wp9-note' }, `${t('hiddenCancelled')} (${cancelledCount})`),
            )
          : h('div', { className: 'wp9-empty' }, h('b', null, t('empty')), h('span', null, t('emptyHint'))),

        plan && plan.subtasks.length > 0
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
    function FailedView(props: { t: (key: string) => string; onRetry?: () => void }) {
      return h(
        'div',
        { className: 'wp9-root wp9-scope' },
        h('div', { className: 'wp9-empty' }, h('b', null, props.t('failed')), h('span', null, props.t('failedHint'))),
        h('button', { type: 'button', className: 'wp9-btn', onClick: props.onRetry }, props.t('refresh')),
      )
    }

    /** 首屏骨架：还没拿到数据时先占位，避免白屏闪烁 */
    function LoadingView(props: { t: (key: string) => string }) {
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

    function Dashboard(props: { t: (key: string) => string }) {
      const t = props.t
      const { data, error, load } = usePayload()
      const [selected, setSelected] = useState<string | null>(null)
      const [showCancelled, setShowCancelled] = useState(false)
      const plans = normalizePlanRows(data?.plans)
      // 先定"当前看哪张计划"，再按它拉详情（顺序不能反，否则会拿到别的计划的详情）
      const activeId = useMemo(() => {
        if (selected && plans.some((plan) => plan.planId === selected)) return selected
        const priority = ['running', 'awaiting-confirm', 'ready', 'paused', 'blocked', 'draft']
        const byState = plans.find((plan) => priority.includes(plan.state))
        if (byState) return byState.planId
        const live = new Set(normalizePlanRows(data?.active).map((row) => row.planId))
        const byActive = plans.find((plan) => live.has(plan.planId))
        if (byActive) return byActive.planId
        const firstLive = plans.find((plan) => plan.state !== 'cancelled')
        return firstLive?.planId ?? plans[0]?.planId ?? null
      }, [data, selected])
      const { detail, error: detailError, reload } = useDetail(activeId)

      // 接口一次都没读成功：整页给出"读取失败，可重试"，不能假装"还没有计划"
      if (error && !data) return h(FailedView, { t, onRetry: load })
      // 还没拿到数据：骨架屏
      if (!data) return h(LoadingView, { t })

      return h(DashboardView, {
        data,
        detail: activeId === null ? null : detail,
        activeId,
        t,
        onSelect: setSelected,
        onRefresh: load,
        onHold: (id: string) => submitAction(id, 'hold'),
        onCancel: (id: string) => submitAction(id, 'cancel'),
        showCancelled,
        onToggleCancelled: () => setShowCancelled(!showCancelled),
        detailError: activeId === null ? false : detailError,
        dataError: error && data !== null,
        onRetryDetail: reload,
      })
    }

    function SidebarIcon() {
      return h('span', { className: 'wp9-icon' }, h(IconLogo))
    }

    // 真正的错误边界（类组件）：渲染出错时只降级这一块，绝不让整页白屏，
    // 也不在渲染期间 setState（那会触发 React 警告与重复渲染）。
    function renderWithErrorBoundary(component: any, label: string): any {
      class Boundary extends React.Component {
        constructor(props: any) {
          super(props)
          this.state = { failed: false }
        }
        static getDerivedStateFromError() {
          return { failed: true }
        }
        componentDidCatch() {
          // 保持安静：错误已降级展示
        }
        render() {
          if (this.state.failed) {
            return h('div', { className: 'wp9-root wp9-scope' }, h('div', { className: 'wp9-empty' }, h('b', null, label)))
          }
          return this.props.children
        }
      }
      return function Guarded(props: any) {
        return h(Boundary, null, h(component, props))
      }
    }

    const NS = 'dsh-workplan'

    function makeTranslator(lookup: (key: string) => string, fallback: Record<string, string>): (key: string) => string {
      return (key: string) => {
        try {
          const value = lookup(key)
          if (typeof value === 'string' && value && value !== key) return value
        } catch {
          // 继续用内置兜底
        }
        return fallback[key] ?? key
      }
    }

    return {
      inject: ['slots', 'locale'],
      // 纯展示组件与文案对外暴露：没有浏览器时也能用服务端渲染做结构校验
      components: { DashboardView, FailedView, LoadingView, Dashboard },
      locales: LOCALE,
      apply(ctx: any) {
        ctx.effect(() => injectStyles())
        ctx.effect(() => {
          const zh = ctx.locale?.register?.(NS, 'zh', { ...LOCALE.zh })
          const en = ctx.locale?.register?.(NS, 'en', { ...LOCALE.en })
          return () => {
            zh?.()
            en?.()
          }
        })
        const bound = ctx.locale?.bind?.(NS)
        const t = makeTranslator((key: string) => (typeof bound === 'function' ? bound(key) : key), LOCALE.zh)
        const Guarded = renderWithErrorBoundary(Dashboard, t('failed'))
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'workplan', locale: NS, inject: () => ({ t }) }, Guarded))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: 'workplan', order: 6, label: () => t('panel'), locale: NS }, SidebarIcon))
      },
    }
  },
})
