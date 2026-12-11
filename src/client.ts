/* dsh-workplan 10.1.0 · 浏览器看板（10.1 全量重写）
 *
 * 这个文件只负责一件事：把宿主里正在跑的工作计划，翻译成“人一眼能看懂”的进度页。
 *
 * 三条设计底线（评审时按这三条判断好坏）：
 *   1) 首屏只回答四个问题：这是什么计划、现在什么状态、现在在做什么、需要我做什么；
 *   2) 任何时刻只有一个主按钮，按状态出现（执行中也有暂停），不让用户猜该点哪个；
 *   3) 技术词（package / lane / merge / axis / expandPolicy / effort / nonce）只出现在
 *      最底部的“技术详情”里，首屏一律说人话。
 *
 * 文件结构（自上而下，每一段都能单独读）：
 *   宿主契约 → 常量 → 词典与状态表 → 视图类型 → 基础取值 →
 *   数据收窄 → 派生计算 → 格式化 → 外观状态机 → 图标与控件 →
 *   列表 → 首屏 → 证据/环节/阶段 → 结果 → 折叠详情 → 对话框 →
 *   主容器 → 样式 → 样式注入与注册
 *
 * 对外契约（宿主与单测都依赖，不得删改）：
 *   module.id = 'dsh-workplan'
 *   inject    = ['slots', 'locale', 'layout']
 *   components 见文件末尾（Dashboard / HeroCard / PlanListItem / PlanList / PackageCard /
 *              NodeCard / ResultsSection / StatePill / StateBadge / EmptyState /
 *              LoadingSkeleton / ErrorState / ConfirmDialog / BudgetDialog /
 *              HelpDialog / ArtifactDialog）
 *   locales.zh / locales.en
 *   internals 见文件末尾导出表
 *   apply(ctx) 注册 main 与 sidebar.panellist 两个槽位
 *
 * 宿主数据接口（10.x 提供）：
 *   GET  /dsh-workplan/v11/plans                      列表
 *   GET  /dsh-workplan/v11/plans?planId=…             详情
 *   GET  /dsh-workplan/v11/artifact?planId=…&path=…   产出文件正文
 *   POST /dsh-workplan/v11/control?planId=…&action=run|hold|resume|cancel|budget&value=…
 *
 * 约束：
 *   - 不引入任何依赖；React 由宿主 require('react') 提供；
 *   - 不替换 DSH 根页面；只占 main / sidebar.panellist 两个槽位；
 *   - 颜色优先使用宿主 --dsw-alias-* 主题变量，回退值自带深色；
 *   - 不读取别的插件 DOM；不写全局 :root 样式；所有资源在 apply 里清理。
 */

/* ═══════════════════════ 一、宿主契约 ═══════════════════════ */

interface Window {
  __ModuleLoader__?: {
    load(registration: { id: string; factory: (require: (id: string) => unknown) => unknown }): void
  }
}

interface PluginSlotApi {
  inject(name: string, factory: () => unknown): void
  register(options: Record<string, unknown>, component: unknown): unknown
}

interface PluginLocaleApi {
  register?(namespace: string, lang: string, messages: Record<string, string>): (() => void) | void
  bind?(namespace: string): ((key: string) => string) | undefined
}

interface PluginContext {
  effect(run: () => void | (() => void)): void
  slots: PluginSlotApi
  locale: PluginLocaleApi
  layout?: { selectPanel?(panelId: string): void }
}

interface ReactApi {
  createElement: (...args: any[]) => any
  Component: any
  useState: <T>(initial: T) => [T, (value: T | ((previous: T) => T)) => void]
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void
  useCallback: <T extends (...args: any[]) => any>(fn: T, deps?: readonly unknown[]) => T
  useRef: <T>(initial: T) => { current: T }
}

type AnyProps = Record<string, any>
type TranslateFn = (key: string) => string

let ReactImpl: ReactApi | null = null

/** 统一的建元素入口：所有组件都走它，保证 React 注入前不会误用。 */
const h = (type: any, props?: AnyProps | null, ...children: any[]): any => {
  if (!ReactImpl) throw new Error('React 尚未注入')
  return ReactImpl.createElement(type, props ?? undefined, ...children)
}

/* ═══════════════════════ 二、常量 ═══════════════════════ */

const MODULE_ID = 'dsh-workplan'
const NAMESPACE = 'dsh-workplan'
const STYLE_ID = 'dsh-workplan-v10-styles'

const PLANS_ENDPOINT = '/dsh-workplan/v11/plans'
const CONTROL_ENDPOINT = '/dsh-workplan/v11/control'
const ARTIFACT_ENDPOINT = '/dsh-workplan/v11/artifact'

/** 列表与详情共用同一个轮询节拍：5 秒一次，既不浪费请求也不会让人干等。 */
const POLL_MS = 5000
/** 骨架屏那句提示语；单测和宿主都按这个文案验收。 */
const LOADING_LABEL = '正在读取计划…'
/** 相对时间（“刚刚”“几分钟前”）每 30 秒刷新一次。 */
const CLOCK_MS = 30_000
/** Toast 停留时长。 */
const TOAST_MS = 4200

const MIN_BUDGET_TOKENS = 2_000
const BUDGET_PRESETS: readonly number[] = [50_000, 120_000, 300_000]

/** 用户回答在旧宿主里只会写进备注，格式固定：`用户回答：问题 → 回答`。 */
const ANSWER_NOTE_PATTERN = /^用户回答：(.+?)\s*→\s*(.+)$/

/* ═══════════════════════ 三、词典与状态表 ═══════════════════════ */

type WpAppearance = 'plain' | 'cute'
type MobileView = 'list' | 'detail' | 'results'
type ToneName = 'ok' | 'busy' | 'warn' | 'bad' | 'idle' | 'skip' | 'accent'
type ToastKind = 'ok' | 'err' | 'info'

const LOCALE: Record<'zh' | 'en', Record<string, string>> = {
  zh: {
    panel: '任务进度', title: '工作计划', subtitle: '复杂任务会自动拆成几步，这里看进度', listTitle: '计划',
    refresh: '刷新', auto: '自动刷新中', help: '怎么读', helpTitle: '这个页面怎么读', helpClose: '知道了', loading: '正在读取计划…', emptyTitle: '还没有工作计划',
    emptyBody: '当你在对话里发起一个比较复杂的任务，这里会自动出现阶段、进度和结果。',
    emptyExample: '例如：调研三个来源，整理成一份报告', retry: '重试', failed: '暂时读不到计划',
    failedBody: '可能是网络波动或插件正在重启；下面是上次读到的内容，可能已经过期。',
    currentPlan: '当前计划', noDetail: '选择一个计划查看详情', back: '返回列表',
    progress: '进度', doneLabel: '已完成', doingLabel: '正在进行', waitingLabel: '在等前面', blockedLabel: '卡住了',
    skippedLabel: '已跳过', totalSteps: '个环节', steps: '环节', needYou: '你需要做什么',
    nowDoing: '现在在做什么', nextUp: '接下来', evidence: '检查结果', tech: '技术详情（给排查问题用）',
    usage: '用量与额度', decisions: '操作记录', notes: '过程记录', pause: '暂停', resume: '继续执行',
    run: '开始执行', retryStep: '重试没通过的环节', cancel: '取消计划', confirmCancel: '确认取消',
    keep: '先不取消', copyQuestion: '复制问题', copied: '问题已复制，请切回对话窗口粘贴',
    cancelTitle: '取消这个计划？', cancelBody: '取消后会马上停止，已经做好的部分会保留。之后可以在「已结束」里找到它。',
    actionOk: '操作完成', actionFail: '这次没有成功，请再试一次', loadFailed: '这个计划暂时打不开',
    legacy: '旧版本记录', legacyBody: '这是旧版本留下的记录，只能查看，不能暂停或取消。',
    budgetTitle: '调整额度', budgetBody: '额度越大，能做的越多，花的时间也越长。', save: '保存',
    more: '更多', viewResults: '查看结果', cancelled: '已取消', cancelledBody: '没做完的部分不会再执行，已经做完的环节保留着。',
    waiting: '等待中', prepared: '已准备好', preparing: '正在准备', unknown: '状态未知',
    appearanceLabel: '界面外观', appearancePlain: '素雅', appearanceCute: '可爱',
    appearanceToCute: '一键切换到可爱风格', appearanceToPlain: '一键切换到素雅风格',
    appearanceHint: '一键切换界面外观；素雅和可爱都会自动适配深色/浅色模式',
    appearanceHelp: '点右上角的小开关，可以在“素雅”和“可爱”之间一键切换；两种外观都会自动跟着深色/浅色模式变。',
    step: '第 {n} 阶段', lanesCount: '{n} 个可以同时做的小任务', mergeTitle: '汇总结果',
    checksAllPass: '检查全部通过', checksSummary: '{pass} 项通过，{fail} 项未通过',
    noChecks: '还没有检查结果', artifacts: '产出文件', showDetails: '展开查看', hideDetails: '收起',
    planId: '计划编号', updatedAt: '最后更新', finishedAt: '完成时间', createdAt: '创建时间',
    budgetPresetLow: '少一点（5 万）', budgetPresetDefault: '默认（12 万）', budgetPresetHigh: '多一点（30 万）',
    budgetMin: '最少 2000 tokens', budgetSaved: '额度已保存，下次刷新生效', tokens: 'tokens',
    refreshHint: '每 5 秒自动刷新', noQuestions: '没有需要你回答的问题', failureReason: '为什么没做成',
    fallbackTask: '未命名计划', unnamed: '（未命名）',
  },
  en: {
    panel: 'Task progress', title: 'Workplan', subtitle: 'Complex tasks are split into steps; progress appears here', listTitle: 'Plans',
    refresh: 'Refresh', auto: 'Auto-refresh', help: 'How to read', helpTitle: 'How to read this page', helpClose: 'Got it', loading: 'Loading plan…', emptyTitle: 'No plan yet',
    emptyBody: 'Start a complex task in the chat; steps, progress and results will appear here.',
    emptyExample: 'Example: research three sources and write a report', retry: 'Retry', failed: 'Cannot load plans',
    failedBody: 'Network or plugin restart in progress. Below is the last loaded content, possibly stale.',
    currentPlan: 'Current plan', noDetail: 'Select a plan on the left', back: 'Back',
    progress: 'Progress', doneLabel: 'Done', doingLabel: 'In progress', waitingLabel: 'Waiting', blockedLabel: 'Blocked',
    skippedLabel: 'Skipped', totalSteps: 'steps', steps: 'Steps', needYou: 'What you need to do',
    nowDoing: 'Happening now', nextUp: 'Next', evidence: 'Checks', tech: 'Technical details',
    usage: 'Usage & budget', decisions: 'Activity', notes: 'Notes', pause: 'Pause', resume: 'Resume',
    run: 'Start', retryStep: 'Retry failed step', cancel: 'Cancel plan', confirmCancel: 'Confirm cancel',
    keep: 'Keep plan', copyQuestion: 'Copy question', copied: 'Copied. Paste it back in the chat.',
    cancelTitle: 'Cancel this plan?', cancelBody: 'It stops immediately; completed work is kept. You can find it under Ended later.',
    actionOk: 'Done', actionFail: 'Action failed. Please try again.', loadFailed: 'This plan cannot be opened',
    legacy: 'Legacy record', legacyBody: 'This is a legacy record: read-only, cannot pause or cancel.',
    budgetTitle: 'Adjust budget', budgetBody: 'A larger budget allows more work and takes longer.', save: 'Save',
    more: 'More', viewResults: 'View results', cancelled: 'Cancelled', cancelledBody: 'Unfinished steps will not run; completed steps are kept.',
    waiting: 'Waiting', prepared: 'Ready', preparing: 'Preparing', unknown: 'Unknown state',
    appearanceLabel: 'Appearance', appearancePlain: 'Plain', appearanceCute: 'Cute',
    appearanceToCute: 'Switch to the cute style', appearanceToPlain: 'Switch to the plain style',
    appearanceHint: 'One-click appearance switch; both styles adapt to dark and light mode',
    appearanceHelp: 'Use the switch at the top right to flip between “Plain” and “Cute” in one click; both follow dark and light mode automatically.',
    step: 'Step {n}', lanesCount: '{n} parallel tasks', mergeTitle: 'Merge results',
    checksAllPass: 'All checks passed', checksSummary: '{pass} passed, {fail} failed',
    noChecks: 'No checks yet', artifacts: 'Artifacts', showDetails: 'Show details', hideDetails: 'Hide',
    planId: 'Plan ID', updatedAt: 'Updated', finishedAt: 'Finished', createdAt: 'Created',
    budgetPresetLow: 'Lower (50k)', budgetPresetDefault: 'Default (120k)', budgetPresetHigh: 'Higher (300k)',
    budgetMin: 'Minimum 2000 tokens', budgetSaved: 'Budget saved; effective after refresh', tokens: 'tokens',
    refreshHint: 'Refreshes every 5s', noQuestions: 'No questions for you', failureReason: 'Why it failed',
    fallbackTask: 'Untitled plan', unnamed: '(untitled)',
  },
}

interface StateMeta {
  label: string
  hint: string
  tone: ToneName
  icon: string
}

/** 计划级状态：标签就是首屏那一行大字，hint 是下面那句解释。 */
const PLAN_STATES: Record<string, StateMeta> = {
  'awaiting-confirm': { label: '需要你确认', hint: '有一个关键问题需要你先回答，计划才能继续。', tone: 'warn', icon: 'alert' },
  ready: { label: '已准备好', hint: '计划已经生成，可以开始执行。', tone: 'accent', icon: 'play' },
  running: { label: '正在执行', hint: '正在按计划做事；不需要一直盯着，有问题会提示你。', tone: 'busy', icon: 'clock' },
  paused: { label: '已暂停', hint: '计划停在当前进度；继续后会从断点接着做。', tone: 'idle', icon: 'pause' },
  blocked: { label: '卡住了', hint: '有环节没有通过；重试只会补没通过的，不会重跑已完成的。', tone: 'bad', icon: 'alert' },
  done: { label: '已完成', hint: '全部环节都通过检查，结果可以查看了。', tone: 'ok', icon: 'check' },
  cancelled: { label: '已取消', hint: '没做完的部分不会再执行。', tone: 'skip', icon: 'cancel' },
  draft: { label: '正在准备', hint: '正在拆解计划，请稍等。', tone: 'busy', icon: 'clock' },
}

/** 环节级状态：只出现在阶段卡片内部，措辞更短。 */
const NODE_STATES: Record<string, StateMeta> = {
  pending: { label: '还没开始', hint: '', tone: 'idle', icon: 'circle' },
  ready: { label: '准备执行', hint: '', tone: 'accent', icon: 'play' },
  waiting: { label: '在等前面', hint: '', tone: 'idle', icon: 'clock' },
  expanding: { label: '正在拆细', hint: '', tone: 'busy', icon: 'clock' },
  running: { label: '正在做', hint: '', tone: 'busy', icon: 'clock' },
  judging: { label: '正在检查', hint: '', tone: 'busy', icon: 'clock' },
  merging: { label: '正在汇总', hint: '', tone: 'busy', icon: 'clock' },
  done: { label: '已完成', hint: '', tone: 'ok', icon: 'check' },
  blocked: { label: '卡住了', hint: '', tone: 'bad', icon: 'alert' },
  skipped: { label: '已跳过', hint: '', tone: 'skip', icon: 'cancel' },
}

const UNKNOWN_META: StateMeta = { label: '状态未知', hint: '', tone: 'idle', icon: 'circle' }

/** 决策日志里的动作 → 人话。看不懂的词就写“做了一次操作”，不硬编造。 */
const ACTION_LABELS: Record<string, string> = {
  expand: '把这个阶段拆成了几步',
  'skip-expand': '这个阶段不需要再拆',
  dispatch: '派出了任务',
  verify: '检查这一步的结果',
  repair: '带着问题重试这一步',
  merge: '汇总并行结果',
  stop: '这一步停了下来',
  judge: '独立复核',
}

/* ═══════════════════════ 四、视图类型 ═══════════════════════ */

/** 列表里的一行：只留渲染要用的字段，服务端多给的不带进界面。 */
interface PlanRow {
  planId: string
  sessionId: string | null
  task: string
  state: string
  updatedAt: number
  done: number
  total: number
  legacy: boolean
}

interface CheckView {
  id?: string
  criterion?: string
  result?: string
  evidence?: string
}

interface ArtifactEntry {
  path?: string
  bytes?: number | null
}

interface CommandView {
  cmd?: string
  exit?: number | null
  source?: string
}

interface NodeReportView {
  status?: string
  summary?: string
  checks?: CheckView[]
  artifacts?: ArtifactEntry[]
  facts?: Record<string, unknown>
  commands?: CommandView[]
  openQuestions?: string[]
}

interface PlanNodeView {
  id: string
  kind: string
  parentId: string | null
  title: string
  goal: string
  deliverable: string
  state: string
  dependsOn: string[]
  acceptance: Array<{ id: string; text: string }>
  readOnly: boolean
  workload: string
  taskKind: string
  effort: string
  axis: string
  expandPolicy: string
  laneIds: string[]
  mergeId: string | null
  attempts: number
  report: NodeReportView | null
  verify: { passed?: boolean; gaps?: string[] } | null
  failure: { message?: string; publicMessage?: string } | null
  budget: { used?: number; maxTokens?: number; estimated?: number } | null
}

interface PlanAnswerView {
  question: string
  answer: string
}

interface PlanDetailView {
  planId: string
  task: string
  state: string
  progress: { done: number; total: number; percent: number; ready: number; blocked: number; skipped: number }
  next: string[]
  summary: string
  pendingQuestions: string[]
  answers: PlanAnswerView[]
  assumptions: string[]
  notes: string[]
  decisions: Array<{ at: number; nodeId: string | null; action: string; reason: string }>
  nodes: PlanNodeView[]
  usage: {
    requests?: number
    inputTokens?: number
    outputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    estimatedTokens?: number
  }
  budget: { maxTokens?: number; maxNodes?: number }
  legacy: boolean
  updatedAt?: number
  createdAt?: number
}

interface NodeGroups {
  packages: PlanNodeView[]
  lanes: PlanNodeView[]
  merges: PlanNodeView[]
  others: PlanNodeView[]
}

interface PlanCounts {
  done: number
  doing: number
  waiting: number
  blocked: number
  skipped: number
  pending: number
  total: number
}

interface PrimaryAction {
  label: string
  action: string
  tone: 'primary' | 'danger' | 'neutral'
  help: string
}

interface DashboardToast {
  kind: ToastKind
  text: string
}

/* ═══════════════════════ 五、基础取值 ═══════════════════════ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function numOf(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function boolOf(value: unknown): boolean {
  return value === true
}

function stringListOf(value: unknown): string[] {
  return Array.isArray(value) ? value.map(textOf).filter(Boolean) : []
}

/* ═══════════════════════ 六、数据收窄 ═══════════════════════ */

/**
 * 列表收窄：坏行直接丢掉（宁可少一行，也不要渲染半条数据），
 * 按更新时间倒序，最近动过的排最前。
 */
function normalizeList(raw: unknown): PlanRow[] {
  if (!isRecord(raw) || !Array.isArray(raw.plans)) return []
  const rows: PlanRow[] = []
  for (const item of raw.plans) {
    if (!isRecord(item)) continue
    const planId = textOf(item.planId)
    if (!planId) continue
    const total = numOf(item.total)
    const done = numOf(item.done)
    rows.push({
      planId,
      sessionId: textOf(item.sessionId) || null,
      task: textOf(item.task).slice(0, 300),
      state: textOf(item.state) || 'ready',
      updatedAt: numOf(item.updatedAt),
      done: total > 0 ? Math.min(done, total) : done,
      total,
      legacy: boolOf(item.legacy),
    })
  }
  return rows.sort((left, right) => right.updatedAt - left.updatedAt)
}

function checkViewOf(raw: Record<string, unknown>): CheckView {
  return {
    id: textOf(raw.id),
    criterion: textOf(raw.criterion),
    result: textOf(raw.result),
    evidence: textOf(raw.evidence),
  }
}

function artifactViewOf(raw: Record<string, unknown>): ArtifactEntry | null {
  const path = textOf(raw.path)
  if (!path) return null
  return { path, bytes: typeof raw.bytes === 'number' && Number.isFinite(raw.bytes) ? raw.bytes : null }
}

function commandViewOf(raw: Record<string, unknown>): CommandView {
  return {
    cmd: textOf(raw.cmd),
    exit: typeof raw.exit === 'number' && Number.isFinite(raw.exit) ? raw.exit : null,
    source: textOf(raw.source),
  }
}

/** 报告收窄：只保留界面真正会画出来的字段；缺字段就是空数组/空对象，不猜。 */
function reportViewOf(raw: unknown): NodeReportView | null {
  if (!isRecord(raw)) return null
  return {
    status: textOf(raw.status) || undefined,
    summary: textOf(raw.summary),
    checks: Array.isArray(raw.checks) ? raw.checks.filter(isRecord).map(checkViewOf) : [],
    artifacts: Array.isArray(raw.artifacts)
      ? raw.artifacts.filter(isRecord).map(artifactViewOf).filter((item): item is ArtifactEntry => item !== null)
      : [],
    facts: isRecord(raw.facts) ? raw.facts : {},
    commands: Array.isArray(raw.commands) ? raw.commands.filter(isRecord).map(commandViewOf) : [],
    openQuestions: stringListOf(raw.openQuestions),
  }
}

function acceptanceOf(raw: unknown): Array<{ id: string; text: string }> {
  return Array.isArray(raw)
    ? raw.filter(isRecord).map((entry) => ({ id: textOf(entry.id), text: textOf(entry.text) }))
    : []
}

function nodeViewOf(item: Record<string, unknown>): PlanNodeView {
  return {
    id: textOf(item.id),
    kind: textOf(item.kind) || 'package',
    parentId: textOf(item.parentId) || null,
    title: textOf(item.title),
    goal: textOf(item.goal),
    deliverable: textOf(item.deliverable),
    state: textOf(item.state) || 'pending',
    dependsOn: stringListOf(item.dependsOn),
    acceptance: acceptanceOf(item.acceptance),
    readOnly: boolOf(item.readOnly),
    workload: textOf(item.workload),
    taskKind: textOf(item.taskKind),
    effort: textOf(item.effort),
    axis: textOf(item.axis),
    expandPolicy: textOf(item.expandPolicy),
    laneIds: stringListOf(item.laneIds),
    mergeId: textOf(item.mergeId) || null,
    attempts: numOf(item.attempts),
    report: reportViewOf(item.report),
    verify: isRecord(item.verify)
      ? { passed: boolOf(item.verify.passed), gaps: stringListOf(item.verify.gaps) }
      : null,
    failure: isRecord(item.failure)
      ? { message: textOf(item.failure.message), publicMessage: textOf(item.failure.publicMessage) }
      : null,
    budget: isRecord(item.budget)
      ? { used: numOf(item.budget.used), maxTokens: numOf(item.budget.maxTokens), estimated: numOf(item.budget.estimated) }
      : null,
  }
}

function decisionViewOf(entry: Record<string, unknown>): { at: number; nodeId: string | null; action: string; reason: string } {
  return {
    at: numOf(entry.at),
    nodeId: textOf(entry.nodeId) || null,
    action: textOf(entry.action),
    reason: textOf(entry.reason).slice(0, 300),
  }
}

/**
 * 已确认口径：10.1 以后宿主会给结构化的 answers；
 * 旧宿主没有这个字段，只把回答写进备注，所以从备注里按固定格式读回来。
 * 两处都有时以结构化 answers 为准，避免同一句回答重复两遍。
 */
function answersOf(plan: Record<string, unknown>, notes: readonly string[]): PlanAnswerView[] {
  const structured = Array.isArray(plan.answers)
    ? plan.answers
        .filter(isRecord)
        .map((item) => ({ question: textOf(item.question), answer: textOf(item.answer) }))
        .filter((item) => item.question && item.answer)
    : []
  if (structured.length > 0) return structured
  const fromNotes: PlanAnswerView[] = []
  for (const note of notes) {
    const match = ANSWER_NOTE_PATTERN.exec(note)
    if (!match) continue
    const question = (match[1] ?? '').trim()
    const answer = (match[2] ?? '').trim()
    if (question && answer) fromNotes.push({ question, answer })
  }
  return fromNotes
}

function usageOf(raw: unknown): PlanDetailView['usage'] {
  if (!isRecord(raw)) return {}
  return {
    requests: numOf(raw.requests),
    inputTokens: numOf(raw.inputTokens),
    outputTokens: numOf(raw.outputTokens),
    cacheReadTokens: numOf(raw.cacheReadTokens),
    cacheWriteTokens: numOf(raw.cacheWriteTokens),
    estimatedTokens: numOf(raw.estimatedTokens),
  }
}

/** 详情收窄：根上没有 planId 就当作坏数据返回 null，界面会走“打不开”分支。 */
function normalizeDetail(raw: unknown): PlanDetailView | null {
  if (!isRecord(raw)) return null
  const plan = isRecord(raw.plan) ? raw.plan : raw
  if (!isRecord(plan)) return null
  const planId = textOf(plan.planId)
  if (!planId) return null

  const nodes = Array.isArray(plan.nodes) ? plan.nodes.filter(isRecord).map(nodeViewOf) : []
  const notes = Array.isArray(plan.notes) ? plan.notes.map(textOf).filter(Boolean).slice(-10) : []
  const progressRaw = isRecord(plan.progress) ? plan.progress : {}

  return {
    planId,
    task: textOf(plan.task).slice(0, 2_000),
    state: textOf(plan.state) || 'ready',
    progress: {
      done: numOf(progressRaw.done),
      total: numOf(progressRaw.total, nodes.length),
      percent: numOf(progressRaw.percent),
      ready: numOf(progressRaw.ready),
      blocked: numOf(progressRaw.blocked),
      skipped: numOf(progressRaw.skipped),
    },
    next: stringListOf(plan.next),
    summary: textOf(plan.summary).slice(0, 500),
    pendingQuestions: stringListOf(plan.pendingQuestions),
    answers: answersOf(plan, notes),
    assumptions: stringListOf(plan.assumptions),
    notes,
    decisions: Array.isArray(plan.decisions) ? plan.decisions.filter(isRecord).map(decisionViewOf).slice(-8) : [],
    nodes,
    usage: usageOf(plan.usage),
    budget: isRecord(plan.budget) ? { maxTokens: numOf(plan.budget.maxTokens), maxNodes: numOf(plan.budget.maxNodes) } : {},
    legacy: boolOf(plan.legacy),
    updatedAt: numOf(plan.updatedAt),
    createdAt: numOf(plan.createdAt),
  }
}

/* ═══════════════════════ 七、派生计算 ═══════════════════════ */

function stateMeta(state: string, kind: 'plan' | 'node' = 'plan'): StateMeta {
  const table = kind === 'plan' ? PLAN_STATES : NODE_STATES
  return table[state] ?? UNKNOWN_META
}

function stateLabel(state: string, kind: 'plan' | 'node' = 'plan'): string {
  return stateMeta(state, kind).label
}

function stateTone(state: string, kind: 'plan' | 'node' = 'plan'): string {
  return stateMeta(state, kind).tone
}

function nodeTone(state: string): string {
  return stateTone(state, 'node')
}

function groupNodes(nodes: readonly PlanNodeView[]): NodeGroups {
  const groups: NodeGroups = { packages: [], lanes: [], merges: [], others: [] }
  for (const node of nodes) {
    if (node.kind === 'package') groups.packages.push(node)
    else if (node.kind === 'lane') groups.lanes.push(node)
    else if (node.kind === 'merge') groups.merges.push(node)
    else groups.others.push(node)
  }
  return groups
}

/**
 * 总进度只统计“真正派了子代理的叶子环节”：
 *   - 归并（merge）是阶段内部的汇总动作，不是一次独立派活，不计数；
 *   - 已经展开成子环节的父包不计数，否则一个包和它的 3 条车道会被算成 4 件事；
 *   - 没展开的包本身就是一次派活，照常计数。
 * 这样分母才会和用户看到的“环节”数量对得上。
 */
function countsOf(nodes: readonly PlanNodeView[]): PlanCounts {
  const expandedParentIds = new Set<string>()
  for (const node of nodes) {
    if (node.kind !== 'package') continue
    const hasChildren = nodes.some((child) => child.parentId === node.id && (child.kind === 'lane' || child.kind === 'merge'))
    if (hasChildren) expandedParentIds.add(node.id)
  }
  const counts: PlanCounts = { done: 0, doing: 0, waiting: 0, blocked: 0, skipped: 0, pending: 0, total: 0 }
  const activeStates = new Set(['running', 'judging', 'merging', 'expanding'])
  for (const node of nodes) {
    if (node.kind === 'merge' || expandedParentIds.has(node.id)) continue
    counts.total += 1
    if (node.state === 'done') counts.done += 1
    else if (activeStates.has(node.state)) counts.doing += 1
    else if (node.state === 'waiting') counts.waiting += 1
    else if (node.state === 'blocked') counts.blocked += 1
    else if (node.state === 'skipped') counts.skipped += 1
    else counts.pending += 1
  }
  return counts
}

/** 百分比：宿主给了进度条数据就用它，没给就用我们自己的叶子统计算。 */
function percentOf(detail: PlanDetailView): number {
  if (detail.progress.total > 0) {
    return detail.progress.percent || Math.round((detail.progress.done / detail.progress.total) * 100)
  }
  const counts = countsOf(detail.nodes)
  return counts.total > 0 ? Math.round((counts.done / counts.total) * 100) : 0
}

function runningNodes(detail: PlanDetailView): PlanNodeView[] {
  const active = new Set(['running', 'judging', 'merging', 'expanding'])
  return detail.nodes.filter((node) => active.has(node.state))
}

function blockedNodes(detail: PlanDetailView): PlanNodeView[] {
  return detail.nodes.filter((node) => node.state === 'blocked')
}

/** 失败原因按可信度排序：公开说法 > 内部说法 > 检查缺口 > 报告结论。 */
function failureText(node: PlanNodeView): string {
  return node.failure?.publicMessage || node.failure?.message || node.verify?.gaps?.[0] || node.report?.summary || ''
}

/**
 * 主按钮：一个状态只有一个，且一定和“现在最该做的事”一致。
 * 执行中即使宿主没给 next，也必须有暂停，不能让用户以为卡死了。
 */
function primaryActionOf(detail: PlanDetailView): PrimaryAction | null {
  if (detail.legacy) return null
  switch (detail.state) {
    case 'ready':
      return { label: LOCALE.zh.run ?? '开始执行', action: 'run', tone: 'primary', help: '点一下就开始执行。' }
    case 'running':
      return { label: LOCALE.zh.pause ?? '暂停', action: 'hold', tone: 'primary', help: '可以先去忙别的，不需要一直盯着。' }
    case 'paused':
      return { label: LOCALE.zh.resume ?? '继续执行', action: 'resume', tone: 'primary', help: '从停下的地方接着做。' }
    case 'blocked':
      return { label: LOCALE.zh.retryStep ?? '重试没通过的环节', action: 'resume', tone: 'primary', help: '只重试没通过的环节，已完成的不会重跑。' }
    case 'awaiting-confirm':
      return { label: LOCALE.zh.copyQuestion ?? '复制问题', action: 'copy', tone: 'primary', help: '复制下面的问题，切回对话窗口回答。' }
    case 'done':
      return { label: LOCALE.zh.viewResults ?? '查看结果', action: 'results', tone: 'neutral', help: '看看做出来的结果和检查凭据。' }
    default:
      return null
  }
}

function humanAction(action: string): string {
  return ACTION_LABELS[action] ?? '做了一次操作'
}

function shortTask(task: string): string {
  const clean = String(task ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > 0 ? clean : '未命名计划'
}

function nodeDisplayTitle(node: PlanNodeView): string {
  return node.title || node.goal || node.deliverable || '未命名环节'
}

/** “现在在做什么”：执行中不能退化成“还没有开始”，否则用户会以为没跑。 */
function nowDoingText(detail: PlanDetailView, running: readonly PlanNodeView[]): string {
  if (running.length > 0) return running.slice(0, 2).map(nodeDisplayTitle).join('、')
  switch (detail.state) {
    case 'done':
      return '没有正在做的环节，全部完成了。'
    case 'blocked':
      return '有环节卡住了，后面的环节在等它。'
    case 'paused':
      return '计划停在原处，没有在做事。'
    case 'running':
      return detail.nodes.length > 0 ? '这一轮已经做完，正在安排下一步。' : '正在准备第一个环节。'
    case 'awaiting-confirm':
      return '在等你的回答，回答完会自动继续。'
    case 'ready':
      return '还没有开始，点“开始执行”就会开始。'
    case 'draft':
      return '正在拆解计划，请稍等。'
    case 'cancelled':
      return '计划已取消，不会再执行。'
    default:
      return '还没有开始。'
  }
}

/** “你需要做什么”：只写一句，不需要做事就明确写“不需要”。 */
function needYouText(detail: PlanDetailView): string {
  switch (detail.state) {
    case 'awaiting-confirm': {
      const questions = detail.pendingQuestions ?? []
      return questions.length > 0
        ? `先回答：${questions[0]}；回答后计划会自动继续。`
        : '先回答下面的问题；回答之后计划会自动继续。'
    }
    case 'blocked':
      return '可以点“重试没通过的环节”再试一次；一直不行就取消，回对话里换方法。'
    case 'done':
      return '不需要你做什么，结果已经可以看了。'
    case 'cancelled':
      return '这个计划已经取消，不需要你做什么。'
    case 'paused':
      return '想继续就点“继续执行”；不想做了可以取消。'
    case 'ready':
      return '点“开始执行”就可以。'
    default:
      return '不需要你做什么，有问题我会在这里提示你。'
  }
}

/**
 * 骨架屏判定：只有“还没有任何详情”时才显示。
 * 关键修复：后台每 5 秒刷新会让 loading 变 true，若已有详情还切骨架屏，整页会每 5 秒闪一次。
 */
function shouldShowDetailSkeleton(loading: boolean, detail: PlanDetailView | null, error: string | null, rowCount: number): boolean {
  if (detail) return false
  if (error) return false
  return loading || rowCount > 0
}

/* ═══════════════════════ 八、格式化 ═══════════════════════ */

function fmtTokens(value: number | undefined): string {
  const n = Math.max(0, Math.floor(numOf(value)))
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function fmtRelative(value: number, now = Date.now()): string {
  if (!value) return ''
  const diff = Math.max(0, now - value)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`
  if (diff < day) return `${Math.floor(diff / hour)} 小时前`
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天前`
  const date = new Date(value)
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`
}

function formatClock(value: number): string {
  if (!value) return ''
  const date = new Date(value)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 产物/事实里的值可能是字符串、数字或对象：统一转成可读文本，不吞数据。 */
function factText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/* ═══════════════════════ 九、请求 ═══════════════════════ */

function controlUrl(planId: string, action: string, value?: number): string {
  const base = `${CONTROL_ENDPOINT}?planId=${encodeURIComponent(planId)}&action=${encodeURIComponent(action)}`
  return value === undefined ? base : `${base}&value=${encodeURIComponent(String(value))}`
}

function artifactUrl(planId: string, path: string): string {
  return `${ARTIFACT_ENDPOINT}?planId=${encodeURIComponent(planId)}&path=${encodeURIComponent(path)}`
}

/**
 * 请求统一入口：非 2xx 时优先把服务端的人话错误（error/note）带出来，
 * 只有服务端没写才退回 “HTTP 409”，避免用户看到一个裸状态码。
 */
async function requestJson(url: string, options?: RequestInit): Promise<unknown> {
  const response = await fetch(url, { credentials: 'same-origin', ...options })
  if (!response.ok) {
    let detail = ''
    try {
      const body = (await response.json()) as { error?: unknown; note?: unknown }
      if (typeof body.error === 'string') detail = body.error
      else if (typeof body.note === 'string') detail = body.note
    } catch {
      // 非 JSON 错误体，继续用状态码兜底
    }
    throw new Error(detail || `HTTP ${response.status}`)
  }
  return response.json()
}

/* ═══════════════════════ 十、外观状态机 ═══════════════════════ */

const APPEARANCE_KEY = 'dsh-workplan:appearance:v1'
const APPEARANCE_PLAIN: WpAppearance = 'plain'
const APPEARANCE_CUTE: WpAppearance = 'cute'

const appearanceListeners = new Set<(value: WpAppearance) => void>()

/** 读取上次选的外观；隐私模式/禁用存储时安静地回到“素雅”。 */
function readAppearance(): WpAppearance {
  try {
    if (typeof window === 'undefined') return APPEARANCE_PLAIN
    return window.localStorage?.getItem(APPEARANCE_KEY) === APPEARANCE_CUTE ? APPEARANCE_CUTE : APPEARANCE_PLAIN
  } catch {
    return APPEARANCE_PLAIN
  }
}

let appearanceState: WpAppearance = readAppearance()

function notifyAppearance(value: WpAppearance): void {
  for (const listener of appearanceListeners) {
    try {
      listener(value)
    } catch {
      // 单个订阅者出错不能拖垮整个面板
    }
  }
}

function persistAppearance(value: WpAppearance): void {
  try {
    if (typeof window === 'undefined') return
    window.localStorage?.setItem(APPEARANCE_KEY, value)
  } catch {
    // 存储不可用时只在本次会话内生效，不打断用户
  }
}

function applyAppearance(value: WpAppearance, persist = true): WpAppearance {
  const next = value === APPEARANCE_CUTE ? APPEARANCE_CUTE : APPEARANCE_PLAIN
  appearanceState = next
  if (persist) persistAppearance(next)
  notifyAppearance(next)
  return next
}

function toggleAppearance(): WpAppearance {
  return applyAppearance(appearanceState === APPEARANCE_CUTE ? APPEARANCE_PLAIN : APPEARANCE_CUTE)
}

function subscribeAppearance(listener: (value: WpAppearance) => void): () => void {
  appearanceListeners.add(listener)
  return () => {
    appearanceListeners.delete(listener)
  }
}

/** React 侧订阅：面板和侧栏图标会在同一时刻换装。 */
function useAppearance(): [WpAppearance, () => void] {
  const React = ReactImpl!
  const [value, setValue] = React.useState<WpAppearance>(appearanceState)
  React.useEffect(() => {
    setValue(appearanceState)
    return subscribeAppearance(setValue)
  }, [])
  return [value, toggleAppearance]
}

/* ═══════════════════════ 十一、图标 ═══════════════════════ */

type IconShape = Array<[string, Record<string, unknown>]>

const ICON_SHAPES: Record<string, IconShape> = {
  check: [['path', { d: 'M20 6 9 17l-5-5' }]],
  clock: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 7v5l3 2' }]],
  alert: [
    ['path', { d: 'M12 3 2.7 20a1 1 0 0 0 .9 1.5h16.8a1 1 0 0 0 .9-1.5L12 3Z' }],
    ['path', { d: 'M12 9v5' }],
    ['path', { d: 'M12 17.5v.2' }],
  ],
  play: [['path', { d: 'm8 5 11 7-11 7V5Z' }]],
  pause: [['path', { d: 'M8 5v14' }], ['path', { d: 'M16 5v14' }]],
  cancel: [['path', { d: 'M6 6l12 12' }], ['path', { d: 'M18 6 6 18' }]],
  circle: [['circle', { cx: 12, cy: 12, r: 8 }]],
  refresh: [['path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }], ['path', { d: 'M20 5v6h-6' }]],
  copy: [['rect', { x: 9, y: 9, width: 11, height: 11, rx: 2 }], ['path', { d: 'M5 15V5a2 2 0 0 1 2-2h10' }]],
  chevron: [['path', { d: 'm9 6 6 6-6 6' }]],
  back: [['path', { d: 'M15 18l-6-6 6-6' }]],
  list: [
    ['path', { d: 'M8 6h13' }],
    ['path', { d: 'M8 12h13' }],
    ['path', { d: 'M8 18h13' }],
    ['path', { d: 'M3 6h.01' }],
    ['path', { d: 'M3 12h.01' }],
    ['path', { d: 'M3 18h.01' }],
  ],
  spark: [
    ['path', { d: 'M12 3v3' }],
    ['path', { d: 'M12 18v3' }],
    ['path', { d: 'M3 12h3' }],
    ['path', { d: 'M18 12h3' }],
    ['path', { d: 'm5.6 5.6 2.1 2.1' }],
    ['path', { d: 'm16.3 16.3 2.1 2.1' }],
    ['path', { d: 'm18.4 5.6-2.1 2.1' }],
    ['path', { d: 'm7.7 16.3-2.1 2.1' }],
  ],
  sparkle: [['path', { d: 'M12 3.2 13.9 9 19.8 10.9 13.9 12.8 12 18.6 10.1 12.8 4.2 10.9 10.1 9 12 3.2Z' }]],
  heart: [['path', { d: 'M12 20.3C7.4 17 4.2 14.3 4.2 10.8 4.2 8.2 6.2 6.1 8.7 6.1c1.5 0 2.8.9 3.3 2.1.5-1.2 1.8-2.1 3.3-2.1 2.5 0 4.5 2.1 4.5 4.7 0 3.5-3.2 6.2-7.8 9.5Z' }]],
  help: [
    ['circle', { cx: 12, cy: 12, r: 9 }],
    ['path', { d: 'M9.6 9.2a2.6 2.6 0 0 1 5 .9c0 1.8-2.6 2-2.6 3.9' }],
    ['path', { d: 'M12 17.4v.2' }],
  ],
}

const FALLBACK_ICON: IconShape = ICON_SHAPES.circle ?? [['circle', { cx: 12, cy: 12, r: 8 }]]

function iconShape(name: string): IconShape {
  return ICON_SHAPES[name] ?? FALLBACK_ICON
}

function Icon(props: { name: string; size?: number }): any {
  const size = props.size ?? 18
  const shape = iconShape(props.name)
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.9,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    shape.map(([tag, attrs], index) => h(tag, { key: index, ...attrs })),
  )
}

/* ═══════════════════════ 十二、基础控件 ═══════════════════════ */

function Button(props: AnyProps): any {
  const variant = typeof props.variant === 'string' ? props.variant : 'ghost'
  const disabled = props.disabled === true
  return h(
    'button',
    {
      type: 'button',
      className: `wp-btn wp-btn-${variant}${props.className ? ` ${props.className}` : ''}`,
      onClick: disabled ? undefined : props.onClick,
      disabled: disabled ? true : undefined,
      'aria-busy': props.busy === true ? 'true' : undefined,
      'aria-label': props.ariaLabel,
      title: props.title,
      autoFocus: props.autoFocus === true ? true : undefined,
      'data-wp-primary': props.primary ? 'true' : undefined,
    },
    props.icon ? h(Icon, { name: props.icon, size: 16 }) : null,
    props.children,
  )
}

function StateDot(props: { state: string; kind?: 'plan' | 'node' }): any {
  return h('span', { className: `wp-dot tone-${stateTone(props.state, props.kind ?? 'plan')}`, 'aria-hidden': 'true' })
}

function StatePill(props: { state: string; kind?: 'plan' | 'node' }): any {
  const meta = stateMeta(props.state, props.kind ?? 'plan')
  return h(
    'span',
    { className: `wp-pill tone-${meta.tone}` },
    h('span', { className: 'wp-pill-dot', 'aria-hidden': 'true' }),
    meta.label,
  )
}

/** 一键切换界面外观：素雅 ⇄ 可爱。视觉是开关，行为是切换，状态对读屏也可见。 */
function AppearanceToggle(props: { appearance: WpAppearance; onToggle: () => void; t: TranslateFn }): any {
  const cute = props.appearance === APPEARANCE_CUTE
  const nextAction = cute ? props.t('appearanceToPlain') : props.t('appearanceToCute')
  return h(
    'button',
    {
      type: 'button',
      className: `wp-appearance ${cute ? 'is-cute' : 'is-plain'}`,
      onClick: props.onToggle,
      role: 'switch',
      'aria-checked': cute ? 'true' : 'false',
      'aria-label': `${props.t('appearanceLabel')} · ${props.t('appearanceCute')}`,
      title: `${props.t('appearanceHint')} · ${nextAction}`,
      'data-wp-appearance-toggle': props.appearance,
    },
    h(
      'span',
      { className: 'wp-appearance-track', 'aria-hidden': 'true' },
      h(
        'span',
        { className: 'wp-appearance-label is-plain' },
        h(Icon, { name: 'sparkle', size: 14 }),
        h('span', { className: 'wp-appearance-text' }, props.t('appearancePlain')),
      ),
      h(
        'span',
        { className: 'wp-appearance-label is-cute' },
        h(Icon, { name: 'heart', size: 14 }),
        h('span', { className: 'wp-appearance-text' }, props.t('appearanceCute')),
      ),
      h('span', { className: 'wp-appearance-thumb', 'aria-hidden': 'true' }),
    ),
  )
}

/* ═══════════════════════ 十三、通用状态块 ═══════════════════════ */

function EmptyState(props: { t: TranslateFn }): any {
  return h(
    'div',
    { className: 'wp-empty' },
    h('div', { className: 'wp-empty-icon' }, h(Icon, { name: 'list', size: 30 })),
    h('h2', { className: 'wp-empty-title' }, props.t('emptyTitle')),
    h('p', { className: 'wp-empty-body' }, props.t('emptyBody')),
    h('div', { className: 'wp-empty-hint' }, h(Icon, { name: 'spark', size: 16 }), h('span', null, props.t('emptyExample'))),
    h(
      'ul',
      { className: 'wp-empty-steps' },
      h('li', null, '发一个复杂的任务'),
      h('li', null, '这里会自动出现阶段和环节'),
      h('li', null, '你只需要在需要时回答一个问题'),
    ),
  )
}

function LoadingSkeleton(): any {
  return h(
    'div',
    { className: 'wp-skeleton-wrap', 'aria-busy': 'true', 'aria-label': LOADING_LABEL },
    h('div', { className: 'wp-skeleton-label' }, LOADING_LABEL),
    h('div', { className: 'wp-skeleton wp-skeleton-hero' }),
    h('div', { className: 'wp-skeleton wp-skeleton-line' }),
    h('div', { className: 'wp-skeleton wp-skeleton-line short' }),
    h('div', { className: 'wp-skeleton wp-skeleton-card' }),
    h('div', { className: 'wp-skeleton wp-skeleton-card' }),
  )
}

function ErrorState(props: { message: string; staleAt?: number; onRetry: () => void; t: TranslateFn }): any {
  return h(
    'div',
    { className: 'wp-error', role: 'alert' },
    h('div', { className: 'wp-error-icon' }, h(Icon, { name: 'alert', size: 22 })),
    h(
      'div',
      { className: 'wp-error-body' },
      h('div', { className: 'wp-error-title' }, props.t('failed')),
      h('div', { className: 'wp-error-text' }, props.t('failedBody')),
      props.staleAt ? h('div', { className: 'wp-error-meta' }, `上次读到：${formatClock(props.staleAt)}`) : null,
      h('details', { className: 'wp-tech' }, h('summary', null, '看技术原因'), h('div', { className: 'wp-tech-body' }, props.message)),
    ),
    h(Button, { onClick: props.onRetry, icon: 'refresh', variant: 'outline' }, props.t('retry')),
  )
}

/* ═══════════════════════ 十四、进度与统计 ═══════════════════════ */

function StatChip(props: { label: string; value: number; tone: string; icon: string }): any {
  return h(
    'div',
    { className: `wp-stat tone-${props.tone}` },
    h('span', { className: 'wp-stat-icon' }, h(Icon, { name: props.icon, size: 14 })),
    h('span', { className: 'wp-stat-value' }, String(props.value)),
    h('span', { className: 'wp-stat-label' }, props.label),
  )
}

function ProgressBlock(props: { counts: PlanCounts; percent: number }): any {
  const counts = props.counts
  const total = Math.max(1, counts.total)
  const percent = Math.max(0, Math.min(100, props.percent))
  const parts: Array<['done' | 'doing' | 'blocked' | 'skipped' | 'pending', number]> = [
    ['done', counts.done],
    ['doing', counts.doing],
    ['blocked', counts.blocked],
    ['skipped', counts.skipped],
    ['pending', Math.max(0, total - counts.done - counts.doing - counts.blocked - counts.skipped)],
  ]
  return h(
    'div',
    null,
    h(
      'div',
      { className: 'wp-progress-head' },
      h('span', { className: 'wp-progress-label' }, '已完成'),
      h('strong', { className: 'wp-progress-value' }, `${counts.done} / 共 ${counts.total} 个环节`),
      h('span', { className: 'wp-progress-percent' }, `${percent}%`),
    ),
    h(
      'div',
      {
        className: 'wp-progress',
        role: 'progressbar',
        'aria-valuemin': 0,
        'aria-valuemax': 100,
        'aria-valuenow': percent,
        'aria-label': `进度 ${percent}%`,
      },
      parts.map(([key, value]) =>
        value > 0 ? h('span', { key, className: `wp-progress-part is-${key}`, style: { flexGrow: value } }) : null,
      ),
    ),
    h(
      'div',
      { className: 'wp-stats' },
      h(StatChip, { label: '已完成', value: counts.done, tone: 'ok', icon: 'check' }),
      counts.doing > 0 ? h(StatChip, { label: '正在进行', value: counts.doing, tone: 'busy', icon: 'clock' }) : null,
      counts.waiting > 0 ? h(StatChip, { label: '在等前面', value: counts.waiting, tone: 'idle', icon: 'clock' }) : null,
      counts.blocked > 0 ? h(StatChip, { label: '卡住了', value: counts.blocked, tone: 'bad', icon: 'alert' }) : null,
      counts.skipped > 0 ? h(StatChip, { label: '已跳过', value: counts.skipped, tone: 'skip', icon: 'cancel' }) : null,
    ),
  )
}

/* ═══════════════════════ 十五、计划列表 ═══════════════════════ */

function PlanListItem(props: { row: PlanRow; active: boolean; onSelect: (id: string) => void; t: TranslateFn; now: number }): any {
  const row = props.row
  const percent = row.total > 0 ? Math.round((row.done / row.total) * 100) : 0
  return h(
    'button',
    {
      type: 'button',
      className: `wp-plan-row ${props.active ? 'is-active' : ''}`,
      onClick: () => props.onSelect(row.planId),
      'aria-current': props.active ? 'page' : undefined,
    },
    h(
      'span',
      { className: 'wp-plan-row-top' },
      h(StateDot, { state: row.state }),
      h('span', { className: 'wp-plan-row-state' }, stateLabel(row.state)),
      row.legacy ? h('span', { className: 'wp-tag' }, props.t('legacy')) : null,
      props.active ? h('span', { className: 'wp-tag wp-current' }, '当前') : null,
      h('span', { className: 'wp-plan-row-time' }, fmtRelative(row.updatedAt, props.now)),
    ),
    h('span', { className: 'wp-plan-row-title', title: row.task }, shortTask(row.task)),
    h(
      'span',
      { className: 'wp-plan-row-meta' },
      h('span', { className: 'wp-mini-bar', 'aria-hidden': 'true' }, h('span', { className: 'wp-mini-bar-fill', style: { width: `${percent}%` } })),
      h('span', null, row.total > 0 ? `${row.done} / ${row.total} 个环节` : `${percent}%`),
    ),
  )
}

function PlanList(props: { rows: PlanRow[]; selected: string | null; onSelect: (id: string) => void; t: TranslateFn; now: number }): any {
  const active = props.rows.filter((row) => row.state !== 'done' && row.state !== 'cancelled')
  const done = props.rows.filter((row) => row.state === 'done')
  const ended = props.rows.filter((row) => row.state === 'cancelled')
  const renderRows = (list: PlanRow[]): any[] =>
    list.map((row) => h(PlanListItem, { key: row.planId, row, active: props.selected === row.planId, onSelect: props.onSelect, t: props.t, now: props.now }))
  return h(
    'div',
    { className: 'wp-list' },
    h(
      'div',
      { className: 'wp-list-head' },
      h('h2', { className: 'wp-list-title' }, props.t('listTitle')),
      h('span', { className: 'wp-list-count' }, `${props.rows.length} 个`),
    ),
    props.rows.length === 0 ? h('div', { className: 'wp-list-empty' }, '还没有计划') : null,
    active.length > 0
      ? h('div', null, h('div', { className: 'wp-list-group' }, '进行中'), renderRows(active))
      : null,
    done.length > 0
      ? h(
          'div',
          null,
          h('div', { className: 'wp-list-group' }, '最近完成'),
          renderRows(done.slice(0, 5)),
          done.length > 5
            ? h(
                'details',
                { className: 'wp-list-ended', open: done.slice(5).some((row) => row.planId === props.selected) ? true : undefined },
                h('summary', null, `更早完成（${done.length - 5}）`),
                renderRows(done.slice(5)),
              )
            : null,
        )
      : null,
    ended.length > 0
      ? h(
          'details',
          { className: 'wp-list-ended', open: ended.some((row) => row.planId === props.selected) ? true : undefined },
          h('summary', null, `已结束（${ended.length}）`),
          renderRows(ended),
        )
      : null,
  )
}

/* ═══════════════════════ 十六、首屏大卡片 ═══════════════════════ */

/** 长任务标题默认折三行，想看全文再点“展开全文”——不把首屏撑到看不见状态。 */
function TaskTitle(props: { text: string }): any {
  const React = ReactImpl!
  const [expanded, setExpanded] = React.useState(false)
  const long = props.text.length > 140
  return h(
    'div',
    { className: 'wp-hero-title-wrap' },
    h('h1', { className: `wp-hero-title ${long && !expanded ? 'is-clamped' : ''}`, id: 'wp-hero-title', title: props.text }, props.text),
    long
      ? h(
          'button',
          { type: 'button', className: 'wp-link-btn', onClick: () => setExpanded(!expanded), 'aria-expanded': expanded },
          expanded ? '收起' : '展开全文',
        )
      : null,
  )
}

function primaryButtonIcon(action: string): string {
  if (action === 'copy') return 'copy'
  if (action === 'hold') return 'pause'
  if (action === 'resume' || action === 'run') return 'play'
  return 'check'
}

function HeroCard(props: {
  detail: PlanDetailView
  t: TranslateFn
  onAction: (action: string) => void
  busy: boolean
  onCancel: () => void
}): any {
  const detail = props.detail
  const meta = stateMeta(detail.state)
  const counts = countsOf(detail.nodes)
  const percent = percentOf(detail)
  const primary = primaryActionOf(detail)
  const running = runningNodes(detail)
  const blocked = blockedNodes(detail)
  const stageCount = detail.nodes.filter((node) => node.kind === 'package').length
  // 宿主的旧详情没有 answers / pendingQuestions 字段时按“没有”处理，不能让首屏整块崩掉
  const answers = detail.answers ?? []
  const pendingQuestions = detail.pendingQuestions ?? []
  const showCancel = !detail.legacy && detail.state !== 'done' && detail.state !== 'cancelled'

  return h(
    'section',
    { className: `wp-hero tone-${meta.tone}`, 'aria-labelledby': 'wp-hero-title' },
    h(
      'div',
      { className: 'wp-hero-lead' },
      h('div', { className: `wp-state-orb tone-${meta.tone}`, 'aria-hidden': 'true' }, h(Icon, { name: meta.icon, size: 22 })),
      h(
        'div',
        { className: 'wp-hero-lead-main' },
        h(
          'div',
          { className: 'wp-hero-eyebrow' },
          h('span', null, props.t('currentPlan')),
          h('span', { role: 'status', 'aria-live': 'polite' }, h(StatePill, { state: detail.state })),
          detail.legacy ? h('span', { className: 'wp-tag' }, props.t('legacy')) : null,
        ),
        h(TaskTitle, { key: detail.planId, text: shortTask(detail.task) }),
        h('p', { className: 'wp-hero-hint' }, meta.hint),
        h(
          'div',
          { className: 'wp-hero-meta' },
          h('span', null, `更新于 ${detail.updatedAt ? fmtRelative(detail.updatedAt) : '刚刚'}`),
          h('span', null, `${stageCount} 个阶段 · ${counts.total} 个环节`),
          detail.legacy ? h('span', null, '只读') : null,
        ),
      ),
    ),
    answers.length > 0
      ? h(
          'div',
          { className: 'wp-confirmed' },
          h('div', { className: 'wp-confirmed-title' }, h(Icon, { name: 'check', size: 15 }), '已确认口径（按这些执行）'),
          answers.map((item, index) =>
            h('div', { key: index, className: 'wp-confirmed-item' }, `${item.question} → ${item.answer}`),
          ),
        )
      : null,
    h(ProgressBlock, { counts, percent }),
    h(
      'div',
      { className: 'wp-hero-grid' },
      h(
        'div',
        { className: 'wp-hero-cell' },
        h('h3', { className: 'wp-cell-title' }, props.t('nowDoing')),
        h('p', { className: 'wp-cell-text' }, nowDoingText(detail, running)),
      ),
      h(
        'div',
        { className: 'wp-hero-cell' },
        h('h3', { className: 'wp-cell-title' }, props.t('needYou')),
        h('p', { className: 'wp-cell-text' }, needYouText(detail)),
      ),
    ),
    pendingQuestions.length > 0
      ? h(
          'div',
          { className: 'wp-callout tone-warn', role: 'status' },
          h('div', { className: 'wp-callout-title' }, h(Icon, { name: 'alert', size: 16 }), '需要你回答'),
          h(
            'ul',
            { className: 'wp-questions' },
            pendingQuestions.map((question, index) => h('li', { key: index }, question)),
          ),
          h('div', { className: 'wp-callout-actions' }, h(Button, { variant: 'outline', icon: 'copy', onClick: () => props.onAction('copy') }, props.t('copyQuestion'))),
          h('div', { className: 'wp-callout-hint' }, '切回对话窗口回答我，回答完计划会自动继续。'),
        )
      : null,
    blocked.length > 0 && detail.state === 'blocked'
      ? h(
          'div',
          { className: 'wp-callout tone-bad' },
          h('div', { className: 'wp-callout-title' }, h(Icon, { name: 'alert', size: 16 }), '卡住的原因'),
          h('p', { className: 'wp-callout-text' }, blocked[0] ? failureText(blocked[0]) || '这一步没有通过检查。' : '这一步没有通过检查。'),
          h('div', { className: 'wp-callout-hint' }, '重试只会补没通过的环节，已经完成的不会重跑。'),
        )
      : null,
    detail.legacy
      ? h(
          'div',
          { className: 'wp-callout tone-idle' },
          h('div', { className: 'wp-callout-title' }, props.t('legacy')),
          h('p', { className: 'wp-callout-text' }, props.t('legacyBody')),
        )
      : null,
    h(
      'div',
      { className: 'wp-actions' },
      primary
        ? h(
            Button,
            {
              variant: 'primary',
              primary: true,
              busy: props.busy,
              disabled: props.busy,
              icon: primaryButtonIcon(primary.action),
              onClick: () => props.onAction(primary.action),
            },
            primary.label,
          )
        : null,
      primary ? h('span', { className: 'wp-action-help' }, primary.help) : null,
      h('span', { className: 'wp-actions-spacer' }),
      showCancel ? h(Button, { variant: 'danger-ghost', onClick: props.onCancel }, props.t('cancel')) : null,
    ),
  )
}

/* ═══════════════════════ 十七、证据、环节、阶段 ═══════════════════════ */

function EvidenceDetails(props: { node: PlanNodeView; t: TranslateFn }): any {
  const checks = props.node.report?.checks ?? []
  const acceptanceById = new Map(props.node.acceptance.map((item) => [item.id, item.text]))
  const pass = checks.filter((check) => check.result === 'pass').length
  const fail = checks.filter((check) => check.result === 'fail').length
  const artifacts = props.node.report?.artifacts ?? []

  // 没有检查结果时给中性灰字：不能借“全通过”的绿色对勾，让用户误以为验过了。
  if (checks.length === 0) {
    return h('div', { className: 'wp-evidence-empty' }, h(Icon, { name: 'circle', size: 14 }), props.t('noChecks'))
  }

  const sorted = [...checks].sort((left, right) => (left.result === 'fail' ? -1 : 0) - (right.result === 'fail' ? -1 : 0))
  return h(
    'details',
    { className: 'wp-evidence' },
    h(
      'summary',
      null,
      h(Icon, { name: fail > 0 ? 'alert' : 'check', size: 15 }),
      h(Icon, { name: 'chevron', size: 12 }),
      fail > 0 ? `${fail} 项未通过，${pass} 项通过` : `${pass} 项检查全部通过（点开）`,
    ),
    h(
      'div',
      { className: 'wp-checks' },
      sorted.map((check, index) =>
        h(
          'div',
          {
            key: index,
            className: `wp-check ${check.result === 'fail' ? 'is-fail' : check.result === 'pass' ? 'is-pass' : ''}`,
          },
          h('span', { className: 'wp-check-icon' }, h(Icon, { name: check.result === 'fail' ? 'alert' : check.result === 'pass' ? 'check' : 'clock', size: 14 })),
          h(
            'div',
            { className: 'wp-check-body' },
            h('div', { className: 'wp-check-title' }, acceptanceById.get(check.id ?? '') ?? check.criterion ?? '检查项'),
            h('div', { className: 'wp-check-evidence' }, check.evidence || '没有写凭据'),
          ),
        ),
      ),
    ),
    artifacts.length > 0 ? h('div', { className: 'wp-artifacts' }, `产出文件：${artifacts.length} 个`) : null,
  )
}

function NodeCard(props: { node: PlanNodeView; t: TranslateFn }): any {
  const node = props.node
  const meta = stateMeta(node.state, 'node')
  const summary = node.report?.summary || node.goal || node.deliverable
  return h(
    'article',
    { className: `wp-step tone-${meta.tone}` },
    h(
      'div',
      { className: 'wp-step-head' },
      h('span', { className: 'wp-step-state' }, h('span', { className: `wp-step-state-icon tone-${meta.tone}` }, h(Icon, { name: meta.icon, size: 16 })), meta.label),
      h('h3', { className: 'wp-step-title' }, nodeDisplayTitle(node)),
      node.attempts > 1 ? h('span', { className: 'wp-step-attempts' }, `第 ${node.attempts} 次尝试`) : null,
    ),
    summary ? h('p', { className: 'wp-step-summary' }, summary.slice(0, 240)) : null,
    node.deliverable && node.deliverable !== summary ? h('div', { className: 'wp-step-meta' }, `要交的东西：${node.deliverable}`) : null,
    node.state === 'blocked' ? h('div', { className: 'wp-step-fail' }, failureText(node) || '这一步没有通过检查。') : null,
    h(EvidenceDetails, { node, t: props.t }),
    node.verify?.gaps?.length ? h('div', { className: 'wp-gaps' }, node.verify.gaps.slice(0, 3).join('；')) : null,
    h(
      'div',
      { className: 'wp-step-tech' },
      h('details', null, h('summary', null, '技术编号'), h('div', { className: 'wp-tech-line' }, `${node.id} · ${node.kind}${node.readOnly ? ' · 只读' : ''}`)),
    ),
  )
}

/**
 * 阶段卡片：一个阶段 = 一个包。
 * 卡片上“几个小任务 / 完成几个”只数并行车道：归并是阶段内部的汇总动作，不是一次独立派活，
 * 把它算进分母会让用户看到“3/3 完成”却只派出过 2 个子代理。
 */
function PackageCard(props: { pkg: PlanNodeView; lanes: PlanNodeView[]; merge: PlanNodeView | null; t: TranslateFn; index?: number; open?: boolean }): any {
  const pkg = props.pkg
  const meta = stateMeta(pkg.state, 'node')
  const index = props.index ?? 0
  const [initialOpen] = ReactImpl!.useState(props.open === true)
  const lanes = props.lanes
  const done = lanes.filter((lane) => lane.state === 'done').length

  return h(
    'details',
    { className: `wp-stage tone-${meta.tone}`, open: initialOpen ? true : undefined },
    h(
      'summary',
      { className: 'wp-stage-summary' },
      h('span', { className: 'wp-stage-index' }, String(index + 1)),
      h(
        'span',
        { className: 'wp-stage-main' },
        h('span', { className: 'wp-stage-title' }, `第 ${index + 1} 阶段 · ${pkg.title || '未命名阶段'}`),
        h(
          'span',
          { className: 'wp-stage-meta' },
          lanes.length > 0 ? `${lanes.length} 个可以同时做的小任务` : '一个环节',
          lanes.length > 0 ? ` · ${done}/${lanes.length} 完成` : '',
        ),
      ),
      h(StatePill, { state: pkg.state, kind: 'node' }),
      h('span', { className: 'wp-stage-chevron' }, h(Icon, { name: 'chevron', size: 16 })),
    ),
    h(
      'div',
      { className: 'wp-stage-body' },
      pkg.goal ? h('p', { className: 'wp-stage-goal' }, pkg.goal.slice(0, 220)) : null,
      lanes.length > 0
        ? h('div', { className: 'wp-lanes' }, lanes.map((lane) => h(NodeCard, { key: lane.id, node: lane, t: props.t })))
        : h(NodeCard, { node: pkg, t: props.t }),
      props.merge
        ? h('div', { className: 'wp-merge' }, h('div', { className: 'wp-merge-label' }, props.t('mergeTitle')), h(NodeCard, { node: props.merge, t: props.t }))
        : null,
    ),
  )
}

/* ═══════════════════════ 十八、结果区 ═══════════════════════ */

function ResultEvidence(props: { node: PlanNodeView }): any {
  const report = props.node.report
  if (!report) return null
  const checks = report.checks ?? []
  const facts = Object.entries(report.facts ?? {})
  const commands = report.commands ?? []
  const gaps = props.node.verify?.gaps ?? []
  const pass = checks.filter((check) => check.result === 'pass').length
  const fail = checks.filter((check) => check.result === 'fail').length
  if (checks.length === 0 && facts.length === 0 && commands.length === 0 && gaps.length === 0) return null
  return h(
    'details',
    { className: 'wp-result-evidence' },
    h(
      'summary',
      null,
      h(Icon, { name: 'chevron', size: 13 }),
      `检查凭据 · ${pass} 通过${fail > 0 ? ` / ${fail} 未通过` : ''}${facts.length > 0 ? ` · ${facts.length} 条事实（点开）` : ''}`,
    ),
    checks.length > 0
      ? h(
          'div',
          { className: 'wp-checks' },
          checks.map((check, index) =>
            h(
              'div',
              { key: index, className: `wp-check ${check.result === 'fail' ? 'is-fail' : check.result === 'pass' ? 'is-pass' : ''}` },
              h('span', { className: 'wp-check-icon' }, h(Icon, { name: check.result === 'fail' ? 'alert' : check.result === 'pass' ? 'check' : 'clock', size: 14 })),
              h(
                'div',
                { className: 'wp-check-body' },
                h('div', { className: 'wp-check-title' }, check.criterion || check.id || '检查项'),
                h('div', { className: 'wp-check-evidence' }, check.evidence || '没有写凭据'),
              ),
            ),
          ),
        )
      : null,
    facts.length > 0
      ? h(
          'div',
          { className: 'wp-result-facts' },
          facts.map(([key, value], index) =>
            h(
              'div',
              { key: index, className: 'wp-result-fact' },
              h('span', { className: 'wp-result-fact-key' }, key),
              h('span', { className: 'wp-result-fact-value' }, factText(value)),
            ),
          ),
        )
      : null,
    commands.length > 0
      ? h(
          'div',
          { className: 'wp-result-commands' },
          h('div', { className: 'wp-result-files-title' }, `执行过的命令（${commands.length}）`),
          commands.map((command, index) => h('div', { key: index, className: 'wp-tech-line' }, `${command.cmd ?? ''} → 退出码 ${command.exit ?? '无'}`)),
        )
      : null,
    gaps.length > 0 ? h('div', { className: 'wp-gaps' }, gaps.join('；')) : null,
  )
}

/**
 * 结果区：独立成块，按“先看产出文件，再看每个环节结论”的顺序排。
 * 用户不必滚动找结果；结果页顶部永远有返回，手机上也不会被遮挡。
 */
function ResultsSection(props: {
  detail: PlanDetailView
  t: TranslateFn
  onCopy: (text: string) => void
  onOpenArtifact: (path: string) => void
  onBack?: () => void
  backLabel?: string
}): any {
  const artifacts: Array<{ path: string; bytes: number; title: string }> = []
  const seenArtifacts = new Set<string>()
  for (const node of props.detail.nodes) {
    for (const artifact of node.report?.artifacts ?? []) {
      if (!artifact.path || seenArtifacts.has(artifact.path)) continue
      seenArtifacts.add(artifact.path)
      artifacts.push({ path: artifact.path, bytes: artifact.bytes ?? 0, title: node.title })
    }
  }

  const summaries = props.detail.nodes
    .filter((node) => node.state === 'done' && (node.report || node.deliverable))
    .map((node) => {
      const fileLike = /\.[A-Za-z0-9]{1,8}$/.test(node.deliverable)
      const missing = fileLike && !artifacts.some((artifact) => artifact.path === node.deliverable)
      return {
        title: node.kind === 'merge' ? `汇总 · ${node.title}` : node.kind === 'lane' ? `小任务 · ${node.title}` : `阶段 · ${node.title}`,
        summary: node.report?.summary || (node.deliverable ? `产出：${node.deliverable}` : '已完成'),
        missing,
        node,
      }
    })

  const empty = artifacts.length === 0 && summaries.length === 0
  if (empty && props.detail.state !== 'done') return null

  const subParts: string[] = []
  if (artifacts.length > 0) subParts.push(`${artifacts.length} 个产出文件`)
  if (summaries.length > 0) subParts.push(`${summaries.length} 个环节结论`)

  return h(
    'section',
    { className: 'wp-section wp-results', id: 'wp-results' },
    h(
      'div',
      { className: 'wp-section-head' },
      h('h2', { className: 'wp-section-title' }, '结果'),
      h('span', { className: 'wp-section-sub' }, subParts.length > 0 ? `已经做出来的东西 · ${subParts.join(' · ')}` : '已经做出来的东西'),
    ),
    empty ? null : h('p', { className: 'wp-results-guide' }, '先看产出文件（点“查看内容”能读到完整正文），再看每个环节的结论和检查凭据。'),
    artifacts.length > 0
      ? h(
          'div',
          { className: 'wp-result-files' },
          h('div', { className: 'wp-result-files-title' }, '产出文件（点“查看内容”直接看正文）'),
          artifacts.map((artifact, index) =>
            h(
              'div',
              { key: index, className: 'wp-result-file' },
              h(
                'div',
                { className: 'wp-result-file-main' },
                h('span', { className: 'wp-result-path', title: artifact.path }, artifact.path),
                artifact.bytes > 0 ? h('span', { className: 'wp-result-bytes' }, `${artifact.bytes} 字节`) : null,
              ),
              h(
                'div',
                { className: 'wp-result-file-actions' },
                h(Button, { variant: 'outline', onClick: () => props.onOpenArtifact(artifact.path), ariaLabel: '查看文件内容' }, '查看内容'),
                h(Button, { variant: 'ghost', icon: 'copy', onClick: () => props.onCopy(artifact.path), ariaLabel: '复制路径' }, '复制'),
              ),
            ),
          ),
        )
      : empty
        ? h('div', { className: 'wp-result-summary' }, '这个计划没有单独的产出文件；每个环节的检查结果在下面。')
        : null,
    summaries.length > 0
      ? h(
          'div',
          { className: 'wp-result-list' },
          summaries.map((item, index) =>
            h(
              'div',
              { key: index, className: 'wp-result-item' },
              h('div', { className: 'wp-result-title' }, item.title),
              h('div', { className: 'wp-result-summary' }, item.summary),
              item.missing ? h('div', { className: 'wp-result-missing' }, '声明的最终文件没有出现在产出文件清单里，可能没有真正生成。') : null,
              h(ResultEvidence, { node: item.node }),
            ),
          ),
        )
      : null,
    h(
      'div',
      { className: 'wp-result-end' },
      h('span', null, `以上是全部结果：${artifacts.length} 个文件 · ${summaries.length} 个环节；下面是执行过程和技术详情`),
      props.onBack ? h(Button, { variant: 'outline', icon: 'back', onClick: props.onBack }, props.backLabel ?? '返回详情') : null,
    ),
  )
}

function StepsSection(props: { detail: PlanDetailView; t: TranslateFn }): any {
  const groups = groupNodes(props.detail.nodes)
  const lanesByParent = new Map<string, PlanNodeView[]>()
  for (const lane of groups.lanes) {
    if (!lane.parentId) continue
    const list = lanesByParent.get(lane.parentId) ?? []
    list.push(lane)
    lanesByParent.set(lane.parentId, list)
  }
  const mergeByParent = new Map<string, PlanNodeView>()
  for (const merge of groups.merges) {
    if (merge.parentId) mergeByParent.set(merge.parentId, merge)
  }
  return h(
    'section',
    { className: 'wp-section', id: 'wp-steps' },
    h(
      'div',
      { className: 'wp-section-head' },
      h('h2', { className: 'wp-section-title' }, '执行过程'),
      h('span', { className: 'wp-section-sub' }, `${groups.packages.length} 个阶段 · ${props.detail.nodes.length} 个环节`),
    ),
    groups.packages.map((pkg, index) =>
      h(PackageCard, {
        key: `${props.detail.planId}:${pkg.id}`,
        pkg,
        lanes: lanesByParent.get(pkg.id) ?? [],
        merge: mergeByParent.get(pkg.id) ?? null,
        t: props.t,
        index,
        // 第一个阶段、正在跑的和卡住的默认展开：用户最需要看这几处
        open: index === 0 || pkg.state === 'running' || pkg.state === 'blocked',
      }),
    ),
    groups.others.map((node) => h(NodeCard, { key: node.id, node, t: props.t })),
  )
}

/* ═══════════════════════ 十九、折叠详情 ═══════════════════════ */

function UsageDetails(props: { detail: PlanDetailView; t: TranslateFn; onBudget: () => void }): any {
  const usage = props.detail.usage
  const max = props.detail.budget.maxTokens ?? 0
  const used =
    (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + (usage.estimatedTokens ?? 0)
  const percent = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0
  return h(
    'details',
    { className: 'wp-section wp-fold' },
    h('summary', null, h('span', null, `用量与额度 · ${percent}%`), h('span', { className: 'wp-fold-hint' }, `${fmtTokens(used)} / ${fmtTokens(max)} tokens`)),
    h(
      'div',
      { className: 'wp-fold-body' },
      h('div', { className: 'wp-usage-bar' }, h('span', { style: { width: `${percent}%` } })),
      h(
        'div',
        { className: 'wp-kv-list' },
        h('span', null, `请求 ${usage.requests ?? 0} 次`),
        h('span', null, `输入 ${fmtTokens(usage.inputTokens)}`),
        h('span', null, `输出 ${fmtTokens(usage.outputTokens)}`),
        h('span', null, `缓存 ${fmtTokens((usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))}`),
      ),
      props.detail.legacy === false && props.detail.state !== 'done' && props.detail.state !== 'cancelled'
        ? h(Button, { variant: 'outline', onClick: props.onBudget }, props.t('budgetTitle'))
        : null,
    ),
  )
}

function ActivityDetails(props: { detail: PlanDetailView; t: TranslateFn }): any {
  if (props.detail.decisions.length === 0) return null
  return h(
    'details',
    { className: 'wp-section wp-fold' },
    h('summary', null, `操作记录（${props.detail.decisions.length} 条）`),
    h(
      'div',
      { className: 'wp-fold-body' },
      h(
        'ul',
        { className: 'wp-activity' },
        props.detail.decisions.map((entry, index) =>
          h(
            'li',
            { key: index },
            h('span', { className: 'wp-activity-time' }, formatClock(entry.at)),
            h('span', { className: 'wp-activity-text' }, humanAction(entry.action)),
            entry.reason ? h('span', { className: 'wp-activity-reason' }, entry.reason) : null,
          ),
        ),
      ),
    ),
  )
}

/** 技术详情：所有原始字段都收在这里，首屏不出现；排查问题时才打开。 */
function TechDetails(props: { detail: PlanDetailView; t: TranslateFn }): any {
  const detail = props.detail
  return h(
    'details',
    { className: 'wp-section wp-fold wp-tech' },
    h('summary', null, props.t('tech')),
    h(
      'div',
      { className: 'wp-fold-body' },
      h(
        'div',
        { className: 'wp-kv-list' },
        h('span', null, `计划编号：${detail.planId}`),
        h('span', null, `原始状态：${detail.state}`),
        h('span', null, `环节数：${detail.nodes.length}`),
        h('span', null, `额度：${fmtTokens(detail.budget.maxTokens)} tokens`),
      ),
      h(
        'div',
        { className: 'wp-tech-nodes' },
        detail.nodes.map((node) =>
          h(
            'div',
            { key: node.id, className: 'wp-tech-line' },
            `${node.id} · ${node.kind} · ${node.state}${node.effort ? ` · ${node.effort}` : ''}${node.axis && node.axis !== 'none' ? ` · ${node.axis}` : ''}${node.expandPolicy ? ` · ${node.expandPolicy}` : ''}${node.readOnly ? ' · 只读' : ''}`,
          ),
        ),
      ),
      detail.decisions.length > 0
        ? h(
            'div',
            null,
            h('div', { className: 'wp-tech-sub' }, '操作记录（原始）'),
            h(
              'ul',
              { className: 'wp-tech-list' },
              detail.decisions.map((entry, index) =>
                h('li', { key: index }, `${formatClock(entry.at)} ${entry.action}${entry.nodeId ? ` · ${entry.nodeId}` : ''}：${entry.reason}`),
              ),
            ),
          )
        : null,
      h(
        'div',
        null,
        h('div', { className: 'wp-tech-sub' }, '过程记录'),
        detail.notes.length > 0
          ? h('ul', { className: 'wp-tech-list' }, detail.notes.map((note, index) => h('li', { key: index }, note)))
          : h('div', { className: 'wp-tech-line' }, '无'),
      ),
    ),
  )
}

/* ═══════════════════════ 二十、对话框与提示 ═══════════════════════ */

/**
 * 产出文件阅读器：桌面是宽弹层，手机是全屏可滚动阅读器（CSS 里 .wp-modal-wide 负责）。
 * 打开先显示“正在读取文件”，读到正文再显示；文件大时只给前 64KB 并明确提示。
 */
function ArtifactDialog(props: { planId: string; path: string; onClose: () => void }): any {
  const React = ReactImpl!
  const [state, setState] = React.useState<{ loading: boolean; text: string; error: string; truncated: boolean }>({
    loading: true,
    text: '',
    error: '',
    truncated: false,
  })
  const [copied, setCopied] = React.useState(false)

  React.useEffect(() => {
    let alive = true
    requestJson(artifactUrl(props.planId, props.path))
      .then((raw) => {
        if (!alive) return
        const record = isRecord(raw) ? raw : {}
        setState({
          loading: false,
          text: typeof record.text === 'string' ? record.text : '',
          error: '',
          truncated: record.truncated === true,
        })
      })
      .catch((caught) => {
        if (!alive) return
        const message = caught instanceof Error ? caught.message : '读取失败'
        setState({
          loading: false,
          text: '',
          truncated: false,
          // 老宿主没挂这个路由时返回 404：说清楚“重启后生效”，不假装文件丢了
          error: message.includes('404') ? '文件内容预览需要重启一次 DSH 后才会生效；上面的文件清单已经完整。' : message,
        })
      })
    return () => {
      alive = false
    }
  }, [props.planId, props.path])

  const copy = (): void => {
    try {
      void navigator.clipboard
        ?.writeText(state.text)
        .then(() => setCopied(true))
        .catch(() => setCopied(false))
    } catch {
      setCopied(false)
    }
  }

  return h(
    'div',
    { className: 'wp-modal-backdrop', role: 'presentation', onClick: props.onClose },
    h(
      'div',
      { className: 'wp-modal wp-modal-wide', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wp-artifact-title', onClick: (event: any) => event.stopPropagation() },
      h('h2', { className: 'wp-modal-title', id: 'wp-artifact-title' }, '文件内容'),
      h('div', { className: 'wp-artifact-path' }, props.path),
      state.loading
        ? h('div', { className: 'wp-artifact-loading' }, '正在读取文件…')
        : state.error
          ? h('div', { className: 'wp-error-text' }, state.error)
          : h('pre', { className: 'wp-artifact-pre' }, state.text || '（文件是空的）'),
      state.truncated ? h('div', { className: 'wp-artifact-note' }, '文件较大，这里只显示前 64KB。') : null,
      h(
        'div',
        { className: 'wp-modal-actions' },
        state.loading || state.error ? null : h(Button, { variant: 'outline', icon: 'copy', onClick: copy }, copied ? '已复制' : '复制内容'),
        h(Button, { variant: 'primary', onClick: props.onClose, autoFocus: true }, '关闭'),
      ),
    ),
  )
}

function HelpDialog(props: { t: TranslateFn; onClose: () => void }): any {
  return h(
    'div',
    { className: 'wp-modal-backdrop', role: 'presentation', onClick: props.onClose },
    h(
      'div',
      { className: 'wp-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wp-help-title', onClick: (event: any) => event.stopPropagation() },
      h('h2', { className: 'wp-modal-title', id: 'wp-help-title' }, props.t('helpTitle')),
      h(
        'ol',
        { className: 'wp-help-list' },
        h('li', null, h('strong', null, '先看最上面的大字。'), '它告诉你：完成了、正在做、卡住了，还是需要你回答。'),
        h('li', null, h('strong', null, '再看“你需要做什么”。'), '不需要你做事时，会明确写“不需要”；需要时只有一句话。'),
        h('li', null, h('strong', null, '只点那个最大的按钮。'), '它会随状态变化：开始、暂停、继续、重试、复制问题或查看结果。'),
        h('li', null, h('strong', null, '其他都是辅助。'), '进度、阶段、检查结果帮你了解细节；技术详情给排查问题用，正常不用看。'),
        h('li', null, h('strong', null, '想换界面风格？'), props.t('appearanceHelp')),
      ),
      h('div', { className: 'wp-modal-actions' }, h(Button, { variant: 'primary', onClick: props.onClose, autoFocus: true }, props.t('helpClose'))),
    ),
  )
}

function ConfirmDialog(props: { t: TranslateFn; onConfirm: () => void; onClose: () => void }): any {
  return h(
    'div',
    { className: 'wp-modal-backdrop', role: 'presentation', onClick: props.onClose },
    h(
      'div',
      { className: 'wp-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wp-confirm-title', onClick: (event: any) => event.stopPropagation() },
      h('h2', { className: 'wp-modal-title', id: 'wp-confirm-title' }, props.t('cancelTitle')),
      h('p', { className: 'wp-modal-body' }, props.t('cancelBody')),
      h(
        'div',
        { className: 'wp-modal-actions' },
        h(Button, { variant: 'outline', onClick: props.onClose, autoFocus: true }, props.t('keep')),
        h(Button, { variant: 'danger', onClick: props.onConfirm }, props.t('confirmCancel')),
      ),
    ),
  )
}

function BudgetDialog(props: { t: TranslateFn; current: number; onSave: (value: number) => void; onClose: () => void }): any {
  const React = ReactImpl!
  const [value, setValue] = React.useState<number>(props.current || 120_000)
  const invalid = !Number.isFinite(value) || value < MIN_BUDGET_TOKENS
  return h(
    'div',
    { className: 'wp-modal-backdrop', role: 'presentation', onClick: props.onClose },
    h(
      'div',
      { className: 'wp-modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wp-budget-title', onClick: (event: any) => event.stopPropagation() },
      h('h2', { className: 'wp-modal-title', id: 'wp-budget-title' }, props.t('budgetTitle')),
      h('p', { className: 'wp-modal-body' }, props.t('budgetBody')),
      h(
        'div',
        { className: 'wp-budget-presets' },
        BUDGET_PRESETS.map((preset) =>
          h(Button, { key: preset, variant: value === preset ? 'primary' : 'outline', onClick: () => setValue(preset) }, `${preset / 10_000} 万`),
        ),
      ),
      h(
        'label',
        { className: 'wp-budget-field' },
        h('span', null, '自定义额度'),
        h('input', {
          type: 'number',
          inputMode: 'numeric',
          min: MIN_BUDGET_TOKENS,
          step: 1000,
          value: String(value),
          onChange: (event: any) => setValue(Number(event.target.value)),
          'aria-invalid': invalid ? 'true' : undefined,
        }),
        h('span', { className: 'wp-budget-unit' }, 'tokens'),
      ),
      invalid ? h('div', { className: 'wp-field-error' }, props.t('budgetMin')) : null,
      h(
        'div',
        { className: 'wp-modal-actions' },
        h(Button, { variant: 'outline', onClick: props.onClose }, '先不改'),
        h(Button, { variant: 'primary', disabled: invalid, onClick: () => props.onSave(Math.floor(value)) }, props.t('save')),
      ),
    ),
  )
}

function Toast(props: { toast: DashboardToast | null }): any {
  if (!props.toast) return null
  return h(
    'div',
    {
      className: `wp-toast is-${props.toast.kind}`,
      role: props.toast.kind === 'err' ? 'alert' : 'status',
      'aria-live': props.toast.kind === 'err' ? 'assertive' : 'polite',
    },
    props.toast.text,
  )
}

/* ═══════════════════════ 二十一、主容器 ═══════════════════════ */

function Dashboard(props: { t: TranslateFn; onHome?: () => void }): any {
  const React = ReactImpl!
  const [appearance, switchAppearance] = useAppearance()
  const cute = appearance === APPEARANCE_CUTE

  const [rows, setRows] = React.useState<PlanRow[]>([])
  const [selected, setSelected] = React.useState<string | null>(null)
  const [detail, setDetail] = React.useState<PlanDetailView | null>(null)
  const [listError, setListError] = React.useState<string | null>(null)
  const [detailError, setDetailError] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [detailLoading, setDetailLoading] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [toast, setToast] = React.useState<DashboardToast | null>(null)
  const [confirming, setConfirming] = React.useState(false)
  const [budgetOpen, setBudgetOpen] = React.useState(false)
  const [helpOpen, setHelpOpen] = React.useState(false)
  const [artifactPath, setArtifactPath] = React.useState<string | null>(null)
  const [mobileView, setMobileView] = React.useState<MobileView>('list')
  const [lastFetched, setLastFetched] = React.useState(0)
  const [now, setNow] = React.useState(Date.now())

  const showToast = React.useCallback((kind: ToastKind, text: string) => {
    setToast({ kind, text })
    setTimeout(() => setToast(null), TOAST_MS)
  }, [])

  const copyText = React.useCallback(
    async (text: string, okText: string) => {
      try {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('no clipboard')
        await navigator.clipboard.writeText(text)
        showToast('ok', okText)
      } catch {
        showToast('err', '复制失败，请手动选择文字。')
      }
    },
    [showToast],
  )

  /** 列表刷新：保留用户当前选中的计划；没有选中时优先停在“还没结束”的那条。 */
  const loadList = React.useCallback(async () => {
    try {
      const raw = await requestJson(PLANS_ENDPOINT)
      const next = normalizeList(raw)
      setRows(next)
      setListError(null)
      setLastFetched(Date.now())
      setSelected((current) => {
        if (current && next.some((row) => row.planId === current)) return current
        const fallback = next.find((row) => row.state !== 'done' && row.state !== 'cancelled') ?? next[0]
        return fallback?.planId ?? null
      })
    } catch (caught) {
      setListError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setLoading(false)
    }
  }, [])

  const loadDetail = React.useCallback(async (planId: string) => {
    setDetailLoading(true)
    try {
      const raw = await requestJson(`${PLANS_ENDPOINT}?planId=${encodeURIComponent(planId)}`)
      setDetail(normalizeDetail(raw))
      setDetailError(null)
    } catch (caught) {
      setDetailError(caught instanceof Error ? caught.message : String(caught))
    } finally {
      setDetailLoading(false)
    }
  }, [])

  // 列表每 5 秒自动刷新；组件卸载必须清掉定时器，否则切走页面还在发请求
  React.useEffect(() => {
    void loadList()
    const timer = setInterval(() => {
      void loadList()
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [loadList])

  // 详情跟随选中项轮询：换计划时先清掉旧详情，避免把上一个计划的阶段显示到新计划名下
  React.useEffect(() => {
    if (!selected) {
      setDetail(null)
      return
    }
    void loadDetail(selected)
    const timer = setInterval(() => {
      void loadDetail(selected)
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [selected, loadDetail])

  // 相对时间自己走秒，不靠轮询
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_MS)
    return () => clearInterval(timer)
  }, [])

  const selectPlan = (planId: string): void => {
    setMobileView('detail')
    setConfirming(false)
    setBudgetOpen(false)
    setArtifactPath(null)
    if (planId === selected) return
    setSelected(planId)
    setDetail(null)
    setDetailError(null)
  }

  /** 所有控制动作的唯一出口：复制类动作只在前端处理，其余走 POST 再刷新。 */
  const perform = async (action: string, value?: number): Promise<void> => {
    if (!detail) return
    if (action === 'copy') {
      await copyText(detail.pendingQuestions.join('\n'), props.t('copied'))
      return
    }
    if (action === 'results') {
      // 不再靠页面滚动找结果：直接切到独立结果页，顶部栏返回永远可见
      setMobileView('results')
      return
    }
    setBusy(true)
    try {
      const result = await requestJson(controlUrl(detail.planId, action, value), { method: 'POST' })
      const note = isRecord(result) && typeof result.note === 'string' ? result.note.trim() : ''
      const neutral = note.includes('无需') || note.includes('不能') || note.includes('不需要')
      showToast(neutral ? 'info' : 'ok', note || props.t('actionOk'))
      await loadDetail(detail.planId)
      await loadList()
    } catch (caught) {
      const message = caught instanceof Error && caught.message && !/^HTTP \d+/.test(caught.message) ? caught.message : props.t('actionFail')
      showToast('err', message)
    } finally {
      setBusy(false)
    }
  }

  const cancelPlan = async (): Promise<void> => {
    setConfirming(false)
    await perform('cancel')
  }

  const saveBudget = async (value: number): Promise<void> => {
    setBudgetOpen(false)
    await perform('budget', value)
  }

  const visibleDetail = detail
  const showList = mobileView === 'list'
  const showDetail = mobileView === 'detail'
  const showResults = mobileView === 'results'
  const bottomPrimary = visibleDetail ? primaryActionOf(visibleDetail) : null
  const bottomCancel = Boolean(visibleDetail && !visibleDetail.legacy && visibleDetail.state !== 'done' && visibleDetail.state !== 'cancelled')

  // 顶部返回按“结果 → 详情 → 列表 → 对话”回退，三态在手机上始终有明确出口
  const backLabel = showResults ? '返回详情' : showDetail ? props.t('back') : '返回对话'
  const onBack = (): void => {
    if (showResults) setMobileView('detail')
    else if (showDetail) setMobileView('list')
    else props.onHome?.()
  }

  return h(
    'div',
    { className: 'wp-root', 'data-wp-theme': appearance },
    h(
      'header',
      { className: `wp-topbar ${mobileView === 'detail' ? 'has-detail' : ''}` },
      h(Button, { className: 'wp-topbar-back', variant: 'ghost', icon: 'back', onClick: onBack, ariaLabel: backLabel, title: backLabel }),
      h(
        'div',
        { className: 'wp-brand' },
        h('span', { className: 'wp-brand-mark' }, h(Icon, { name: cute ? 'heart' : 'list', size: 20 })),
        h('div', null, h('div', { className: 'wp-brand-title' }, props.t('title')), h('p', { className: 'wp-brand-sub' }, props.t('subtitle'))),
      ),
      h(
        'div',
        { className: 'wp-topbar-actions' },
        h('span', { className: 'wp-auto' }, h('span', { className: 'wp-auto-dot' }), props.t('auto')),
        h(AppearanceToggle, { appearance, onToggle: switchAppearance, t: props.t }),
        h(
          Button,
          { variant: 'ghost', className: 'wp-help-btn', onClick: () => setHelpOpen(true), ariaLabel: props.t('help') },
          h('span', { className: 'wp-help-icon', 'aria-hidden': 'true' }, h(Icon, { name: 'help', size: 17 })),
          h('span', { className: 'wp-btn-label' }, props.t('help')),
        ),
        h(
          Button,
          {
            variant: 'outline',
            icon: 'refresh',
            className: 'wp-refresh-btn',
            onClick: () => {
              void loadList()
              if (selected) void loadDetail(selected)
            },
          },
          h('span', { className: 'wp-btn-label' }, props.t('refresh')),
        ),
      ),
    ),
    h(
      'div',
      { className: 'wp-home-hint' },
      h(
        'div',
        { className: 'wp-home-hint-text' },
        h('strong', null, '要发新任务？'),
        h('span', null, '回到对话最下面的输入框发送；这里只看进度和结果。'),
      ),
      props.onHome ? h(Button, { variant: 'outline', icon: 'back', className: 'wp-home-btn', onClick: props.onHome }, '回到对话') : null,
    ),
    listError && rows.length > 0
      ? h('div', { className: 'wp-stale', role: 'alert' }, `${props.t('failedBody')}（${lastFetched ? `上次 ${formatClock(lastFetched)}` : '从未成功'}）`)
      : null,
    h(
      'div',
      { className: `wp-layout ${rows.length === 0 ? 'is-single' : ''}` },
      h(
        'aside',
        { className: `wp-list-pane ${showList ? 'is-mobile-visible' : ''} ${showDetail || showResults ? 'is-mobile-hidden' : ''}` },
        loading && rows.length === 0
          ? h(LoadingSkeleton)
          : rows.length === 0
            ? listError
              ? h(ErrorState, { message: listError, onRetry: () => { void loadList() }, t: props.t })
              : h(EmptyState, { t: props.t })
            : h(PlanList, { rows, selected, onSelect: selectPlan, t: props.t, now }),
      ),
      rows.length === 0
        ? null
        : h(
            'main',
            { className: `wp-detail-pane ${showDetail || showResults ? 'is-mobile-visible' : ''} ${showList ? 'is-mobile-hidden' : ''}` },
            shouldShowDetailSkeleton(detailLoading, visibleDetail, detailError, rows.length)
              ? h(LoadingSkeleton)
              : detailError && !visibleDetail
                ? h(ErrorState, { message: detailError, onRetry: () => selected && loadDetail(selected), t: props.t })
                : !visibleDetail
                  ? h('div', { className: 'wp-empty-slim' }, props.t('noDetail'))
                  : showResults
                    ? h(
                        'div',
                        { className: 'wp-result-screen' },
                        h(
                          'div',
                          { className: 'wp-section-head' },
                          h('h2', { className: 'wp-section-title' }, '查看结果'),
                          h('span', { className: 'wp-section-sub' }, '全部结果都在这里，点文件可看正文'),
                        ),
                        h(ResultsSection, {
                          detail: visibleDetail,
                          t: props.t,
                          onCopy: (text: string) => { void copyText(text, '路径已复制') },
                          onOpenArtifact: (path: string) => setArtifactPath(path),
                          onBack: () => setMobileView('detail'),
                          backLabel: '返回详情',
                        }),
                      )
                    : h(
                        'div',
                        null,
                        h(HeroCard, {
                          detail: visibleDetail,
                          t: props.t,
                          onAction: (action: string) => { void perform(action) },
                          busy,
                          onCancel: () => setConfirming(true),
                        }),
                        visibleDetail.state === 'done' || visibleDetail.nodes.some((node) => (node.report?.artifacts ?? []).length > 0)
                          ? h(ResultsSection, {
                              detail: visibleDetail,
                              t: props.t,
                              onCopy: (text: string) => { void copyText(text, '路径已复制') },
                              onOpenArtifact: (path: string) => setArtifactPath(path),
                              onBack: () => setMobileView('results'),
                              backLabel: '查看完整结果',
                            })
                          : null,
                        detailError ? h('div', { className: 'wp-stale', role: 'alert' }, props.t('loadFailed')) : null,
                        h(StepsSection, { detail: visibleDetail, t: props.t }),
                        h(UsageDetails, { detail: visibleDetail, t: props.t, onBudget: () => setBudgetOpen(true) }),
                        h(ActivityDetails, { detail: visibleDetail, t: props.t }),
                        h(TechDetails, { detail: visibleDetail, t: props.t }),
                        h('div', { className: 'wp-footer' }, `${props.t('refreshHint')} · ${lastFetched ? `最后更新 ${formatClock(lastFetched)}` : ''}`),
                      ),
          ),
    ),
    // 手机底部操作条：主按钮在拇指够得到的位置，和首屏里的主按钮是同一个动作
    visibleDetail && showDetail && (bottomPrimary || bottomCancel)
      ? h(
          'div',
          { className: 'wp-bottom-bar' },
          bottomPrimary
            ? h(
                Button,
                {
                  variant: 'primary',
                  primary: true,
                  busy,
                  disabled: busy,
                  onClick: () => {
                    void perform(bottomPrimary.action)
                  },
                },
                bottomPrimary.label,
              )
            : null,
          bottomCancel ? h(Button, { variant: 'danger-ghost', onClick: () => setConfirming(true) }, props.t('cancel')) : null,
        )
      : null,
    helpOpen ? h(HelpDialog, { t: props.t, onClose: () => setHelpOpen(false) }) : null,
    artifactPath && visibleDetail ? h(ArtifactDialog, { planId: visibleDetail.planId, path: artifactPath, onClose: () => setArtifactPath(null) }) : null,
    confirming ? h(ConfirmDialog, { t: props.t, onConfirm: () => { void cancelPlan() }, onClose: () => setConfirming(false) }) : null,
    budgetOpen && visibleDetail
      ? h(BudgetDialog, {
          t: props.t,
          current: visibleDetail.budget.maxTokens ?? 120_000,
          onSave: (value: number) => { void saveBudget(value) },
          onClose: () => setBudgetOpen(false),
        })
      : null,
    h(Toast, { toast }),
  )
}

/* ═══════════════════════ 二十二、样式 ═══════════════════════ */

const STYLE_TEXT = `
.wp-root { --wp-bg: var(--dsw-alias-bg-base, #f6f7f9); --wp-surface: var(--dsw-alias-bg-layer-1, #ffffff); --wp-surface-2: var(--dsw-alias-bg-layer-2, #f1f4f8); --wp-text: var(--dsw-alias-label-primary, #17212b); --wp-text-2: var(--dsw-alias-label-secondary, #4f5f70); --wp-text-3: var(--dsw-alias-label-secondary, #64748b); --wp-border: var(--dsw-alias-border-l2, #e2e6ec); --wp-border-strong: var(--dsw-alias-border-l3, #cfd6df); --wp-accent: var(--dsw-alias-state-business-primary, #2f6fed); --wp-primary: var(--dsw-alias-button-primary-fill, #0f1115); --wp-on-primary: var(--dsw-alias-label-primary-foreground, #ffffff); --wp-accent-weak: var(--dsw-alias-state-business-tertiary, #eaf1ff); --wp-ok: var(--dsw-alias-state-success-primary, #0f6b47); --wp-ok-weak: var(--dsw-alias-state-success-tertiary, #e8f6ef); --wp-warn: var(--dsw-alias-state-warn-primary, #8a4b00); --wp-warn-weak: var(--dsw-alias-state-warn-tertiary, #fff4df); --wp-bad: var(--dsw-alias-state-error-primary, #b3261e); --wp-bad-weak: var(--dsw-static-red-100, #fdecea); --wp-idle: var(--dsw-alias-label-tertiary, #6f5bd3); --wp-idle-weak: var(--dsw-alias-bg-layer-2, #f0edff); --wp-skip: var(--dsw-alias-label-caption, #8794a4); --wp-skip-weak: var(--dsw-alias-bg-layer-2, #f1f3f6); --wp-radius: 14px; --wp-font: var(--dsw-font-family-text, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif); --wp-code: var(--dsw-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); }
body[data-ds-dark-theme] .wp-root { --wp-bg: var(--dsw-alias-bg-base, #0f141b); --wp-surface: var(--dsw-alias-bg-layer-1, #171e27); --wp-surface-2: var(--dsw-alias-bg-layer-2, #1d2732); --wp-text: var(--dsw-alias-label-primary, #eef3f8); --wp-text-2: var(--dsw-alias-label-secondary, #a8b5c3); --wp-text-3: var(--dsw-alias-label-secondary, #a8b5c3); --wp-border: var(--dsw-alias-border-l2, #2a3745); --wp-border-strong: var(--dsw-alias-border-l3, #3a4a5b); --wp-accent: var(--dsw-alias-state-business-primary, #7aa2ff); --wp-primary: var(--dsw-alias-button-primary-fill, #f9fafb); --wp-on-primary: var(--dsw-alias-label-primary-foreground, #0f1115); --wp-accent-weak: var(--dsw-alias-state-business-tertiary, #1d2b45); --wp-ok: var(--dsw-alias-state-success-primary, #46d39a); --wp-ok-weak: var(--dsw-alias-state-success-tertiary, #13291f); --wp-warn: var(--dsw-alias-state-warn-primary, #ffb454); --wp-warn-weak: var(--dsw-alias-state-warn-tertiary, #2b2113); --wp-bad: var(--dsw-alias-state-error-primary, #ff7a6e); --wp-bad-weak: var(--dsw-static-red-900, #2d1a19); --wp-idle: var(--dsw-alias-label-tertiary, #b3a6ff); --wp-idle-weak: var(--dsw-alias-bg-layer-3, #25213a); --wp-skip: var(--dsw-alias-label-caption, #8492a2); --wp-skip-weak: var(--dsw-alias-bg-layer-2, #202a35); }
/* 深色/浅色只认宿主 theme 服务写在 body 上的 data-ds-dark-theme（切主题时实时更新）。
   不再使用裸 prefers-color-scheme：用户明确选“浅色”但系统是深色时，媒体查询会把页面错染成深色。 */
.wp-root[data-wp-theme="cute"] {
  --wp-bg: #fff5fb; --wp-surface: #fffcfd; --wp-surface-2: #fff0f7;
  --wp-text: #3b2438; --wp-text-2: #674c63; --wp-text-3: #7c5f79;
  --wp-border: #f6cfe1; --wp-border-strong: #edaac9;
  --wp-accent: #b83278; --wp-primary: linear-gradient(135deg, #ffa5cd 0%, #ffb9a8 46%, #d6b2ff 100%);
  --wp-on-primary: #361024; --wp-accent-weak: #ffe5f2;
  --wp-ok: #147a52; --wp-ok-weak: #e1fbee; --wp-ok-soft: #6fd3a5;
  --wp-warn: #9a5a00; --wp-warn-weak: #fff2d9; --wp-warn-soft: #ffcf8a;
  --wp-doing: #f0a04b; --wp-doing-soft: #ffd8a6;
  --wp-bad: #b92f4d; --wp-bad-weak: #ffe3e9; --wp-bad-soft: #ff9cae;
  --wp-idle: #6f46bd; --wp-idle-weak: #f2e8ff;
  --wp-skip: #77616f; --wp-skip-weak: #f6eef4; --wp-skip-soft: #c9b6c6;
  --wp-radius: 22px;
  --wp-font: ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --wp-cute-glow: rgba(230, 105, 170, .18); --wp-cute-glow-2: rgba(148, 115, 235, .15);
  --wp-cute-shadow: 0 16px 34px rgba(214, 111, 164, .16), 0 3px 10px rgba(214, 111, 164, .10);
  --wp-cute-soft-shadow: 0 6px 18px rgba(214, 111, 164, .13);
  --wp-cute-primary-shadow: 0 6px 18px rgba(226, 100, 170, .32);
  --wp-cute-highlight: inset 0 1px 0 rgba(255, 255, 255, .65);
  --wp-cute-sheen: linear-gradient(150deg, #fffdfd 0%, #fff4fa 52%, #f8f0ff 100%);
  --wp-cute-backdrop: rgba(58, 22, 43, .34);
}
body[data-ds-dark-theme] .wp-root[data-wp-theme="cute"] {
  --wp-bg: #17111e; --wp-surface: #241a2d; --wp-surface-2: #2e2139;
  --wp-text: #fdf0f8; --wp-text-2: #d7bed2; --wp-text-3: #b49cb1;
  --wp-border: #493350; --wp-border-strong: #6c4a74;
  --wp-accent: #ff9ccf; --wp-primary: linear-gradient(135deg, #ffa5cd 0%, #dcb0ff 55%, #b4bdff 100%);
  --wp-on-primary: #2c0d1f; --wp-accent-weak: #34213f;
  --wp-ok: #6fe3b0; --wp-ok-weak: #17382c; --wp-ok-soft: #2f9f74;
  --wp-warn: #ffcb7d; --wp-warn-weak: #382b1b; --wp-warn-soft: #a9762a;
  --wp-doing: #f6b26b; --wp-doing-soft: #9a642d;
  --wp-bad: #ff9aae; --wp-bad-weak: #3b1e28; --wp-bad-soft: #a14a5f;
  --wp-idle: #cbb6ff; --wp-idle-weak: #2b2342;
  --wp-skip: #b6a1b4; --wp-skip-weak: #2a2029; --wp-skip-soft: #5a4857;
  --wp-cute-glow: rgba(255, 143, 201, .15); --wp-cute-glow-2: rgba(165, 143, 255, .13);
  --wp-cute-shadow: 0 18px 40px rgba(0, 0, 0, .38), 0 2px 0 rgba(255, 255, 255, .03) inset;
  --wp-cute-soft-shadow: 0 8px 22px rgba(0, 0, 0, .28);
  --wp-cute-primary-shadow: 0 6px 20px rgba(255, 150, 205, .24);
  --wp-cute-highlight: inset 0 1px 0 rgba(255, 255, 255, .06);
  --wp-cute-sheen: linear-gradient(150deg, #251a2e 0%, #2b1d35 52%, #211a33 100%);
  --wp-cute-backdrop: rgba(5, 2, 9, .62);
}
.wp-root, .wp-root * { box-sizing: border-box; }
.wp-root { height: 100%; max-height: 100%; min-height: 0; overflow-y: auto; overscroll-behavior: contain; -webkit-overflow-scrolling: touch; max-width: 1180px; margin: 0 auto; padding: 20px 22px 40px; color: var(--wp-text); background: var(--wp-bg); font-family: var(--wp-font); font-size: max(15px, var(--dsh-content-font-size, 14px)); line-height: 1.6; -webkit-font-smoothing: antialiased; }
.wp-root button { font: inherit; }
.wp-root h1, .wp-root h2, .wp-root h3, .wp-root p { margin: 0; }
.wp-root :focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--wp-accent)); outline-offset: 2px; border-radius: 6px; }
.wp-topbar { position: sticky; top: 0; z-index: 20; display: flex; align-items: center; gap: 16px; justify-content: space-between; padding: 12px 0 14px; background: var(--wp-bg); border-bottom: 1px solid var(--wp-border); }
.wp-topbar-back { display: none; }
.wp-brand { display: flex; align-items: center; gap: 11px; min-width: 0; }
.wp-brand-mark { width: 36px; height: 36px; border-radius: 11px; display: inline-flex; align-items: center; justify-content: center; background: var(--wp-primary); color: var(--wp-on-primary); flex: none; }
.wp-brand-title { font-size: 19px; font-weight: 700; letter-spacing: .01em; }
.wp-brand-sub { font-size: 13px; color: var(--wp-text-3); margin-top: 1px; }
.wp-topbar-actions { display: flex; align-items: center; gap: 10px; flex: none; }
.wp-auto { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--wp-text-3); }
.wp-auto-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--wp-ok); box-shadow: 0 0 0 3px var(--wp-ok-weak); }
.wp-btn { min-height: 44px; display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 8px 13px; border-radius: 10px; border: 1px solid transparent; background: transparent; color: var(--wp-text); font-size: 14px; font-weight: 550; cursor: pointer; transition: background .18s ease, border-color .18s ease, color .18s ease, transform .18s ease; white-space: nowrap; }
.wp-btn:hover { background: var(--wp-surface-2); }
.wp-btn:active { transform: translateY(1px); }
.wp-btn:disabled { opacity: .5; cursor: not-allowed; transform: none; }
.wp-btn svg { flex: none; }
.wp-btn-outline { border-color: var(--wp-border-strong); background: var(--wp-surface); }
.wp-btn-outline:hover { border-color: var(--wp-accent); background: var(--wp-accent-weak); }
.wp-btn-primary { background: var(--wp-primary); color: var(--wp-on-primary); box-shadow: 0 1px 2px rgba(0,0,0,.08); }
.wp-btn-primary:hover { opacity: .9; background: var(--wp-primary); }
.wp-btn-danger { background: var(--wp-bad); color: var(--wp-on-primary); }
.wp-btn-danger-ghost { color: var(--wp-bad); border-color: var(--wp-bad); }
.wp-btn-danger-ghost:hover { background: var(--wp-bad-weak); }
.wp-btn-ghost { color: var(--wp-text-2); }
.wp-layout { display: grid; grid-template-columns: 294px minmax(0, 1fr); gap: 24px; align-items: start; padding-top: 18px; }
.wp-layout.is-single { display: block; }
.wp-layout.is-single .wp-list-pane { position: static; max-height: none; }
.wp-list-pane { position: sticky; top: 74px; max-height: calc(100vh - 96px); overflow: auto; padding-right: 2px; }
.wp-home-hint { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 0 0 12px; padding: 10px 12px; border: 1px solid var(--wp-accent-weak); border-radius: 12px; background: var(--wp-accent-weak); }
.wp-home-hint-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 12px; color: var(--wp-text-2); line-height: 1.45; }
.wp-home-hint-text strong { color: var(--wp-text); font-size: 13px; }
.wp-home-btn { flex: none; }
.wp-list-head { display: flex; align-items: baseline; justify-content: space-between; padding: 0 4px 8px; }
.wp-list-title { font-size: 14px; font-weight: 650; color: var(--wp-text-2); letter-spacing: .04em; }
.wp-list-count { font-size: 12px; color: var(--wp-text-3); }
.wp-list-group { font-size: 12px; color: var(--wp-text-3); padding: 14px 4px 7px; letter-spacing: .03em; }
.wp-plan-row { display: block; width: 100%; text-align: left; padding: 11px 12px; border: 1px solid transparent; border-radius: 12px; background: transparent; color: var(--wp-text); cursor: pointer; margin-bottom: 4px; }
.wp-plan-row:hover { background: var(--wp-surface-2); }
.wp-plan-row.is-active { background: var(--wp-surface); border-color: var(--wp-accent); box-shadow: 0 0 0 1px var(--wp-accent) inset; }
.wp-plan-row-top { display: flex; align-items: center; gap: 7px; font-size: 12px; color: var(--wp-text-3); }
.wp-plan-row-state { font-weight: 600; color: var(--wp-text-2); }
.wp-plan-row-time { margin-left: auto; font-size: 12px; white-space: nowrap; }
.wp-plan-row-title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; font-size: 14px; font-weight: 600; line-height: 1.45; margin: 5px 0 7px; overflow-wrap: anywhere; }
.wp-plan-row-meta { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--wp-text-3); }
.wp-mini-bar { flex: 1; height: 5px; border-radius: 99px; background: var(--wp-border); overflow: hidden; }
.wp-mini-bar-fill { display: block; height: 100%; background: var(--wp-accent); border-radius: 99px; }
.wp-current { background: var(--wp-accent-weak); color: var(--wp-text); }
.wp-tag { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; background: var(--wp-surface-2); color: var(--wp-text-3); font-size: 12px; font-weight: 600; }
.wp-list-ended { margin-top: 6px; }
.wp-list-ended > summary { padding: 8px 4px; font-size: 12px; color: var(--wp-text-3); cursor: pointer; list-style: none; }
.wp-list-ended > summary::-webkit-details-marker { display: none; }
.wp-list-empty { padding: 14px 4px; color: var(--wp-text-3); font-size: 13px; }
.wp-detail-pane { min-width: 0; }
.wp-hero { background: var(--wp-surface); border: 1px solid var(--wp-border); border-left: 4px solid var(--wp-border-strong); border-radius: var(--wp-radius); padding: 20px 22px 18px; box-shadow: 0 1px 2px rgba(0,0,0,.03); }
.wp-hero.tone-ok { border-left-color: var(--wp-ok); }
.wp-hero.tone-busy { border-left-color: var(--wp-warn); }
.wp-hero.tone-warn { border-left-color: var(--wp-warn); }
.wp-hero.tone-bad { border-left-color: var(--wp-bad); }
.wp-hero.tone-skip { border-left-color: var(--wp-skip); }
.wp-hero.tone-idle { border-left-color: var(--wp-idle); }
.wp-hero.tone-accent { border-left-color: var(--wp-accent); }
.wp-hero-eyebrow { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 650; color: var(--wp-text-3); letter-spacing: .04em; }
.wp-hero-lead { display: flex; align-items: flex-start; gap: 12px; }
.wp-hero-lead-main { min-width: 0; flex: 1; }
.wp-state-orb { width: 42px; height: 42px; border-radius: 13px; display: inline-flex; align-items: center; justify-content: center; flex: none; background: var(--wp-surface-2); color: var(--wp-text-2); margin-top: 2px; }
.wp-state-orb.tone-ok { background: var(--wp-ok-weak); color: var(--wp-ok); }
.wp-state-orb.tone-busy, .wp-state-orb.tone-warn { background: var(--wp-warn-weak); color: var(--wp-warn); }
.wp-state-orb.tone-bad { background: var(--wp-bad-weak); color: var(--wp-bad); }
.wp-state-orb.tone-idle, .wp-state-orb.tone-skip { background: var(--wp-idle-weak); color: var(--wp-idle); }
.wp-state-orb.tone-accent { background: var(--wp-accent-weak); color: var(--wp-accent); }
.wp-hero-title-wrap { margin: 8px 0 7px; }
.wp-hero-title { font-size: 22px; font-weight: 700; line-height: 1.42; overflow-wrap: anywhere; }
.wp-hero-title.is-clamped { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.wp-link-btn { appearance: none; border: 0; background: none; padding: 2px 0; color: var(--dsw-alias-label-primary-bluish, var(--wp-accent)); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
.wp-hero-hint { font-size: 14px; color: var(--wp-text-2); line-height: 1.6; }
.wp-hero-meta { display: flex; flex-wrap: wrap; gap: 14px; margin-top: 9px; font-size: 12px; color: var(--wp-text-3); }
.wp-hero-eyebrow .wp-pill { font-size: 13px; padding: 4px 10px; }
.wp-pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px; border: 1px solid transparent; background: var(--wp-surface-2); color: var(--wp-text-2); font-size: 12px; font-weight: 650; }
.wp-pill-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.wp-pill.tone-ok { background: var(--wp-ok-weak); color: var(--wp-text); }
.wp-pill.tone-ok .wp-pill-dot { background: var(--wp-ok); }
.wp-pill.tone-busy { background: var(--wp-warn-weak); color: var(--wp-text); }
.wp-pill.tone-busy .wp-pill-dot { background: var(--wp-warn); }
.wp-pill.tone-warn { background: var(--wp-warn-weak); color: var(--wp-text); }
.wp-pill.tone-warn .wp-pill-dot { background: var(--wp-warn); }
.wp-pill.tone-bad { background: var(--wp-bad-weak); color: var(--wp-text); }
.wp-pill.tone-bad .wp-pill-dot { background: var(--wp-bad); }
.wp-pill.tone-idle { background: var(--wp-idle-weak); color: var(--wp-text); }
.wp-pill.tone-idle .wp-pill-dot { background: var(--wp-idle); }
.wp-pill.tone-skip { background: var(--wp-skip-weak); color: var(--wp-text); }
.wp-pill.tone-skip .wp-pill-dot { background: var(--wp-skip); }
.wp-pill.tone-accent { background: var(--wp-accent-weak); color: var(--wp-text); }
.wp-pill.tone-accent .wp-pill-dot { background: var(--wp-accent); }
.wp-dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; background: var(--wp-border-strong); flex: none; }
.wp-dot.tone-ok { background: var(--wp-ok); }
.wp-dot.tone-busy, .wp-dot.tone-warn { background: var(--wp-warn); }
.wp-dot.tone-bad { background: var(--wp-bad); }
.wp-dot.tone-idle { background: var(--wp-idle); }
.wp-dot.tone-skip { background: var(--wp-skip); }
.wp-dot.tone-accent { background: var(--wp-accent); }
.wp-confirmed { margin: 12px 0 0; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--wp-ok) 26%, transparent); border-radius: 12px; background: var(--wp-ok-weak); }
.wp-confirmed-title { display: flex; align-items: center; gap: 6px; color: var(--wp-ok); font-size: 12px; font-weight: 700; margin-bottom: 4px; }
.wp-confirmed-item { color: var(--wp-text-2); font-size: 12px; line-height: 1.55; padding-left: 21px; text-indent: -12px; }
.wp-progress-head { display: flex; align-items: baseline; gap: 8px; margin-top: 18px; }
.wp-progress-label { font-size: 13px; color: var(--wp-text-3); }
.wp-progress-value { font-size: 15px; font-weight: 700; }
.wp-progress-percent { margin-left: auto; font-size: 20px; font-weight: 700; color: var(--wp-accent); font-variant-numeric: tabular-nums; }
.wp-progress { display: flex; height: 10px; border-radius: 99px; overflow: hidden; background: var(--wp-border); margin-top: 7px; gap: 2px; }
.wp-progress-part { display: block; height: 100%; min-width: 2px; }
.wp-progress-part.is-done { background: var(--wp-ok); }
.wp-progress-part.is-doing { background: var(--wp-warn); }
.wp-progress-part.is-blocked { background: var(--wp-bad); }
.wp-progress-part.is-skipped { background: var(--wp-skip); }
.wp-progress-part.is-pending { background: var(--wp-border-strong); }
.wp-stats { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
.wp-stat { display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border-radius: 999px; background: var(--wp-surface-2); color: var(--wp-text-2); font-size: 12px; }
.wp-stat-icon { display: inline-flex; color: var(--wp-text-3); }
.wp-stat-value { font-weight: 700; color: var(--wp-text); }
.wp-stat.tone-ok .wp-stat-icon { color: var(--wp-ok); }
.wp-stat.tone-bad .wp-stat-icon { color: var(--wp-bad); }
.wp-stat.tone-busy .wp-stat-icon { color: var(--wp-warn); }
.wp-hero-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 18px; }
.wp-hero-cell { background: var(--wp-surface-2); border-radius: 12px; padding: 11px 13px; min-width: 0; }
.wp-cell-title { font-size: 12px; font-weight: 650; color: var(--wp-text-3); margin-bottom: 4px; }
.wp-cell-text { font-size: 14px; color: var(--wp-text); line-height: 1.55; overflow-wrap: anywhere; }
.wp-callout { border-radius: 12px; padding: 12px 14px; margin-top: 14px; border: 1px solid var(--wp-border); background: var(--wp-surface-2); }
.wp-callout.tone-warn { background: var(--wp-warn-weak); border-color: var(--wp-warn); }
.wp-callout.tone-bad { background: var(--wp-bad-weak); border-color: var(--wp-bad); }
.wp-callout.tone-idle { background: var(--wp-skip-weak); border-color: var(--wp-border); }
.wp-callout-title { display: flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 700; color: var(--wp-text); }
.wp-callout-text { font-size: 14px; margin-top: 5px; line-height: 1.55; }
.wp-callout-hint { font-size: 12px; color: var(--wp-text-3); margin-top: 6px; }
.wp-callout-actions { margin-top: 8px; }
.wp-questions { margin: 7px 0 0; padding-left: 18px; font-size: 14px; line-height: 1.6; }
.wp-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 16px; }
.wp-action-help { font-size: 12px; color: var(--wp-text-3); }
.wp-actions-spacer { flex: 1; }
.wp-section { margin-top: 22px; }
.wp-section-head { display: flex; align-items: baseline; justify-content: space-between; margin-bottom: 8px; }
.wp-section-title { font-size: 15px; font-weight: 700; }
.wp-section-sub { font-size: 12px; color: var(--wp-text-3); }
.wp-stage { border: 1px solid var(--wp-border); border-radius: 13px; background: var(--wp-surface); margin-bottom: 9px; overflow: hidden; }
.wp-stage-summary { display: flex; align-items: center; gap: 10px; padding: 12px 14px; cursor: pointer; list-style: none; }
.wp-stage-summary::-webkit-details-marker { display: none; }
.wp-stage-index { width: 26px; height: 26px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; background: var(--wp-surface-2); color: var(--wp-text-2); font-size: 12px; font-weight: 700; flex: none; }
.wp-stage-main { min-width: 0; flex: 1; }
.wp-stage-title { display: block; font-size: 14px; font-weight: 650; overflow-wrap: anywhere; }
.wp-stage-meta { display: block; font-size: 12px; color: var(--wp-text-3); margin-top: 1px; }
.wp-stage-chevron { color: var(--wp-text-3); transition: transform .2s ease; }
.wp-stage[open] .wp-stage-chevron { transform: rotate(90deg); }
.wp-stage-body { padding: 0 14px 14px; border-top: 1px solid var(--wp-border); padding-top: 12px; }
.wp-stage-goal { font-size: 13px; color: var(--wp-text-2); margin-bottom: 8px; line-height: 1.55; }
.wp-lanes { display: flex; flex-direction: column; gap: 7px; }
.wp-step { border: 1px solid var(--wp-border); border-left: 3px solid var(--wp-border-strong); border-radius: 11px; padding: 10px 12px; background: var(--wp-surface-2); }
.wp-step.tone-ok { border-left-color: var(--wp-ok); }
.wp-step.tone-busy, .wp-step.tone-warn { border-left-color: var(--wp-warn); }
.wp-step.tone-bad { border-left-color: var(--wp-bad); }
.wp-step.tone-idle { border-left-color: var(--wp-idle); }
.wp-step.tone-skip { border-left-color: var(--wp-skip); }
.wp-step.tone-accent { border-left-color: var(--wp-accent); }
.wp-step-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wp-step-state { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; font-weight: 650; color: var(--wp-text-2); }
.wp-step-state-icon { display: inline-flex; color: var(--wp-text-3); }
.wp-step-state-icon.tone-ok { color: var(--wp-ok); }
.wp-step-state-icon.tone-bad { color: var(--wp-bad); }
.wp-step-state-icon.tone-busy, .wp-step-state-icon.tone-warn { color: var(--wp-warn); }
.wp-step-state-icon.tone-idle { color: var(--wp-idle); }
.wp-step-attempts { margin-left: auto; color: var(--wp-warn); font-size: 11px; font-weight: 650; white-space: nowrap; }
.wp-step-title { font-size: 13px; font-weight: 650; overflow-wrap: anywhere; }
.wp-step-summary { font-size: 13px; color: var(--wp-text-2); margin-top: 5px; line-height: 1.55; overflow-wrap: anywhere; }
.wp-step-meta { font-size: 12px; color: var(--wp-text-3); margin-top: 4px; }
.wp-step-fail { font-size: 12px; color: var(--wp-bad); margin-top: 6px; line-height: 1.5; }
.wp-evidence { margin-top: 7px; font-size: 12px; }
.wp-evidence-empty { display: flex; align-items: center; gap: 5px; margin-top: 7px; font-size: 12px; color: var(--wp-text-3); }
.wp-results { border: 1px solid var(--wp-border); border-radius: var(--wp-radius); background: var(--wp-surface); padding: 14px; scroll-margin-top: 92px; }
.wp-result-list { display: flex; flex-direction: column; gap: 8px; }
.wp-result-item { background: var(--wp-surface-2); border-radius: 10px; padding: 9px 11px; }
.wp-result-title { font-size: 13px; font-weight: 650; }
.wp-result-summary { font-size: 13px; color: var(--wp-text-2); margin-top: 2px; }
.wp-result-missing { font-size: 12px; color: var(--wp-bad); margin-top: 4px; line-height: 1.5; }
.wp-result-files { margin-top: 10px; }
#wp-results, #wp-steps { scroll-margin-top: 92px; }
.wp-result-files-title { font-size: 12px; color: var(--wp-text-3); margin-bottom: 4px; }
.wp-result-file { display: flex; align-items: center; gap: 8px; padding: 5px 0; border-top: 1px solid var(--wp-border); }
.wp-result-file-main { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; }
.wp-result-file-actions { display: flex; align-items: center; gap: 4px; flex: none; }
.wp-result-path { flex: 1; min-width: 0; font-family: var(--wp-code); font-size: 12px; color: var(--wp-text-2); overflow-wrap: anywhere; }
.wp-result-bytes { font-size: 11px; color: var(--wp-text-3); white-space: nowrap; }
.wp-result-file .wp-btn { min-height: 30px; padding: 4px 8px; font-size: 12px; }
.wp-result-screen { min-width: 0; }
.wp-result-end { display: flex; align-items: center; gap: 10px; justify-content: space-between; flex-wrap: wrap; margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--wp-border); color: var(--wp-text-3); font-size: 12px; }
.wp-results-guide { font-size: 13px; color: var(--wp-text-2); line-height: 1.55; margin: 9px 0 2px; }
.wp-result-evidence { margin-top: 7px; font-size: 12px; }
.wp-result-evidence > summary { cursor: pointer; color: var(--wp-text-3); min-height: 30px; display: flex; align-items: center; gap: 4px; }
.wp-result-evidence > summary svg, .wp-evidence > summary svg { transition: transform .18s ease; }
.wp-result-evidence[open] > summary svg, .wp-evidence[open] > summary svg { transform: rotate(90deg); }
.wp-result-facts { display: grid; grid-template-columns: minmax(80px, 0.35fr) minmax(0, 1fr); gap: 4px 10px; margin-top: 7px; padding: 8px 10px; border-radius: 8px; background: var(--wp-surface); border: 1px solid var(--wp-border); }
.wp-result-fact { display: contents; }
.wp-result-fact-key { color: var(--wp-text-3); font-family: var(--wp-code); font-size: 11px; overflow-wrap: anywhere; }
.wp-result-fact-value { color: var(--wp-text-2); overflow-wrap: anywhere; }
.wp-result-commands { margin-top: 8px; }
.wp-artifact-path { font-family: var(--wp-code); font-size: 12px; color: var(--wp-text-2); margin-top: 5px; overflow-wrap: anywhere; }
.wp-artifact-loading { padding: 18px 0; color: var(--wp-text-3); font-size: 13px; }
.wp-artifact-pre { margin-top: 10px; max-height: 55vh; overflow: auto; padding: 12px; border-radius: 10px; background: var(--wp-surface-2); border: 1px solid var(--wp-border); color: var(--wp-text); font-family: var(--wp-code); font-size: 12px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.wp-artifact-note { font-size: 12px; color: var(--wp-warn); margin-top: 6px; }
.wp-modal-wide { width: min(760px, 100%); }
.wp-evidence > summary { display: flex; align-items: center; gap: 5px; color: var(--wp-text-3); cursor: pointer; list-style: none; min-height: 28px; }
.wp-evidence > summary::-webkit-details-marker { display: none; }
.wp-checks { margin-top: 6px; display: flex; flex-direction: column; gap: 5px; }
.wp-check { display: flex; gap: 7px; padding: 6px 8px; border-radius: 8px; background: var(--wp-surface); border: 1px solid var(--wp-border); }
.wp-check-icon { color: var(--wp-text-3); margin-top: 2px; flex: none; }
.wp-check.is-pass .wp-check-icon { color: var(--wp-ok); }
.wp-check.is-fail { border-color: var(--wp-bad); background: var(--wp-bad-weak); }
.wp-check.is-fail .wp-check-icon { color: var(--wp-bad); }
.wp-check-body { min-width: 0; }
.wp-check-title { font-size: 12px; font-weight: 600; color: var(--wp-text); }
.wp-check-evidence { font-size: 12px; color: var(--wp-text-2); margin-top: 2px; overflow-wrap: anywhere; }
.wp-artifacts { font-size: 12px; color: var(--wp-text-3); margin-top: 5px; }
.wp-gaps { font-size: 12px; color: var(--wp-bad); margin-top: 5px; }
.wp-step-tech { margin-top: 6px; font-size: 11px; color: var(--wp-text-3); }
.wp-step-tech summary { cursor: pointer; color: var(--wp-text-3); }
.wp-activity { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 7px; }
.wp-activity li { display: flex; flex-wrap: wrap; gap: 4px 8px; font-size: 13px; line-height: 1.5; }
.wp-activity-time { color: var(--wp-text-3); font-variant-numeric: tabular-nums; }
.wp-activity-text { font-weight: 600; }
.wp-activity-reason { flex-basis: 100%; color: var(--wp-text-2); font-size: 12px; }
.wp-sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
.wp-tech-line { font-family: var(--wp-code); font-size: 11px; color: var(--wp-text-3); overflow-wrap: anywhere; }
.wp-merge { margin-top: 9px; }
.wp-merge-label { font-size: 12px; font-weight: 650; color: var(--wp-text-3); margin-bottom: 5px; }
.wp-fold { border: 1px solid var(--wp-border); border-radius: 12px; background: var(--wp-surface); overflow: hidden; }
.wp-fold > summary { padding: 11px 14px; cursor: pointer; font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 8px; list-style: none; }
.wp-fold > summary::-webkit-details-marker { display: none; }
.wp-fold-hint { margin-left: auto; font-size: 12px; color: var(--wp-text-3); font-weight: 400; }
.wp-fold-body { padding: 0 14px 14px; border-top: 1px solid var(--wp-border); padding-top: 12px; font-size: 13px; }
.wp-usage-bar { height: 7px; border-radius: 99px; background: var(--wp-border); overflow: hidden; margin-bottom: 8px; }
.wp-usage-bar > span { display: block; height: 100%; background: var(--wp-accent); }
.wp-kv-list { display: flex; flex-wrap: wrap; gap: 6px 14px; color: var(--wp-text-2); font-size: 12px; margin-bottom: 9px; }
.wp-tech-body { max-width: 100%; }
.wp-tech-nodes { display: flex; flex-direction: column; gap: 3px; margin: 7px 0; }
.wp-tech-sub { font-size: 12px; font-weight: 650; color: var(--wp-text-2); margin-top: 9px; }
.wp-tech-list { margin: 4px 0 0; padding-left: 18px; font-size: 12px; color: var(--wp-text-2); line-height: 1.55; }
.wp-footer { margin-top: 16px; text-align: center; font-size: 11px; color: var(--wp-text-3); }
.wp-empty { text-align: center; padding: 54px 24px; border: 1px dashed var(--wp-border-strong); border-radius: var(--wp-radius); background: var(--wp-surface); }
.wp-empty-icon { width: 62px; height: 62px; border-radius: 18px; display: inline-flex; align-items: center; justify-content: center; background: var(--wp-accent-weak); color: var(--wp-accent); margin-bottom: 13px; }
.wp-empty-title { font-size: 19px; font-weight: 700; }
.wp-empty-body { font-size: 14px; color: var(--wp-text-2); margin-top: 7px; line-height: 1.6; }
.wp-empty-hint { display: inline-flex; align-items: center; gap: 6px; margin-top: 12px; padding: 7px 11px; border-radius: 999px; background: var(--wp-surface-2); color: var(--wp-text-2); font-size: 12px; }
.wp-empty-steps { list-style: none; padding: 0; margin: 18px auto 0; max-width: 430px; display: grid; gap: 7px; text-align: left; color: var(--wp-text-2); font-size: 13px; }
.wp-empty-steps li { padding: 8px 10px; border-radius: 9px; background: var(--wp-surface-2); }
.wp-empty-slim { padding: 40px 10px; text-align: center; color: var(--wp-text-3); }
.wp-skeleton-wrap { padding: 10px 0; }
.wp-skeleton-label { font-size: 13px; color: var(--wp-text-3); padding: 2px 2px 10px; }
.wp-skeleton { background: linear-gradient(90deg, var(--wp-surface-2) 25%, var(--wp-border) 37%, var(--wp-surface-2) 63%); background-size: 400% 100%; animation: wp-shimmer 1.4s ease infinite; border-radius: 12px; }
.wp-skeleton-hero { height: 236px; margin-bottom: 14px; }
.wp-skeleton-line { height: 14px; margin-bottom: 8px; }
.wp-skeleton-line.short { width: 55%; }
.wp-skeleton-card { height: 74px; margin-top: 10px; }
@keyframes wp-shimmer { 0% { background-position: 100% 0; } 100% { background-position: 0 0; } }
.wp-error { display: flex; gap: 10px; align-items: flex-start; padding: 13px 14px; border: 1px solid var(--wp-border); border-radius: 12px; background: var(--wp-surface); margin-bottom: 12px; }
.wp-error-icon { color: var(--wp-warn); margin-top: 2px; }
.wp-error-body { flex: 1; min-width: 0; }
.wp-error-title { font-size: 14px; font-weight: 650; }
.wp-error-text { font-size: 12px; color: var(--wp-text-2); margin-top: 3px; }
.wp-error-meta { font-size: 11px; color: var(--wp-text-3); margin-top: 3px; }
.wp-stale { padding: 9px 12px; border-radius: 10px; background: var(--wp-warn-weak); color: var(--wp-text); border: 1px solid var(--wp-warn); font-size: 13px; margin: 10px 0; }
.wp-tech { font-size: 12px; }
.wp-tech > summary { cursor: pointer; color: var(--wp-text-3); margin-top: 5px; }
.wp-modal-backdrop { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.35); padding: 18px; }
.wp-modal { width: min(430px, 100%); background: var(--wp-surface); border: 1px solid var(--wp-border); border-radius: 16px; padding: 20px; box-shadow: 0 18px 50px rgba(0,0,0,.22); }
.wp-modal-title { font-size: 17px; font-weight: 700; }
.wp-modal-body { font-size: 13px; color: var(--wp-text-2); margin-top: 7px; line-height: 1.6; }
.wp-help-list { margin: 12px 0 0; padding-left: 20px; font-size: 13px; line-height: 1.7; color: var(--wp-text-2); }
.wp-help-list li { margin-bottom: 5px; }
.wp-help-list strong { color: var(--wp-text); }
.wp-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
.wp-budget-presets { display: flex; gap: 7px; flex-wrap: wrap; margin-top: 12px; }
.wp-budget-field { display: flex; align-items: center; gap: 7px; margin-top: 12px; font-size: 12px; color: var(--wp-text-2); }
.wp-budget-field input { flex: 1; min-height: 42px; padding: 8px 10px; border: 1px solid var(--wp-border-strong); border-radius: 9px; background: var(--wp-surface-2); color: var(--wp-text); font-size: 16px; }
.wp-budget-unit { font-size: 11px; color: var(--wp-text-3); }
.wp-field-error { color: var(--wp-bad); font-size: 12px; margin-top: 5px; }
.wp-toast { position: fixed; left: 50%; top: 76px; transform: translateX(-50%); z-index: 70; padding: 10px 16px; border-radius: 999px; font-size: 13px; font-weight: 600; box-shadow: 0 8px 24px rgba(0,0,0,.18); background: var(--wp-text); color: var(--wp-bg); max-width: calc(100vw - 32px); text-align: center; }
.wp-toast.is-err { background: var(--wp-bad); color: var(--wp-on-primary); }
.wp-toast.is-info { background: var(--wp-text-2); color: var(--wp-bg); }
.wp-sidebar-icon { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 6px; background: var(--wp-accent-weak, #eaf1ff); color: var(--wp-accent, #2f6fed); }
.wp-mobile-back { display: none; margin-bottom: 8px; }
.wp-bottom-bar { display: none; }
@media (max-width: 760px) {
  .wp-root { padding: 12px 12px calc(12px + env(safe-area-inset-bottom)); font-size: max(15px, var(--dsh-content-font-size, 14px)); }
  .wp-topbar { padding: 8px 0 10px; gap: 8px; }
  .wp-brand-sub, .wp-auto { display: none; }
  .wp-brand-title { font-size: 18px; }
  .wp-brand-mark { width: 32px; height: 32px; border-radius: 10px; }
  .wp-topbar-back { display: inline-flex; flex: none; }
  .wp-topbar.has-detail .wp-brand-mark { display: none; }
  .wp-topbar.has-detail .wp-brand-sub { display: none; }
  .wp-topbar.has-detail .wp-brand-title { font-size: 17px; }
  .wp-layout { display: block; padding-top: 12px; }
  .wp-list-pane { position: static; max-height: none; padding: 0; }
  .wp-list-pane.is-mobile-hidden, .wp-detail-pane.is-mobile-hidden { display: none; }
  .wp-result-screen { display: block; }
  .wp-detail-pane { padding-bottom: 96px; }
  .wp-list-pane.is-mobile-visible, .wp-detail-pane.is-mobile-visible { display: block; }
  .wp-plan-row { min-height: 62px; padding: 11px 10px; background: var(--wp-surface); border-color: var(--wp-border); margin-bottom: 7px; }
  .wp-plan-row.is-active { border-color: var(--wp-accent); }
  .wp-mobile-back { display: block; }
  .wp-hero { padding: 16px 15px 14px; border-radius: 13px; }
  .wp-hero-title { font-size: 20px; line-height: 1.38; }
  .wp-hero-lead { gap: 9px; }
  .wp-state-orb { width: 36px; height: 36px; border-radius: 11px; }
  .wp-help-list { font-size: 14px; }
  .wp-hero-grid { grid-template-columns: 1fr; gap: 8px; }
  .wp-hero-cell { padding: 10px 11px; }
  .wp-actions { display: none; }
  .wp-actions-spacer { display: none; }
  .wp-bottom-bar { display: flex; align-items: center; gap: 8px; position: sticky; bottom: 0; z-index: 40; margin: 12px -12px 0; padding: 8px 12px calc(8px + env(safe-area-inset-bottom)); background: var(--wp-bg); border-top: 1px solid var(--wp-border); transition: opacity .18s ease, transform .18s ease; }
  .wp-bottom-bar .wp-btn { flex: 1; min-height: 48px; }
  .wp-bottom-bar .wp-btn-danger-ghost { flex: 0 0 auto; min-width: 86px; }
  .wp-btn { min-height: 44px; }
  .wp-section { margin-top: 16px; }
  .wp-stage-summary { min-height: 58px; padding: 10px 12px; }
  .wp-stage-body { padding: 0 12px 12px; }
  .wp-result-evidence > summary { min-height: 44px; }
  .wp-result-facts { grid-template-columns: 1fr; }
  .wp-artifact-pre { max-height: 50vh; font-size: 13px; }
  .wp-modal-wide { width: 100%; max-height: 90dvh; display: flex; flex-direction: column; }
  .wp-modal-wide .wp-artifact-path { flex: none; }
  .wp-modal-wide .wp-artifact-pre { max-height: none; flex: 1 1 auto; min-height: 0; }
  .wp-modal-wide .wp-modal-actions { flex: none; }
  .wp-result-file { flex-wrap: wrap; padding: 8px 0; }
  .wp-result-file-main { flex: 1 1 100%; }
  .wp-result-file-actions { margin-left: auto; }
  #wp-results, #wp-steps { scroll-margin-top: 64px; }
  .wp-result-file .wp-btn { min-height: 44px; }
  .wp-evidence > summary, .wp-step-tech summary, .wp-list-ended > summary { min-height: 44px; }
  .wp-step-tech { font-size: 13px; }
  .wp-fold > summary { min-height: 46px; }
  .wp-toast { top: calc(64px + env(safe-area-inset-top)); bottom: auto; }
  .wp-modal { align-self: flex-end; margin-bottom: env(safe-area-inset-bottom); border-radius: 16px 16px 0 0; }
  .wp-empty { padding: 38px 16px; }
}
@media (prefers-reduced-motion: reduce) { .wp-root *, .wp-root *::before, .wp-root *::after { animation: none !important; transition: none !important; scroll-behavior: auto !important; } }

/* ───────────────────────── 外观切换（素雅 ⇄ 可爱） ───────────────────────── */
.wp-appearance { position: relative; flex: none; display: inline-flex; align-items: center; justify-content: center; height: 44px; padding: 0; border: 1px solid var(--wp-border-strong); border-radius: 999px; background: var(--wp-surface-2); color: var(--wp-text); cursor: pointer; transition: border-color .18s ease, background .18s ease, box-shadow .18s ease, transform .18s ease; }
.wp-appearance:hover { border-color: var(--wp-accent); box-shadow: 0 2px 10px rgba(0,0,0,.10); }
.wp-appearance:active { transform: translateY(1px); }
.wp-appearance-track { position: relative; display: inline-flex; align-items: center; width: 112px; height: 34px; padding: 3px; border-radius: 999px; background: var(--wp-bg); box-shadow: inset 0 1px 2px rgba(0,0,0,.08); }
.wp-appearance-label { position: relative; z-index: 2; flex: 1 1 0; display: inline-flex; align-items: center; justify-content: center; gap: 4px; text-align: center; font-size: 12px; font-weight: 700; line-height: 1; color: var(--wp-text-3); letter-spacing: .02em; transition: color .18s ease; }
.wp-appearance.is-plain .wp-appearance-label.is-plain, .wp-appearance.is-cute .wp-appearance-label.is-cute { color: var(--wp-on-primary); }
.wp-appearance-thumb { position: absolute; z-index: 1; top: 3px; left: 3px; width: calc(50% - 3px); height: calc(100% - 6px); border-radius: 999px; background: var(--wp-primary); box-shadow: 0 2px 6px rgba(0,0,0,.16), inset 0 1px 0 rgba(255,255,255,.18); transition: transform .24s cubic-bezier(.2,.85,.25,1), background .24s ease, box-shadow .24s ease; }
.wp-appearance.is-cute .wp-appearance-thumb { transform: translateX(100%); }
.wp-help-icon { display: none; }

/* 可爱风格：只换皮肤，不改信息结构；颜色、阴影、装饰全部走变量，浅色/深色各一套。 */
.wp-root[data-wp-theme="cute"] { background-color: var(--wp-bg); background-image: radial-gradient(1100px 520px at 92% -10%, var(--wp-cute-glow), transparent 62%), radial-gradient(900px 460px at -8% 4%, var(--wp-cute-glow-2), transparent 60%); background-repeat: no-repeat; }
.wp-root[data-wp-theme="cute"] .wp-topbar { border-bottom: 1px dashed var(--wp-border-strong); }
.wp-root[data-wp-theme="cute"] .wp-brand-mark { width: 42px; height: 42px; border-radius: 15px; background: var(--wp-primary); color: var(--wp-on-primary); box-shadow: var(--wp-cute-primary-shadow), var(--wp-cute-highlight); animation: wp-cute-bob 4.4s ease-in-out infinite; }
.wp-root[data-wp-theme="cute"] .wp-brand-title { font-size: 20px; font-weight: 800; letter-spacing: .02em; }
.wp-root[data-wp-theme="cute"] .wp-brand-sub { color: var(--wp-text-2); }
.wp-root[data-wp-theme="cute"] .wp-auto-dot { animation: wp-cute-pulse 2.8s ease-in-out infinite; }
.wp-root[data-wp-theme="cute"] .wp-btn { border-radius: 999px; font-weight: 700; }
.wp-root[data-wp-theme="cute"] .wp-btn-outline { border-width: 1.5px; border-color: var(--wp-border-strong); background: var(--wp-surface); box-shadow: 0 2px 0 var(--wp-border); }
.wp-root[data-wp-theme="cute"] .wp-btn-outline:hover { border-color: var(--wp-accent); background: var(--wp-accent-weak); transform: translateY(-1px); box-shadow: 0 3px 0 var(--wp-border); }
.wp-root[data-wp-theme="cute"] .wp-btn-primary { background: var(--wp-primary); color: var(--wp-on-primary); box-shadow: var(--wp-cute-primary-shadow), var(--wp-cute-highlight); }
.wp-root[data-wp-theme="cute"] .wp-btn-primary:hover { opacity: 1; filter: brightness(1.03) saturate(1.02); transform: translateY(-1px); }
.wp-root[data-wp-theme="cute"] .wp-btn-primary:active { transform: translateY(1px) scale(.995); }
.wp-root[data-wp-theme="cute"] .wp-btn-danger { color: var(--wp-bg); }
.wp-root[data-wp-theme="cute"] .wp-appearance { background: var(--wp-surface); border-color: var(--wp-border-strong); box-shadow: 0 2px 0 var(--wp-border); }
.wp-root[data-wp-theme="cute"] .wp-appearance:hover { border-color: var(--wp-accent); box-shadow: 0 3px 0 var(--wp-border), 0 4px 14px var(--wp-cute-glow); }
.wp-root[data-wp-theme="cute"] .wp-appearance-track { background: var(--wp-bg); box-shadow: inset 0 1px 3px rgba(120, 60, 100, .12); }
.wp-root[data-wp-theme="cute"] .wp-appearance-thumb { background: var(--wp-primary); color: var(--wp-on-primary); box-shadow: var(--wp-cute-primary-shadow), var(--wp-cute-highlight); }
.wp-root[data-wp-theme="cute"] .wp-plan-row { border-radius: 18px; }
.wp-root[data-wp-theme="cute"] .wp-plan-row:hover { transform: translateX(2px); }
.wp-root[data-wp-theme="cute"] .wp-plan-row.is-active { border-width: 1.5px; border-color: var(--wp-accent); background: var(--wp-surface); box-shadow: var(--wp-cute-soft-shadow), inset 0 0 0 1px var(--wp-accent); }
.wp-root[data-wp-theme="cute"] .wp-list-title { letter-spacing: .06em; }
.wp-root[data-wp-theme="cute"] .wp-hero { position: relative; overflow: hidden; border-width: 1.5px; border-left-width: 6px; border-radius: 24px; background-color: var(--wp-surface); background-image: var(--wp-cute-sheen); box-shadow: var(--wp-cute-shadow); }
.wp-root[data-wp-theme="cute"] .wp-hero::before { content: ""; position: absolute; right: 16px; top: 14px; width: 58px; height: 50px; pointer-events: none; opacity: .7; background-image: radial-gradient(circle at 12% 32%, var(--wp-accent) 0 2.1px, transparent 2.8px), radial-gradient(circle at 54% 8%, var(--wp-idle) 0 1.7px, transparent 2.4px), radial-gradient(circle at 86% 54%, var(--wp-ok) 0 2.4px, transparent 3.1px), radial-gradient(circle at 36% 76%, var(--wp-warn) 0 1.5px, transparent 2.2px); animation: wp-cute-twinkle 3.6s ease-in-out infinite; }
.wp-root[data-wp-theme="cute"] .wp-hero-title { font-size: 23px; font-weight: 800; line-height: 1.38; text-wrap: balance; }
.wp-root[data-wp-theme="cute"] .wp-hero-eyebrow { letter-spacing: .02em; }
.wp-root[data-wp-theme="cute"] .wp-hero.tone-busy, .wp-root[data-wp-theme="cute"] .wp-hero.tone-warn { border-left-color: var(--wp-doing); }
.wp-root[data-wp-theme="cute"] .wp-state-orb { border-radius: 16px; box-shadow: var(--wp-cute-highlight); }
.wp-root[data-wp-theme="cute"] .wp-pill { border-color: var(--wp-border); box-shadow: var(--wp-cute-highlight); }
.wp-root[data-wp-theme="cute"] .wp-stat { border: 1px solid var(--wp-border); background: var(--wp-surface); box-shadow: var(--wp-cute-highlight); }
.wp-root[data-wp-theme="cute"] .wp-progress { height: 12px; padding: 2px; gap: 3px; border: 1px solid var(--wp-border); background: var(--wp-surface-2); box-shadow: inset 0 1px 2px rgba(120, 60, 100, .10); }
.wp-root[data-wp-theme="cute"] .wp-progress-part { border-radius: 999px; box-shadow: inset 0 1px 0 rgba(255,255,255,.35); }
.wp-root[data-wp-theme="cute"] .wp-progress-part.is-done { background: linear-gradient(90deg, var(--wp-ok-soft), var(--wp-ok)); }
.wp-root[data-wp-theme="cute"] .wp-progress-part.is-doing { background-image: repeating-linear-gradient(135deg, var(--wp-doing) 0 7px, var(--wp-doing-soft) 7px 14px); background-size: 20px 20px; animation: wp-cute-stripes 1.1s linear infinite; }
.wp-root[data-wp-theme="cute"] .wp-progress-part.is-blocked { background: linear-gradient(90deg, var(--wp-bad-soft), var(--wp-bad)); }
.wp-root[data-wp-theme="cute"] .wp-progress-part.is-skipped { background: var(--wp-skip-soft); }
.wp-root[data-wp-theme="cute"] .wp-progress-percent { padding: 1px 10px 2px; border-radius: 999px; background: var(--wp-accent-weak); color: var(--wp-accent); font-weight: 800; }
.wp-root[data-wp-theme="cute"] .wp-hero-cell { border: 1px solid var(--wp-border); border-radius: 16px; background: var(--wp-surface); box-shadow: var(--wp-cute-highlight); }
.wp-root[data-wp-theme="cute"] .wp-cell-title { color: var(--wp-accent); }
.wp-root[data-wp-theme="cute"] .wp-callout { border-width: 1.5px; border-radius: 18px; }
.wp-root[data-wp-theme="cute"] .wp-section-title { display: inline-flex; align-items: center; gap: 8px; }
.wp-root[data-wp-theme="cute"] .wp-section-title::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--wp-accent); box-shadow: 0 0 0 3px var(--wp-accent-weak); }
.wp-root[data-wp-theme="cute"] .wp-stage { border-radius: 18px; background: var(--wp-surface); box-shadow: var(--wp-cute-highlight); }
.wp-root[data-wp-theme="cute"] .wp-stage-summary { padding: 13px 15px; }
.wp-root[data-wp-theme="cute"] .wp-stage-index { background: var(--wp-primary); color: var(--wp-on-primary); box-shadow: var(--wp-cute-highlight); }
.wp-root[data-wp-theme="cute"] .wp-stage-body { border-top-style: dashed; }
.wp-root[data-wp-theme="cute"] .wp-step { border-width: 1px; border-left-width: 4px; border-radius: 15px; background: var(--wp-surface); box-shadow: 0 1px 0 var(--wp-border); }
.wp-root[data-wp-theme="cute"] .wp-step.tone-busy, .wp-root[data-wp-theme="cute"] .wp-step.tone-warn { border-left-color: var(--wp-doing); }
.wp-root[data-wp-theme="cute"] .wp-results { border-radius: 22px; background-color: var(--wp-surface); background-image: var(--wp-cute-sheen); box-shadow: var(--wp-cute-shadow); }
.wp-root[data-wp-theme="cute"] .wp-result-item { border-radius: 14px; background: var(--wp-surface-2); }
.wp-root[data-wp-theme="cute"] .wp-result-file { border-top-style: dashed; }
.wp-root[data-wp-theme="cute"] .wp-result-facts { border-radius: 12px; }
.wp-root[data-wp-theme="cute"] .wp-fold { border-radius: 16px; }
.wp-root[data-wp-theme="cute"] .wp-evidence > summary { color: var(--wp-text-2); }
.wp-root[data-wp-theme="cute"] .wp-check { border-radius: 10px; }
.wp-root[data-wp-theme="cute"] .wp-empty { border-width: 1.5px; border-style: dashed; border-color: var(--wp-border-strong); border-radius: 28px; background-color: var(--wp-surface); background-image: var(--wp-cute-sheen); box-shadow: var(--wp-cute-soft-shadow); }
.wp-root[data-wp-theme="cute"] .wp-empty-icon { position: relative; width: 78px; height: 74px; border-radius: 30px 30px 27px 27px; background-color: var(--wp-accent-weak); background-image: radial-gradient(circle at 33% 48%, var(--wp-text) 0 3.4px, transparent 4.2px), radial-gradient(circle at 67% 48%, var(--wp-text) 0 3.4px, transparent 4.2px), radial-gradient(circle at 23% 66%, var(--wp-accent) 0 5px, transparent 5.8px), radial-gradient(circle at 77% 66%, var(--wp-accent) 0 5px, transparent 5.8px), var(--wp-primary); color: transparent; box-shadow: var(--wp-cute-primary-shadow), var(--wp-cute-highlight); animation: wp-cute-float 4.8s ease-in-out infinite; }
.wp-root[data-wp-theme="cute"] .wp-empty-icon svg { display: none; }
.wp-root[data-wp-theme="cute"] .wp-empty-icon::before { content: ""; position: absolute; top: -7px; left: 50%; width: 8px; height: 8px; margin-left: -4px; border-radius: 50%; background: var(--wp-accent); box-shadow: 0 0 0 3px var(--wp-accent-weak); }
.wp-root[data-wp-theme="cute"] .wp-empty-icon::after { content: ""; position: absolute; left: 50%; bottom: 16px; width: 13px; height: 7px; margin-left: -6.5px; border-bottom: 2.5px solid var(--wp-text); border-radius: 0 0 10px 10px; }
.wp-root[data-wp-theme="cute"] .wp-empty-title { font-size: 21px; font-weight: 800; }
.wp-root[data-wp-theme="cute"] .wp-empty-hint { border: 1px solid var(--wp-border); background: var(--wp-surface); }
.wp-root[data-wp-theme="cute"] .wp-empty-steps li { border: 1px dashed var(--wp-border); border-radius: 14px; background: var(--wp-surface); }
.wp-root[data-wp-theme="cute"] .wp-skeleton { border-radius: 18px; }
.wp-root[data-wp-theme="cute"] .wp-modal-backdrop { background: var(--wp-cute-backdrop); -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
.wp-root[data-wp-theme="cute"] .wp-modal { border-width: 1.5px; border-radius: 26px; box-shadow: var(--wp-cute-shadow); }
.wp-root[data-wp-theme="cute"] .wp-modal-title { font-size: 19px; font-weight: 800; }
.wp-root[data-wp-theme="cute"] .wp-toast { border: 1px solid var(--wp-border); border-radius: 999px; box-shadow: var(--wp-cute-soft-shadow); }
.wp-root[data-wp-theme="cute"] .wp-toast.is-err { color: var(--wp-bg); }
.wp-root[data-wp-theme="cute"] .wp-error { border-radius: 16px; }
.wp-root[data-wp-theme="cute"] .wp-stale { border-radius: 14px; }
.wp-root[data-wp-theme="cute"] .wp-footer { color: var(--wp-text-3); }
@keyframes wp-cute-bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-3px); } }
@keyframes wp-cute-float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-4px); } }
@keyframes wp-cute-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .7; transform: scale(.88); } }
@keyframes wp-cute-twinkle { 0%, 100% { opacity: .42; transform: scale(.94); } 50% { opacity: .82; transform: scale(1.04); } }
@keyframes wp-cute-stripes { to { background-position: 20px 0; } }

/* 侧栏图标独立于面板存在，用宿主 token 保证深色模式不发白；可爱模式用心形+糖果底。 */
.wp-sidebar-icon { transition: background .24s ease, color .24s ease, box-shadow .24s ease; }
body[data-ds-dark-theme] .wp-sidebar-icon { background: var(--dsw-alias-state-business-tertiary, #1d2b45); color: var(--dsw-alias-state-business-primary, #7aa2ff); }
.wp-sidebar-icon.is-cute { background: linear-gradient(135deg, #ffc1dc, #d9b8ff); color: #5a1b3c; box-shadow: 0 2px 8px rgba(220,120,180,.28); }
body[data-ds-dark-theme] .wp-sidebar-icon.is-cute { background: linear-gradient(135deg, #ffa9d4, #b99cff); color: #3a1028; box-shadow: 0 2px 10px rgba(255,150,200,.22); }

@media (max-width: 760px) {
  .wp-appearance { width: auto; height: 44px; }
  .wp-root[data-wp-theme="cute"] .wp-hero { border-left-width: 5px; border-radius: 20px; }
  .wp-root[data-wp-theme="cute"] .wp-hero::before { width: 44px; height: 38px; right: 10px; top: 10px; }
  .wp-root[data-wp-theme="cute"] .wp-hero-title { font-size: 21px; }
  .wp-root[data-wp-theme="cute"] .wp-plan-row { border-radius: 16px; }
  .wp-root[data-wp-theme="cute"] .wp-empty-icon { width: 68px; height: 64px; }
  .wp-root[data-wp-theme="cute"] .wp-empty-icon::after { bottom: 13px; }
  .wp-root[data-wp-theme="cute"] .wp-modal { border-radius: 24px 24px 0 0; }
}
@media (max-width: 540px) {
  .wp-appearance-track { width: 64px; height: 34px; }
  .wp-appearance-text { display: none; }
  .wp-appearance-label { font-size: 0; gap: 0; }
  .wp-topbar-actions { gap: 8px; }
  .wp-topbar-actions .wp-btn-label { display: none; }
  .wp-topbar-actions .wp-help-btn .wp-help-icon { display: inline-flex; }
  .wp-topbar-actions .wp-btn { min-width: 44px; padding-left: 10px; padding-right: 10px; }
  .wp-brand-title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
}
@media (prefers-reduced-motion: reduce) { .wp-sidebar-icon { animation: none !important; transition: none !important; } }
`;

function injectStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  const existing = document.getElementById(STYLE_ID)
  if (existing) return () => {}
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = STYLE_TEXT
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}

function SidebarIcon(): any {
  const [appearance] = useAppearance()
  const cute = appearance === APPEARANCE_CUTE
  return h(
    'span',
    { className: `wp-sidebar-icon ${cute ? 'is-cute' : ''}`, 'aria-hidden': 'true' },
    h(Icon, { name: cute ? 'heart' : 'list', size: 18 }),
  )
}

/* ═══════════════════════ 二十三、注册 ═══════════════════════ */

/** 词典优先用宿主 locale；宿主没注册成功就退回内置中文，界面不会变成一片 key。 */
function makeTranslator(ctx: PluginContext): TranslateFn {
  const bound = ctx.locale.bind?.(NAMESPACE)
  return (key: string): string => {
    try {
      const value = typeof bound === 'function' ? bound(key) : key
      if (typeof value === 'string' && value && value !== key) return value
    } catch {
      // 用内置兜底
    }
    return LOCALE.zh[key] ?? key
  }
}

window.__ModuleLoader__?.load({
  id: MODULE_ID,
  factory(require: (id: string) => unknown) {
    ReactImpl = require('react') as ReactApi

    /** 渲染期兜底：任何子组件抛错都不让宿主整页白屏，只在本面板里显示一句人话。 */
    const ErrorBoundary: any = class extends (ReactImpl.Component as any) {
      state = { failed: false }
      static getDerivedStateFromError(): { failed: boolean } {
        return { failed: true }
      }
      render(): unknown {
        if (this.state.failed) {
          return h(
            'div',
            { className: 'wp-empty' },
            h('h2', { className: 'wp-empty-title' }, '这个页面出错了'),
            h('p', { className: 'wp-empty-body' }, '刷新一下试试。'),
          )
        }
        return (this.props as { children?: unknown }).children ?? null
      }
    }

    return {
      inject: ['slots', 'locale', 'layout'],
      components: {
        Dashboard: (props: { t: TranslateFn }) => Dashboard(props),
        HeroCard,
        PlanListItem,
        PlanList,
        PackageCard,
        NodeCard,
        ResultsSection,
        StatePill,
        StateBadge: (props: { state: string }) => h(StatePill, { state: props.state }),
        EmptyState,
        LoadingSkeleton,
        ErrorState,
        ConfirmDialog,
        BudgetDialog,
        HelpDialog,
        ArtifactDialog,
      },
      locales: LOCALE,
      internals: {
        normalizeList,
        normalizeDetail,
        controlUrl,
        requestJson,
        nodeTone,
        fmtTokens,
        groupNodes,
        summaryText: (detail: PlanDetailView | null): string =>
          detail ? detail.summary || `${stateLabel(detail.state)} · ${detail.progress.done}/${detail.progress.total}` : '',
        stateLabel,
        stateTone,
        countsOf,
        percentOf,
        primaryActionOf,
        humanAction,
        fmtRelative,
        shortTask,
        shouldShowDetailSkeleton,
        readAppearance,
        applyAppearance,
        toggleAppearance,
        subscribeAppearance,
        currentAppearance: (): WpAppearance => appearanceState,
        APPEARANCE_KEY,
        APPEARANCE_PLAIN,
        APPEARANCE_CUTE,
        PLAN_STATES,
        NODE_STATES,
        STYLE_TEXT,
      },
      apply(ctx: PluginContext): void {
        // 样式注入：卸载时移除，避免热更新重复插入
        ctx.effect(() => injectStyles())

        // 别的标签页切了外观，本页跟着换（storage 事件只在其它文档触发，正好不会自激）
        ctx.effect(() => {
          if (typeof window === 'undefined') return
          const onStorage = (event: StorageEvent): void => {
            if (event.key !== APPEARANCE_KEY) return
            const next: WpAppearance = event.newValue === APPEARANCE_CUTE ? APPEARANCE_CUTE : APPEARANCE_PLAIN
            if (next !== appearanceState) applyAppearance(next, false)
          }
          window.addEventListener('storage', onStorage)
          return () => {
            window.removeEventListener('storage', onStorage)
          }
        })

        // 中英词典注册：卸载时按注册顺序回收
        ctx.effect(() => {
          const disposers = [
            ctx.locale.register?.(NAMESPACE, 'zh', { ...LOCALE.zh }),
            ctx.locale.register?.(NAMESPACE, 'en', { ...LOCALE.en }),
          ]
          return () => {
            for (const dispose of disposers) if (typeof dispose === 'function') dispose()
          }
        })

        const translate = makeTranslator(ctx)
        const onHome = (): void => {
          try {
            ctx.layout?.selectPanel?.('conversation')
          } catch {
            // 宿主没有 layout 服务时静默降级；顶部返回仍可回计划列表
          }
        }
        const Guarded = (props: AnyProps): any =>
          ReactImpl!.createElement(ErrorBoundary as never, null, ReactImpl!.createElement(Dashboard as never, { ...props, t: translate, onHome } as never))

        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: 'workplan', locale: NAMESPACE, inject: () => ({ t: translate }) }, Guarded))
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: 'workplan', order: 6, label: () => translate('panel'), locale: NAMESPACE }, SidebarIcon),
        )
      },
    }
  },
})
