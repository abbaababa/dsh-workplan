// dsh-workplan 9.0.0 看板（浏览器端，经典脚本）
// 设计目标：手机上一屏看得懂、不横向溢出、不裁切；信息分三层：
//   ① 状态（这张计划现在怎么样） ② 关键数字（完成度 / 用量 / 请求） ③ 明细（子任务与证据）
// 数据：GET /dsh-workplan/v9/plans（列表）、?planId=（详情）；控制：POST /dsh-workplan/v9/control

interface Window {
  __ModuleLoader__?: {
    load(module: { id: string; factory: (require: (id: string) => any) => unknown }): void
  }
}

interface PlanRow {
  planId: string
  sessionId: string | null
  task: string
  state: string
  done: number
  total: number
  updatedAt: number
}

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

interface RecordView {
  subtaskId: string
  state: string
  attempts: number
  repairs: number
  report: { status: string; summary: string; acceptance: CheckView[]; artifacts: Array<{ kind: string; ref: string }> } | null
  verify: { passed: boolean; gaps: string[] } | null
  judge: { passed: boolean; score: number; gaps: string[]; reason: string } | null
  failure: { code: string; publicMessage: string } | null
}

interface PlanDetail {
  planId: string
  task: string
  intent: string
  state: string
  subtasks: SubtaskView[]
  records: Record<string, RecordView>
  pendingQuestions?: string[]
  budget: { maxTokens: number; reserveTokens: number }
  usage: { requests: number; inputTokens: number; outputTokens: number }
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
    failed: '读取失败，点右上角刷新重试',
    plan: '计划',
    plans: '全部计划',
    subtasks: '子任务',
    progress: '完成',
    usage: '用量',
    requests: '请求',
    limit: '上限',
    allPassed: '全部通过',
    state_draft: '待启动',
    state_running: '进行中',
    state_paused: '已暂停',
    state_blocked: '受阻',
    state_done: '已完成',
    state_cancelled: '已取消',
    st_pending: '等待前置',
    st_ready: '可开工',
    st_running: '正在做',
    st_judging: '核验中',
    st_repairing: '返修中',
    st_done: '已通过',
    st_blocked: '未通过',
    st_skipped: '已跳过',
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
    noIssue: '无',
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
    failed: 'Failed to load. Tap refresh.',
    plan: 'Plan',
    plans: 'All plans',
    subtasks: 'Subtasks',
    progress: 'Done',
    usage: 'Usage',
    requests: 'Requests',
    limit: 'limit',
    allPassed: 'all passed',
    state_draft: 'Draft',
    state_running: 'Running',
    state_paused: 'Paused',
    state_blocked: 'Blocked',
    state_done: 'Done',
    state_cancelled: 'Cancelled',
    st_pending: 'Waiting',
    st_ready: 'Ready',
    st_running: 'Running',
    st_judging: 'Verifying',
    st_repairing: 'Repairing',
    st_done: 'Passed',
    st_blocked: 'Failed',
    st_skipped: 'Skipped',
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
    noIssue: 'none',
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
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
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
.wp9-subtask[data-state="running"], .wp9-subtask[data-state="judging"], .wp9-subtask[data-state="repairing"], .wp9-subtask[data-state="ready"] { border-left-color: var(--wp9-warn); }
.wp9-subtask-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wp9-subtask-id { font-size: 11px; font-weight: 700; color: var(--wp9-muted); font-variant-numeric: tabular-nums; }
.wp9-subtask-title { flex: 1 1 140px; font-size: 13.5px; font-weight: 600; overflow-wrap: anywhere; }
.wp9-subtask-meta { font-size: 11.5px; color: var(--wp9-muted); overflow-wrap: anywhere; }
.wp9-subtask-summary { font-size: 12.5px; color: var(--wp9-text); overflow-wrap: anywhere; }
.wp9-note { font-size: 11.5px; color: var(--wp9-muted); }
.wp9-note[data-tone="bad"] { color: var(--wp9-bad); }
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
  running: 'state_running',
  paused: 'state_paused',
  blocked: 'state_blocked',
  done: 'state_done',
  cancelled: 'state_cancelled',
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
}

function toneOf(state: string): string {
  if (state === 'done') return 'ok'
  if (state === 'blocked') return 'bad'
  if (state === 'running' || state === 'judging' || state === 'repairing' || state === 'ready' || state === 'paused') return 'busy'
  return 'muted'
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
  try {
    return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

function formatNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${Math.round(value / 1_000)}k`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.max(0, Math.round(value)))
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
          .then((value: Payload) => {
            setData(value)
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
      useEffect(() => {
        if (!planId) {
          setDetail(null)
          return
        }
        let cancelled = false
        const load = (): void => {
          fetch(`/dsh-workplan/v9/plans?planId=${encodeURIComponent(planId)}`, { headers: { accept: 'application/json' } })
            .then((response) => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
            .then((value: { ok: boolean; plan: PlanDetail }) => {
              if (!cancelled) setDetail(value.plan)
            })
            .catch(() => {
              if (!cancelled) setDetail(null)
            })
        }
        load()
        const timer = setInterval(load, 5000)
        return () => {
          cancelled = true
          clearInterval(timer)
        }
      }, [planId])
      return detail
    }

    function submitAction(planId: string, action: string, value?: number): void {
      const params = new URLSearchParams({ planId, action })
      if (typeof value === 'number') params.set('value', String(value))
      fetch(`/dsh-workplan/v9/control?${params.toString()}`, { method: 'POST', headers: { accept: 'application/json' } }).catch(() => {})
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

    function PlanRowView(props: { plan: PlanRow; selected: boolean; onSelect: (id: string) => void; t: (key: string) => string }) {
      const { plan, selected, onSelect, t } = props
      return h(
        'button',
        {
          type: 'button',
          className: 'wp9-plan-row',
          'data-active': String(selected),
          onClick: () => onSelect(plan.planId),
        },
        h('i', { className: 'wp9-dot', style: { color: toneOf(plan.state) === 'ok' ? 'var(--wp9-ok)' : toneOf(plan.state) === 'bad' ? 'var(--wp9-bad)' : 'var(--wp9-muted)' } }),
        h('span', { className: 'wp9-plan-name', style: plan.state === 'cancelled' ? { opacity: 0.55 } : undefined }, shortenDisplay(plan.task) || plan.planId),
        h('span', { className: 'wp9-plan-frac' }, `${plan.done}/${plan.total}`),
        h(Pill, { text: t(STATE_LABEL[plan.state] ?? 'state_draft'), tone: toneOf(plan.state) }),
      )
    }

    function SubtaskCard(props: { subtask: SubtaskView; record: RecordView | undefined; t: (key: string) => string }) {
      const { subtask, record, t } = props
      const state = record?.state ?? 'pending'
      const gaps = [
        ...(record?.verify && !record.verify.passed ? record.verify.gaps : []),
        ...(record?.judge && !record.judge.passed ? record.judge.gaps : []),
      ]
      const checks = record?.report?.acceptance ?? []
      const [open, setOpen] = useState(false)
      const hasDetail = checks.length > 0 || gaps.length > 0 || Boolean(record?.judge)

      return h(
        'article',
        { className: 'wp9-subtask', 'data-state': state },
        h(
          'div',
          { className: 'wp9-subtask-head' },
          h('span', { className: 'wp9-subtask-id' }, subtask.id),
          h('span', { className: 'wp9-subtask-title' }, subtask.title),
          h(Pill, { text: t(SUBTASK_LABEL[state] ?? 'st_pending'), tone: toneOf(state) }),
        ),
        h(
          'div',
          { className: 'wp9-subtask-meta' },
          `${t('deliverable')}：${shorten(subtask.deliverable)}`,
          subtask.dependsOn.length > 0 ? ` · ${t('depends')}：${subtask.dependsOn.join('、')}` : '',
          subtask.readOnly ? ` · ${t('readOnly')}` : '',
        ),
        record?.report?.summary ? h('div', { className: 'wp9-subtask-summary' }, record.report.summary) : null,
        gaps.length > 0 ? h('div', { className: 'wp9-note', 'data-tone': 'bad' }, `${t('failure')}：${gaps.slice(0, 2).join('；')}`) : null,
        record?.judge ? h('div', { className: 'wp9-note' }, `${t('judge')}：${record.judge.passed ? '✓' : '✗'} ${record.judge.score} ${t('score')}${record.judge.reason ? ` · ${record.judge.reason}` : ''}`) : null,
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

    interface ViewProps {
      data: Payload
      detail: PlanDetail | null
      activeId: string | null
      t: (key: string) => string
      onSelect: (id: string) => void
      onRefresh: () => void
      onHold: (id: string) => void
      onCancel: (id: string) => void
      showCancelled: boolean
      onToggleCancelled: () => void
    }

    // 纯展示组件：只吃数据、不自己取数，便于在没有浏览器的环境里做渲染校验。
    function DashboardView(props: ViewProps) {
      const { data, detail, activeId, t, onSelect, onRefresh, onHold, onCancel, showCancelled, onToggleCancelled } = props
      const allPlans = data.plans
      const cancelledCount = allPlans.filter((plan) => plan.state === 'cancelled').length
      const plans = showCancelled || cancelledCount === 0
        ? allPlans
        : allPlans.filter((plan) => plan.state !== 'cancelled' || plan.planId === activeId)
      const currentState = detail?.state ?? ''
      const canHold = Boolean(activeId) && ['draft', 'running', 'paused'].includes(currentState)
      const canCancel = Boolean(activeId) && ['draft', 'running', 'paused', 'blocked'].includes(currentState)
      const showResumeHint = ['paused', 'blocked'].includes(currentState)
      const usage = detail?.usage
      const usedTokens = (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)
      const limitTokens = detail?.budget.maxTokens ?? 0
      const doneCount = detail ? detail.subtasks.filter((item) => detail.records[item.id]?.state === 'done').length : 0
      const totalCount = detail?.subtasks.length ?? 0
      const percent = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0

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
            h('div', null, h('h1', { className: 'wp9-title' }, t('title')), h('p', { className: 'wp9-subtitle' }, `${t('subtitle')} · ${formatTime(data.updatedAt)}`)),
          ),
          h('button', { type: 'button', className: 'wp9-icon-btn', title: t('refresh'), 'aria-label': t('refresh'), onClick: onRefresh }, h(IconRefresh)),
        ),

        detail
          ? h(
              'section',
              { className: 'wp9-hero', 'data-tone': toneOf(detail.state) },
              h(
                'div',
                { className: 'wp9-hero-top' },
                h(Pill, { text: t(STATE_LABEL[detail.state] ?? 'state_draft'), tone: toneOf(detail.state) }),
                h('span', { className: 'wp9-hero-id' }, detail.planId),
              ),
              h('h2', { className: 'wp9-hero-title' }, shortenDisplay(detail.task) || shortenDisplay(detail.intent)),
              h('div', { className: 'wp9-progress' }, h('i', { style: { width: `${percent}%` } })),
              h('div', { className: 'wp9-hero-bottom' }, h('b', { className: 'wp9-big' }, `${doneCount}/${totalCount}`), h('span', null, `${t('progress')} · ${percent}%`)),
              detail.pendingQuestions && detail.pendingQuestions.length > 0
                ? h('div', { className: 'wp9-note', 'data-tone': 'bad' }, `需要先确认：${detail.pendingQuestions.join('；')}`)
                : null,
              showResumeHint ? h('div', { className: 'wp9-note' }, t('resumeHint')) : null,
              canHold || canCancel
                ? h(
                    'div',
                    { className: 'wp9-actions' },
                    canHold ? h('button', { type: 'button', className: 'wp9-btn', onClick: () => activeId && onHold(activeId) }, t('hold')) : null,
                    canCancel ? h('button', { type: 'button', className: 'wp9-btn', 'data-variant': 'danger', onClick: () => activeId && onCancel(activeId) }, t('cancel')) : null,
                  )
                : null,
            )
          : null,

        h(
          'section',
          { className: 'wp9-kpis' },
          h(Kpi, { label: t('usage'), value: formatNumber(usedTokens), hint: `${t('limit')} ${formatNumber(limitTokens)}` }),
          h(Kpi, { label: t('requests'), value: String(usage?.requests ?? 0), hint: '本计划累计' }),
          h(Kpi, { label: t('subtasks'), value: `${doneCount}/${totalCount}`, hint: totalCount > 0 && doneCount === totalCount ? t('allPassed') : t('progress') }),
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
                  h('span', { className: 'wp9-section-count' }, String(plans.length)),
                  cancelledCount > 0
                    ? h('button', { type: 'button', className: 'wp9-link', onClick: onToggleCancelled }, `${showCancelled ? t('hideCancelled') : t('showCancelled')} (${cancelledCount})`)
                    : null,
                ),
              ),
              h('div', { className: 'wp9-plans' }, ...plans.map((plan) => h(PlanRowView, { key: plan.planId, plan, selected: plan.planId === activeId, onSelect, t }))),
            )
          : h('div', { className: 'wp9-empty' }, h('b', null, t('empty')), h('span', null, t('emptyHint'))),

        detail && detail.subtasks.length > 0
          ? h(
              'section',
              { className: 'wp9-section' },
              h('div', { className: 'wp9-section-head' }, h('span', { className: 'wp9-section-title' }, t('subtasks')), h('span', { className: 'wp9-section-count' }, `${doneCount}/${totalCount}`)),
              ...detail.subtasks.map((subtask) => h(SubtaskCard, { key: subtask.id, subtask, record: detail.records[subtask.id], t })),
            )
          : null,
      )
    }

    function Dashboard(props: { t: (key: string) => string }) {
      const t = props.t
      const { data, error, load } = usePayload()
      const [selected, setSelected] = useState<string | null>(null)
      const [showCancelled, setShowCancelled] = useState(false)
      const plans = data?.plans ?? []
      const activeId = useMemo(() => {
        if (selected && plans.some((plan) => plan.planId === selected)) return selected
        const active = plans.find((plan) => ['running', 'paused', 'draft', 'blocked'].includes(plan.state))
        return active?.planId ?? plans[0]?.planId ?? null
      }, [plans, selected])
      const detail = useDetail(activeId)

      if (error && !data) {
        return h(
          'div',
          { className: 'wp9-root wp9-scope' },
          h('div', { className: 'wp9-empty' }, h('b', null, t('failed'))),
          h('button', { type: 'button', className: 'wp9-btn', onClick: load }, t('refresh')),
        )
      }
      if (!data) {
        return h(
          'div',
          { className: 'wp9-root wp9-scope' },
          h('div', { className: 'wp9-header' }, h('div', { className: 'wp9-brand' }, h('div', { className: 'wp9-logo' }, h(IconLogo)), h('div', null, h('h1', { className: 'wp9-title' }, t('title')), h('p', { className: 'wp9-subtitle' }, t('subtitle'))))),
          h('div', { className: 'wp9-skeleton' }),
          h('div', { className: 'wp9-skeleton' }),
        )
      }
      return h(DashboardView, {
        data,
        detail,
        activeId,
        t,
        onSelect: setSelected,
        onRefresh: load,
        onHold: (id: string) => submitAction(id, 'hold'),
        onCancel: (id: string) => submitAction(id, 'cancel'),
        showCancelled,
        onToggleCancelled: () => setShowCancelled(!showCancelled),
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
      // 纯展示组件对外暴露：没有浏览器时也能用服务端渲染做结构校验
      components: { DashboardView },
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
