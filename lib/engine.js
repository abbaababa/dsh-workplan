import { randomUUID } from 'node:crypto'
import {
  adaptHandBuiltOptions,
  childAgentOptions,
  contentText,
  extractImageBlocks,
  hasImageContent,
  resolveBudget,
  selectReasoningEffort,
} from './budget.js'
import { isOpenRouterProvider } from './catalog.js'
import { classifyFailure, isFailoverEligible, publicFailure } from './errors.js'
import {
  allSubtasks,
  appendRepairTask,
  buildChildPrompt,
  buildDeterministicPlan,
  buildLightweightPlannerPrompt,
  classifyTask,
  createStatuses,
  extractApprovedPlanSubtasks,
  hasWorkIntent,
  isAutomaticTaskEnvelope,
  isClarificationCancelText,
  isClarificationControlText,
  isContinuationText,
  RESUME_LIMIT,
  canResume,
  isSameTask,
  isSubstantiveClarificationAnswer,
  needsClarificationFirst,
  parseEvidence,
  parsePlannerSubtasks,
  serializeRecord,
  shouldPlanTask,
  validatePlan,
} from './plan.js'
import { compactEvidence, evaluateQuality, isMutatingTool, isReadOnlyContext, recordToolEvidence } from './quality.js'
import { buildPlansPayload, verifyArtifacts } from './store.js'
import { budgetFor, emptyUsage, remainingFor } from './usage.js'

const PLAN_MODE_ACTIVE_MESSAGE = '当前仍处于计划模式；请先通过 exit_plan_mode 提交方案，并在用户正式批准后再执行。'
const EXIT_PLAN_MODE = 'exit_plan_mode'
const ASK_USER_QUESTION = 'ask_user_question'
const MAX_SESSION_SCAN = 20_000
const MAX_CHILD_SAFETY_STEPS = 36
const STALL_ERROR_MESSAGE = '子助手连续 3 步重复报错无进展，已自动止损停机'
const STEP_LIMIT_MESSAGE = `已达到单子任务 ${MAX_CHILD_SAFETY_STEPS} 步安全防失控上限，未继续请求`
const PENDING_CLARIFICATION_TTL_MS = 30 * 60 * 1000
const PENDING_CLARIFICATION_MAX_TURN_GAP = 2
const CLARIFICATION_FALLBACK_ANSWER = '用户已确认相关细节'

const ROOT_DENIED_TOOLS_WHILE_RUNNING = new Set([
  'bash', 'sh', 'zsh', 'pwsh', 'powershell', 'persistent_bash',
  'write', 'write_file', 'edit', 'edit_file', 'multi_edit',
  'apply_patch', 'str_replace_editor', 'create_file', 'delete_file', 'notebook_edit',
  'subagent', 'subagent_fork', 'workflow',
  'enter_worktree', 'exit_worktree', 'terminal_open', 'terminal_write',
])

const INLINE_SYNTHETIC_BLOCKS = /<system-reminder\b[\s\S]*?<\/system-reminder>|<skill_content\b[\s\S]*?<\/skill_content>|\[model changed:[^\]]*\]/gi

// 放行的「最后一次交付」必须真的收尾：只给额度、不给指令的话，子代理会把这张票
// 当成又一次普通干活的机会用掉，最后仍然交不出正文。
const FINAL_ANSWER_DIRECTIVE = '【工作计划·最终答复】这是你最后一次可用额度：立即停止继续取数与调用工具，只用已经收集到的真实证据，在本条回复正文里写出最终结论，并在末尾附上 WORKPLAN_EVIDENCE 证据块。'

// 把收尾指令追加到请求末尾：只在最后一条不是「带工具调用的助手消息」时追加，
// 避免破坏「工具调用 → 工具结果」的配对；追加在末尾不改动前缀，宿主的提示缓存仍然有效。
function withFinalAnswerDirective(options) {
  const messages = Array.isArray(options?.messages) ? options.messages : []
  if (!messages.length) return options
  const last = messages[messages.length - 1]
  const lastBlocks = Array.isArray(last?.content) ? last.content : []
  const pendingToolCall = last?.role === 'assistant'
    && lastBlocks.some((block) => block?.type === 'tool-call' || block?.type === 'tool_use')
  if (pendingToolCall) return options
  options.messages = [
    ...messages,
    { role: 'user', content: [{ type: 'text', text: FINAL_ANSWER_DIRECTIVE }] },
  ]
  return options
}


// 只裁剪超大的工具输出，不动其它消息。
// 整体压缩会破坏宿主的提示缓存（每次请求前缀都变），而上下文膨胀的主因是超长工具输出
// （事故现场出现过 41KB 的 JSON）。裁剪是确定性的：同样的输入永远得到同样的结果，
// 上游的缓存前缀因此保持稳定；估算与实际发送的内容也保持一致。
const MAX_TOOL_RESULT_CHARS = 12_000
const TOOL_OUTPUT_TRUNCATED_MARK = '\n…[工具输出过长，已截断]…\n'

function capOversizedToolOutputs(messages, limit = MAX_TOOL_RESULT_CHARS) {
  if (!Array.isArray(messages)) return null
  let changed = false
  const next = messages.map((message) => {
    if (message?.role !== 'tool' || !Array.isArray(message.content)) return message
    let touched = false
    const blocks = message.content.map((block) => {
      if (block?.type !== 'text') return block
      const text = String(block.text ?? '')
      if (text.length <= limit) return block
      touched = true
      const head = Math.floor(limit * 0.4)
      const tail = limit - head
      return { ...block, text: `${text.slice(0, head)}${TOOL_OUTPUT_TRUNCATED_MARK}${text.slice(-tail)}` }
    })
    if (!touched) return message
    changed = true
    return { ...message, content: blocks }
  })
  return changed ? next : null
}

function failure(value, code, extra = {}) {
  return { ok: false, code, error: String(value ?? code), ...extra }
}

function text(value) {
  return [{ type: 'text', text: String(value ?? '') }]
}

function isFreeRoute(catalog, provider, model) {
  if (!isOpenRouterProvider(provider)) return false
  return catalog.get(model)?.isFree === true || model === 'openrouter/free'
}

async function waitForResult(activation, signal) {
  if (!signal) return activation.result
  let listener
  try {
    return await Promise.race([
      activation.result,
      new Promise((_, reject) => {
        listener = () => reject(signal.reason ?? new Error('Subtask cancelled'))
        if (signal.aborted) listener()
        else signal.addEventListener('abort', listener, { once: true })
      }),
    ])
  } finally {
    if (listener) signal.removeEventListener('abort', listener)
  }
}

function isPureSyntheticNote(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return true
  return /^\s*<system-reminder\b[\s\S]*<\/system-reminder>\s*$/i.test(s)
    || /^\s*\[model changed:[^\]]*\]\s*$/i.test(s)
    || /^\s*The user switched this session\b/i.test(s)
    || /^\s*<skill_content\b/i.test(s)
    || /^\s*【工作计划/i.test(s)
}

function stripSyntheticFragments(content) {
  let rawText = ''
  if (typeof content === 'string') {
    rawText = content
  } else if (Array.isArray(content)) {
    rawText = content
      .map((block) => {
        if (typeof block === 'string') return block
        if (typeof block?.text === 'string') return block.text
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (!rawText.trim()) return ''
  if (isPureSyntheticNote(rawText)) return ''
  return rawText.replace(INLINE_SYNTHETIC_BLOCKS, '').trim()
}

function extractLatestUserTurn(messages, stopAtAssistant = true) {
  const rows = Array.isArray(messages) ? messages : []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const msg = rows[index]
    if (!msg) continue
    if (stopAtAssistant && (msg.role === 'assistant' || msg.role === 'tool')) break
    if (msg.role && msg.role !== 'user') continue
    const kind = msg.source?.kind
    if (kind && kind !== 'user') continue

    const rawAll = contentText(msg.content).trim()
    if (!rawAll) continue
    if (/^<\/?goal_round\b/i.test(rawAll) || /^\s*Objective:\s*["“][\s\S]*Round:\s*\d+\/\d+/i.test(rawAll)) {
      return { text: rawAll, images: [] }
    }
    if (isPureSyntheticNote(rawAll)) continue

    const cleaned = stripSyntheticFragments(msg.content)
    const images = extractImageBlocks(msg.content)
    if (cleaned || images.length) {
      return { text: cleaned, images }
    }
  }
  return { text: '', images: [] }
}

function latestHumanTurnFromSession(session) {
  let scanned = 0
  try {
    for (let index = Number(session?.seq) - 1; index >= 0 && scanned < MAX_SESSION_SCAN; index -= 1, scanned += 1) {
      const event = session.eventAt(index)
      if (event?.type !== 'user/message') continue
      const message = event.data?.message ?? event.data
      const kind = message?.source?.kind
      if (kind && kind !== 'user') continue
      const rawAll = contentText(message?.content).trim()
      if (!rawAll || isPureSyntheticNote(rawAll) || isAutomaticTaskEnvelope(rawAll)) continue
      const cleaned = stripSyntheticFragments(message?.content)
      const images = extractImageBlocks(message?.content)
      if (cleaned) return { text: cleaned, images }
    }
  } catch { /* fallback remains empty */ }
  return { text: '', images: [] }
}

function parseToolArgs(raw) {
  if (!raw) return {}
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return typeof raw === 'object' ? raw : {}
}

function formatClarificationPair(question, selectedList, customText, rawValue) {
  const header = String(question?.header ?? question?.id ?? '').trim()
  const prompt = String(question?.question ?? '').trim().slice(0, 180)
  const label = [header, prompt].filter(Boolean).join('｜') || '补充问题'
  const options = Array.isArray(question?.options) ? question.options : []
  const chosenParts = []
  for (const sel of selectedList) {
    const selText = String(sel ?? '').trim()
    if (!selText) continue
    const matchedOpt = options.find((opt) => String(opt?.label ?? '').trim() === selText)
    const desc = String(matchedOpt?.description ?? '').trim().slice(0, 160)
    chosenParts.push(desc ? `${selText}（${desc}）` : selText)
  }
  if (customText) chosenParts.push(`自定义补充：${customText}`)
  if (!chosenParts.length && rawValue !== undefined && rawValue !== null) {
    chosenParts.push(Array.isArray(rawValue) ? rawValue.join('、') : String(rawValue))
  }
  return chosenParts.length ? `【${label}】→ ${chosenParts.join('；')}` : ''
}

function extractClarificationAnswer(execOrResult, maybeResult) {
  const hasExec = maybeResult !== undefined
  const exec = hasExec ? execOrResult : null
  const result = hasExec ? maybeResult : execOrResult
  const args = parseToolArgs(exec?.arguments)
  const questions = Array.isArray(args?.questions) ? args.questions : []
  const val = result?.value

  if (val && typeof val === 'object' && val.answers && typeof val.answers === 'object') {
    if (Array.isArray(val.answers)) {
      const lines = val.answers.map((item, idx) => {
        if (typeof item === 'string') return item
        const itemId = String(item?.id ?? '').trim()
        const q = (itemId && questions.find((cand) => String(cand?.id ?? '').trim() === itemId)) || questions[idx]
        const selected = Array.isArray(item?.selected)
          ? item.selected
          : (typeof item?.selected === 'string' ? [item.selected] : [])
        const custom = String(item?.custom ?? '').trim()
        if (q) {
          const formatted = formatClarificationPair(q, selected, custom, item?.answer ?? item?.value)
          if (formatted) return formatted
        }
        const raw = [...selected, ...(custom ? [`自定义补充：${custom}`] : [])].filter(Boolean).join('；')
        return raw ? `${itemId ? `【${itemId}】` : ''}${raw}` : JSON.stringify(item)
      })
      const joined = lines.filter(Boolean).join('\n').trim()
      if (joined) return joined.slice(0, 3000)
    } else {
      const lines = Object.entries(val.answers).map(([k, v]) => {
        const q = questions.find((cand) => String(cand?.id ?? cand?.header ?? '').trim() === String(k).trim())
        if (q) {
          const selected = Array.isArray(v) ? v : [String(v ?? '')]
          const formatted = formatClarificationPair(q, selected, '', v)
          if (formatted) return formatted
        }
        return `${k}: ${Array.isArray(v) ? v.join('、') : String(v ?? '')}`
      })
      const joined = lines.filter(Boolean).join('\n').trim()
      if (joined) return joined.slice(0, 3000)
    }
  }

  const fromContent = contentText(result?.content).trim()
  if (fromContent) return fromContent.slice(0, 3000)
  if (typeof val === 'string' && val.trim()) return val.trim().slice(0, 3000)
  if (val && typeof val === 'object') {
    if (typeof val.answer === 'string' && val.answer.trim()) return val.answer.trim().slice(0, 3000)
    try {
      return JSON.stringify(val).slice(0, 3000)
    } catch { /* ignore */ }
  }
  return CLARIFICATION_FALLBACK_ANSWER
}

function planModeActive(ctx, session, agent) {
  const liveAgent = agent ?? ctx?.agents?.get?.(session?.id)
  let serviceUnavailable = false
  try {
    const service = liveAgent?.ctx?.get?.('planMode') ?? ctx?.get?.('planMode')
    if (service && typeof service.get === 'function') {
      try {
        const state = service.get(liveAgent)
        if (state && typeof state === 'object') {
          return typeof state.pending === 'boolean' ? state.pending : state.active === true
        }
      } catch { serviceUnavailable = true }
    }
  } catch { /* fall through */ }

  try {
    const projections = liveAgent?.ctx?.get?.('sessionProjections') ?? ctx?.get?.('sessionProjections')
    const state = projections?.snapshot?.(session, ['plan'])?.values?.plan
    if (state && typeof state === 'object') return state.active === true || state.pending === true
  } catch { /* fall through */ }

  try {
    let scanned = 0
    for (let index = Number(session?.seq) - 1; index >= 0 && scanned < MAX_SESSION_SCAN; index -= 1, scanned += 1) {
      const event = session.eventAt(index)
      if (event?.type === 'plan/mode') return event.data?.active === true
    }
  } catch { /* fail closed only when an existing service threw */ }
  return serviceUnavailable
}

function approvedPlanCall(exec, result) {
  if (exec?.name !== EXIT_PLAN_MODE || result?.isError !== false || result?.value?.approved !== true) return null
  let args = exec.arguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return null }
  }
  const plan = String(args?.plan ?? '').trim()
  return plan ? { plan, callId: String(exec.callId ?? exec.rootCallId ?? '') } : null
}

function approvedTaskText(plan, original) {
  const anchor = String(original ?? '').trim()
  return !anchor || plan.includes(anchor) ? plan : `${plan}\n\n原始任务锚点：\n${anchor}`
}

export class WorkplanEngine {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.store = options.store
    this.catalog = options.catalog
    this.scheduler = options.scheduler
    this.cwd = options.cwd ?? process.cwd()
    this.autoDispatch = options.autoDispatch !== false
    this.budgetOverrides = options.budgetOverrides ?? {}
    this.recheckWithModel = options.recheckWithModel === true
    this.state = { records: new Map() }
    this.children = new Map()
    this.rootBudgets = new Map()
    this.planModeTasks = new Map()
    this.pendingClarifications = new Map()
    this.approvedCallIds = new Set()
    this.approvalStarts = new Map()
    this.childStreams = new Map()
  }

  planModeActive(session, agent) {
    return planModeActive(this.ctx, session, agent)
  }

  resolveSessionCwd(session, agent) {
    const liveAgent = agent ?? this.ctx?.agents?.get?.(session?.id)
    try {
      const wdService = liveAgent?.ctx?.get?.('workingDirectory') ?? this.ctx?.get?.('workingDirectory')
      const fromService = wdService?.get?.(session) ?? wdService?.get?.(liveAgent)
      if (typeof fromService === 'string' && fromService.trim()) return fromService.trim()
      if (typeof fromService?.cwd === 'string' && fromService.cwd.trim()) return fromService.cwd.trim()
    } catch { /* try projection */ }

    try {
      const projections = liveAgent?.ctx?.get?.('sessionProjections') ?? this.ctx?.get?.('sessionProjections')
      const wdVal = projections?.snapshot?.(session, ['workingDirectory'])?.values?.workingDirectory
      if (typeof wdVal === 'string' && wdVal.trim()) return wdVal.trim()
      if (typeof wdVal?.cwd === 'string' && wdVal.cwd.trim()) return wdVal.cwd.trim()
      if (typeof wdVal?.path === 'string' && wdVal.path.trim()) return wdVal.path.trim()
    } catch { /* try session header */ }

    const headerCwd = session?.header?.cwd ?? session?.cwd ?? liveAgent?.cwd
    if (typeof headerCwd === 'string' && headerCwd.trim()) return headerCwd.trim()
    return this.cwd
  }

  // 澄清状态的唯一访问口：带 TTL/轮次差校验，并能在插件重载后从会话里恢复。
  clarificationFor(session) {
    if (!session?.id) return null
    return this.#activePendingClarification(session.id, 0, session)
  }

  // 澄清状态必须落盘：只放在内存里的话，插件重载或会话回放后，
  // 「先问清楚再开工」的要求会悄悄消失，插件又会不提问就开干。
  #persistClarification(session, state) {
    const summary = state?.consumed
      ? '澄清答复已用于建计划'
      : state?.cancelled
        ? '澄清请求已取消'
        : state?.answered
          ? '已收到澄清答复'
          : '已登记待澄清事项'
    this.store.append(
      session,
      'workplan',
      summary,
      { kind: 'workplan-clarify-v2', version: 2, state: state ?? null, at: Date.now() },
    )
  }

  record(session, create = false) {
    if (!session?.id) return undefined
    let record = this.state.records.get(session.id)
    if (!record) record = this.store.reconstruct(session)
    if (!record && create) record = null
    if (record) this.state.records.set(session.id, record)
    return record ?? undefined
  }

  status(session) {
    const record = this.record(session)
    return record
      ? { ok: true, ...serializeRecord(record), scheduler: this.scheduler.snapshot() }
      : failure('当前会话还没有工作计划', 'NO_PLAN')
  }

  plans(sessionId) {
    return buildPlansPayload(this.ctx, this.state, this.store, sessionId)
  }

  async #tryLightweightModelPlan(agent, taskText, complexity) {
    try {
      const selected = agent?.model?.current?.()
      if (!selected?.provider || !selected?.model || typeof this.ctx?.llm?.stream !== 'function') return null
      if (isOpenRouterProvider(selected.provider)) await this.catalog.load()
      const capability = isOpenRouterProvider(selected.provider) ? this.catalog.get(selected.model) : null
      const runtimeInfo = await this.catalog.runtimeInfo(this.ctx, selected.provider, selected.model)
      const prompt = buildLightweightPlannerPrompt(taskText, { complexity })
      const adapted = adaptHandBuiltOptions({
        provider: selected.provider,
        model: selected.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: 768,
        reasoningEffort: 'low',
      }, { capability, runtimeInfo, role: 'planner' })

      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('PLANNER_TIMEOUT')), 15_000)
      let out = ''
      try {
        for await (const chunk of this.ctx.llm.stream({ ...adapted.options, signal: controller.signal })) {
          if (chunk?.type === 'text-delta') out += chunk.text ?? ''
          if (chunk?.type === 'block-end' && !out && chunk.block?.type === 'text') out = chunk.block.text ?? ''
        }
      } finally {
        clearTimeout(timer)
      }
      return parsePlannerSubtasks(out, taskText, complexity)
    } catch {
      return null
    }
  }

  async createPlan(session, agent, taskText, turn = 0, options = {}) {
    if (isAutomaticTaskEnvelope(taskText)) {
      return failure('系统自动续跑通知不是用户任务，已忽略且未调用模型', 'IGNORED_INTERNAL_TASK')
    }
    if (options.approved !== true && this.planModeActive(session, agent)) {
      return failure(PLAN_MODE_ACTIVE_MESSAGE, 'PLAN_MODE_ACTIVE')
    }
    const previous = this.record(session)
    if (previous?.running) {
      return failure('已有计划正在执行；请先等待或取消，避免重复请求', 'ACTIVE_PLAN')
    }

    // 唯一硬闸：原始请求要求「先问清楚再开工」时，除非已真实取得用户答复（clarified）
    // 或用户已正式批准方案（approved），任何入口（消息、续跑、release、工具）都不得建计划。
    const originalText = options.originalText ?? taskText
    if (options.approved !== true
      && options.clarified !== true
      && needsClarificationFirst(originalText, { ignoreAnsweredMarker: true })) {
      return failure('需要先向用户澄清后才能开始执行：请先调用 ask_user_question 取得用户明确答复', 'CLARIFICATION_REQUIRED')
    }

    const sessionCwd = options.cwd ?? this.resolveSessionCwd(session, agent)
    const complexity = classifyTask(taskText, options.complexity)

    let plannerModelCalls = 0
    let subtasks = options.subtasks ?? null
    if (!subtasks && options.approvedPlan) {
      subtasks = extractApprovedPlanSubtasks(options.approvedPlan, options.originalAnchor ?? '', complexity)
    } else if (!subtasks && options.useModelPlanner === true && complexity === 'complex') {
      const planned = await this.#tryLightweightModelPlan(agent, taskText, complexity)
      if (planned?.length) {
        subtasks = planned
        plannerModelCalls = 1
      }
    }

    const plan = buildDeterministicPlan({
      sessionId: session.id,
      taskText,
      originalAnchor: options.originalAnchor,
      approvedPlan: options.approvedPlan,
      subtasks,
      cwd: sessionCwd,
      turn,
      complexity,
    })

    const valid = validatePlan(plan)
    if (!valid.ok) return failure(valid.errors.join('；'), 'INVALID_PLAN')

    const priorHistory = previous
      ? [...(Array.isArray(previous.history) ? previous.history : []), { ...serializeRecord(previous), history: [] }].slice(-5)
      : []

    const subtaskCount = plan.stages[0].subtasks.length
    const record = {
      sessionId: session.id,
      plan,
      statuses: createStatuses(plan),
      running: false,
      selection: options.provider && options.model ? { provider: options.provider, model: options.model } : null,
      userImages: extractImageBlocks(options.userImages),
      dispatchedAt: null,
      updatedAt: plan.createdAt,
      errors: [],
      resumeCount: 0,
      revision: 0,
      hold: null,
      cancelled: false,
      clarified: options.clarified === true,
      approved: options.approved === true,
      wokeRoot: false,
      handoffs: [],
      history: priorHistory,
      budget: budgetFor(complexity, { subtaskCount, ...this.budgetOverrides, ...options }),
      usage: emptyUsage(),
      repairCount: 0,
      requestPolicy: {
        plannerModelCalls,
        freeConcurrency: 1,
        autoResume: 0,
        maxChildSteps: MAX_CHILD_SAFETY_STEPS,
        unifiedBudget: true,
        outputPolicy: 'explicit-preference-v3',
      },
    }

    this.rootBudgets.delete(session.id)
    this.pendingClarifications.delete(session.id)
    this.state.records.set(session.id, record)
    this.scheduler.attach(session.id, record, 'coordinator')
    this.scheduler.usage?.prune?.()
    this.scheduler.ledger?.prune?.()

    const stepSummary = plan.stages[0].subtasks.map((item) => `${item.id}:${item.title}`).join('；')
    this.store.append(
      session,
      'workplan',
      `【任务分解】${plan.title}｜${subtaskCount} 个子任务（${stepSummary}）｜规划器调用 ${plannerModelCalls} 次｜请调用 dsh_workplan_dispatch({"mode":"wait"}) 等待结果`,
      {
        kind: 'workplan-plan-v2',
        version: 2,
        planId: plan.planId,
        plan,
        budget: record.budget,
        requestPolicy: record.requestPolicy,
        clarified: record.clarified,
        approved: record.approved,
      },
    )

    const autoDispatch = options.autoDispatch ?? this.autoDispatch
    if (autoDispatch) {
      // 立即拿到派发结果：若被拒绝，把拒绝码回报给模型，不再出现「说在执行、实际没执行」。
      let started = null
      try {
        started = await this.dispatch(session, agent, { mode: 'async', approved: options.approved === true })
      } catch (cause) {
        started = failure(publicFailure(cause).message, 'AUTO_DISPATCH_FAILED')
      }
      if (started && started.ok === false) this.#reportPlanFailure(session, started, null)
    }
    return { ok: true, planId: plan.planId, plan, autoDispatch }
  }

  // 复盘预留只在复盘行确实还跑得起来时成立：
  // 复盘行因上游失败而从未启动时，这部分额度对谁都没有意义，应当还给执行者。
  #syncReviewReserve(record) {
    const budget = record?.budget
    if (!budget) return
    const reviewRows = (record.statuses ?? []).filter((row) => row.kind === 'review' || row.kind === 'recheck')
    if (!reviewRows.length) return
    const stillViable = reviewRows.some((row) => row.status === 'pending' || row.status === 'in_progress' || row.status === 'done')
    budget.activeReviewReserveTokens = stillViable ? (budget.reviewReserveTokens ?? 0) : 0
  }

  updateRow(record, session, row, patch, persist = true) {
    const nextProgress = patch?.progress !== undefined && row.status === 'in_progress' && patch.status === 'in_progress'
      ? Math.max(Number(row.progress) || 0, Number(patch.progress) || 0)
      : patch?.progress
    Object.assign(row, patch, nextProgress !== undefined ? { progress: nextProgress } : {}, {
      revision: (row.revision ?? 0) + 1,
    })
    if (row.status === 'blocked' && row.progress >= 100) {
      row.progress = 85
    }
    record.updatedAt = Date.now()
    this.#syncReviewReserve(record)
    if (persist) {
      this.store.append(session, 'workplan-update', `${row.subtaskId} → ${row.status}`, {
        kind: 'workplan-status-v2',
        version: 2,
        planId: record.plan.planId,
        subtaskId: row.subtaskId,
        status: {
          ...row,
          summary: String(row.summary ?? '').slice(0, 2000),
          report: String(row.report ?? '').slice(0, 12000),
        },
        at: record.updatedAt,
      })
    }
  }

  dispatch(session, agent, options = {}) {
    if (options.approved !== true && this.planModeActive(session, agent)) {
      return Promise.resolve(failure(PLAN_MODE_ACTIVE_MESSAGE, 'PLAN_MODE_ACTIVE'))
    }
    const record = this.record(session)
    if (!record) return Promise.resolve(failure('当前会话还没有工作计划', 'NO_PLAN'))
    if (record.cancelled) return Promise.resolve(failure('计划已取消', 'CANCELLED'))
    if (record.hold) return Promise.resolve(failure('计划已被按住；请先 release', 'HELD'))
    if (record.running) return Promise.resolve({ ok: true, code: 'ALREADY_RUNNING', planId: record.plan.planId })

    const remaining = record.statuses.filter((row) => row.status !== 'done')
    if (!remaining.length) return Promise.resolve({ ok: true, code: 'ALL_DONE', planId: record.plan.planId })

    const resumable = remaining.filter(
      (row) => row.status === 'pending' || (row.status === 'blocked' && canResume(record)),
    )
    if (!resumable.length) {
      return Promise.resolve(failure('剩余子任务已用过续跑额度；请核对失败后手动处理', 'RESUME_EXHAUSTED'))
    }

    const wasResume = remaining.some((row) => row.status === 'blocked')
    // 只有真正执行过的受阻行才消耗续跑额度；「依赖未完成」而从未启动的行不占额度。
    const consumesResume = remaining.some((row) => row.status === 'blocked' && row.startedAt)
    if (consumesResume) record.resumeCount = (record.resumeCount ?? 0) + 1

    record.running = true
    record.wokeRoot = false
    record.dispatchedAt ??= Date.now()
    record.updatedAt = Date.now()

    const isAsync = options.mode === 'async'
    const promise = Promise.resolve().then(() => this.#run(record, session, agent, options.signal, wasResume, isAsync))
    record.dispatchPromise = promise

    promise.finally(() => {
      record.running = false
      record.dispatchPromise = null
      record.updatedAt = Date.now()
      if (this.state.records.get(session.id) === record) {
        this.scheduler.attach(session.id, record, 'coordinator')
      }
    }).catch(() => {})

    if (isAsync) return Promise.resolve({ ok: true, planId: record.plan.planId, mode: 'async', started: true })
    return promise
  }

  async #run(record, session, agent, signal, wasResume = false, notifyIdleRoot = false) {
    for (let idx = 0; idx < record.statuses.length; idx += 1) {
      const row = record.statuses[idx]
      if (record.cancelled || signal?.aborted) break
      if (row.status === 'done') continue
      const subtask = allSubtasks(record.plan).find((item) => item.id === row.subtaskId)
      if (!subtask) continue
      const unmet = (subtask.dependsOn ?? []).filter(
        (id) => record.statuses.find((item) => item.subtaskId === id)?.status !== 'done',
      )
      if (unmet.length) {
        // 依赖受阻时带上依赖行的真实原因，避免用户只看到「依赖未完成：T1」却不知道 T1 怎么了。
        const reasons = unmet.map((id) => {
          const dep = record.statuses.find((item) => item.subtaskId === id)
          const why = dep?.error ? `（原因：${String(dep.error).slice(0, 200)}）` : ''
          return `${id}${why}`
        })
        this.updateRow(record, session, row, {
          status: 'blocked',
          closure: 'blocked',
          blockedKind: 'dependency',
          progress: Math.min(85, row.progress || 0),
          error: `依赖未完成：${reasons.join('；')}`,
          // 从未启动的行不算「完成过」，不写 finishedAt。
          ...(row.startedAt ? { finishedAt: Date.now() } : {}),
        })
        continue
      }
      if (row.status === 'blocked' && record.resumeCount > RESUME_LIMIT) {
        const note = '续跑额度已用完，未再尝试'
        if (!String(row.error ?? '').includes(note)) {
          this.updateRow(record, session, row, { error: row.error ? `${row.error}｜${note}` : note })
        }
        continue
      }
      await this.#executeRow(record, session, agent, row, subtask, signal, 0, new Set())
    }

    record.quality = {
      status: record.statuses.every((row) => row.closure === 'verified') ? 'verified' : 'blocked',
      reasons: record.statuses
        .filter((row) => row.closure !== 'verified')
        .map((row) => `${row.subtaskId}: ${row.error || '未独立核验'}`),
    }

    const snapshot = serializeRecord(record)
    this.store.append(
      session,
      'workplan-result',
      `【部门执行结果】完成 ${snapshot.stats.done}/${snapshot.stats.total}，受阻 ${snapshot.stats.blocked}`,
      {
        kind: 'workplan-dispatch-v2',
        version: 2,
        planId: record.plan.planId,
        at: Date.now(),
        done: snapshot.stats.done,
        total: snapshot.stats.total,
        blocked: snapshot.stats.blocked,
        isResume: Boolean(wasResume),
        resumeCount: record.resumeCount,
        usage: record.usage,
        budget: record.budget,
        quality: record.quality,
        repairCount: record.repairCount,
        partials: record.statuses
          .filter((row) => row.partial)
          .map((row) => ({
            subtaskId: row.subtaskId,
            steps: row.partial.steps,
            toolCalls: row.partial.toolCalls,
            evidenceCount: row.partial.evidenceCount,
            lastText: String(row.partial.lastText ?? '').slice(0, 800),
          })),
      },
    )

    this.#notifyRoot(record, session, agent, snapshot, notifyIdleRoot)

    return { ok: snapshot.deliveryReady, planId: record.plan.planId, ...snapshot }
  }

  addRepair(record, session, summary) {
    const created = appendRepairTask(record, summary, { recheckWithModel: this.recheckWithModel })
    if (!created) return null
    this.store.append(session, 'workplan-repair', '复盘发现问题；追加一次有界修复', {
      kind: 'workplan-repair-v2',
      version: 2,
      planId: record.plan.planId,
      subtask: created.task,
      ...(created.recheck ? { recheckSubtask: created.recheck.task } : {}),
      repairCount: record.repairCount,
      at: Date.now(),
    })
    return created
  }

  async #selection(record, agent, requiresTools = true, subtask, excludedModels = new Set()) {
    const selected = record.selection ?? agent?.model?.current?.()
    if (!selected?.provider || !selected?.model) throw new Error('无法读取当前模型选择')
    if (isOpenRouterProvider(selected.provider)) await this.catalog.load()

    const requiresVision = hasImageContent(record.userImages)
    const baseRole = subtask.kind

    if (!isFreeRoute(this.catalog, selected.provider, selected.model)) {
      const capability = isOpenRouterProvider(selected.provider) ? this.catalog.get(selected.model) : null
      const runtimeInfo = await this.catalog.runtimeInfo(this.ctx, selected.provider, selected.model)
      return {
        ...selected,
        capability,
        runtimeInfo,
        role: baseRole,
        profile: record.budget,
        remainingTokens: remainingFor(record, baseRole),
        clearUnsupportedEffort: true,
        isAutoFreeRouter: false,
      }
    }

    const pool = await this.catalog.discoverFreePool(this.ctx, selected.provider)
    const candidate = await this.catalog.chooseCandidate(this.ctx, {
      pool,
      provider: selected.provider,
      model: selected.model,
      requiresTools,
      requiresVision,
      excludeModels: excludedModels,
      healthy: (provider, model) => this.scheduler.healthy(provider, model),
    })

    if (!candidate) {
      const error = new Error('当前 DSH 中没有健康且支持所需能力的 OpenRouter 免费模型')
      error.code = 'NO_FREE_MODEL'
      throw error
    }

    const runtimeInfo = await this.catalog.runtimeInfo(this.ctx, candidate.provider, candidate.model)
    return {
      ...candidate,
      runtimeInfo,
      role: baseRole,
      profile: record.budget,
      remainingTokens: remainingFor(record, baseRole),
      clearUnsupportedEffort: true,
      isAutoFreeRouter: selected.model === 'openrouter/free',
    }
  }

  #markRepairVerified(record, session, subtask, fixerId) {
    const targetId = subtask.reviewSubtaskId ?? 'T2'
    const review = record.statuses.find((item) => item.subtaskId === targetId)
    if (!review) return
    this.updateRow(record, session, review, {
      status: 'done',
      closure: 'verified',
      qualityStatus: 'verified',
      progress: 100,
      error: null,
      summary: `${review.summary}｜${fixerId} 已完成一次修复并通过质量复检`,
      verification: 'repair-verified',
      finishedAt: Date.now(),
    })
  }

  async #executeRow(record, session, agent, row, subtask, parentSignal, attempt, excludedModels = new Set()) {
    const controller = new AbortController()
    let activation = null
    let selection = null
    const requestedChildId = `wp-${randomUUID()}`
    let activeChildId = requestedChildId
    const planCwd = record.plan?.cwd || this.resolveSessionCwd(session, agent)

    const childState = {
      childId: requestedChildId,
      record,
      session,
      agent,
      row,
      subtask,
      controller,
      activation: null,
      steps: 0,
      consecutiveErrors: 0,
      totalSuccesses: 0,
      failingSignatures: new Map(),
      lastSignature: '',
      repeatFailCount: 0,
      abortError: null,
    }

    try {
      selection = await this.#selection(record, agent, true, subtask, excludedModels)
      if (row.outputTokensRequested) selection.requestedMaxTokens = row.outputTokensRequested

      const schedulerRole = subtask.kind === 'review' || subtask.kind === 'recheck'
        ? 'review'
        : subtask.kind === 'repair'
          ? 'repair'
          : 'executor'
      this.scheduler.attach(requestedChildId, record, schedulerRole)

      const wasInProgress = row.status === 'in_progress'
      this.updateRow(record, session, row, {
        status: 'in_progress',
        closure: 'assigned',
        progress: Math.max(5, Math.min(85, row.progress || 5)),
        startedAt: row.startedAt ?? Date.now(),
        finishedAt: null,
        error: null,
        routedModel: selection.model,
        childId: requestedChildId,
      }, !wasInProgress)

      this.children.set(requestedChildId, childState)

      const agentOpts = childAgentOptions(selection, selection.capability, selection.runtimeInfo, subtask.reasoningEffort)
      const promptBlocks = [
        ...text(buildChildPrompt(record, subtask)),
        ...(subtask.kind === 'recheck' ? [] : (record.userImages ?? [])),
      ]

      activation = await this.ctx.subagents.startActivation({
        provider: 'spawn',
        label: `${subtask.department}:${subtask.id} ${subtask.title}`.slice(0, 120),
        prompt: promptBlocks,
        parent: agent,
        cwd: planCwd,
        childId: requestedChildId,
        agentOptions: agentOpts,
        maxDepth: 1,
        signal: controller.signal,
        delivery: 'caller',
      })

      childState.activation = activation
      if (activation?.childId && activation.childId !== requestedChildId) {
        activeChildId = activation.childId
        childState.childId = activeChildId
        this.children.delete(requestedChildId)
        this.children.set(activeChildId, childState)
        this.scheduler.detach(requestedChildId)
        this.scheduler.attach(activeChildId, record, schedulerRole)
        row.childId = activeChildId
      }

      const result = await waitForResult(activation, parentSignal ?? controller.signal)

      if (childState.abortError) {
        this.#finalizeBlockedRow(record, session, row, {
          reason: childState.abortError.publicMessage || childState.abortError.message,
          parsed: null,
          artifacts: row.artifacts,
          acceptance: row.acceptance,
          salvage: this.#salvageChildWork(record, row, childState, this.#childStreamState(activeChildId, requestedChildId)),
          steps: childState.steps,
          progressFloor: 15,
        })
        return
      }

      const streamState = this.#childStreamState(activeChildId, requestedChildId)
      const realError = streamState?.error ?? null
      const failureText = realError
        ? String(realError.publicMessage || realError.message || '').slice(0, 800)
        : ''
      const parsed = parseEvidence(result, { failureText })
      const childTools = (record.toolEvidence ?? []).filter((item) => item.subtaskId === row.subtaskId)
      const hasMutatingSideEffect = childTools.some((item) => item.mutating)
      const childReadOnly = isReadOnlyContext(record.plan, subtask)

      const truncated = result?.stopReason === 'max-tokens' || result?.stopReason === 'length'
      if (truncated && parsed.empty && !hasMutatingSideEffect && (row.outputRetryCount ?? 0) < 1) {
        const outputTokensRequested = Math.max(agentOpts.maxTokens + 1024, agentOpts.maxTokens * 2)
        this.updateRow(record, session, row, {
          status: 'in_progress',
          closure: 'assigned',
          progress: Math.max(15, Math.min(85, row.progress || 15)),
          outputRetryCount: 1,
          outputTokensRequested,
          error: null,
        }, false)
        await activation?.dispose?.()
        this.children.delete(activeChildId)
        activation = null
        return await this.#executeRow(record, session, agent, row, subtask, parentSignal, attempt, excludedModels)
      }

      if (
        result?.stopReason === 'completed'
        && !/^BLOCKED\b/i.test(parsed.summary)
        && row.closure === 'verified'
        && row.status === 'done'
        && Array.isArray(row.acceptance)
        && row.acceptance.length > 0
      ) {
        const verifiedArts = this.#verifyRowArtifacts(record, row, subtask, row.artifacts, planCwd)
        if (verifiedArts.every((artifact) => artifact.valid) && (!childReadOnly || !hasMutatingSideEffect)) {
          this.scheduler.recordSuccess(selection.provider, selection.model)
          const nextSummary = (!parsed.malformed && parsed.summary) ? parsed.summary : (row.summary || parsed.summary || '已完成并核验通过')
          const nextReport = parsed.report || row.report || nextSummary
          this.updateRow(record, session, row, {
            summary: nextSummary,
            report: nextReport,
            artifacts: verifiedArts,
            progress: 100,
          })
          if ((subtask.kind === 'repair' && !this.recheckWithModel) || subtask.kind === 'recheck') {
            this.#markRepairVerified(record, session, subtask, row.subtaskId)
          }
          return
        }
      }

      const artifacts = this.#verifyRowArtifacts(record, row, subtask, parsed.artifacts, planCwd)
      const invalid = artifacts.filter((artifact) => !artifact.valid)

      if (parsed.blocked || parsed.empty || invalid.length) {
        // 把子代理真实的失败对象（而非只有 stopReason/diagnostic）交给分类器，
        // 否则「预算耗尽」这类真实原因会被压成一句笼统的『任务未能完成』。
        const rawFailure = realError
          ? {
              stopReason: result?.stopReason,
              diagnostic: result?.diagnostic,
              message: realError.message,
              code: realError.code,
              publicMessage: realError.publicMessage,
              failure: realError,
            }
          : { stopReason: result?.stopReason, diagnostic: result?.diagnostic }
        const failInfo = publicFailure(rawFailure)
        const reason = invalid.length
          ? `产物核验失败：${invalid.map((artifact) => artifact.ref).join(', ')}`
          : parsed.malformed && parsed.errorReason
            ? parsed.errorReason
            : parsed.empty
              ? failInfo.message
              : parsed.summary

        if (result?.stopReason === 'error') {
          this.scheduler.recordFailure(selection.provider, selection.model, rawFailure)
        }

        const canPoolFailover = attempt < 1
          && selection.isAutoFreeRouter
          && result?.stopReason === 'error'
          && !hasMutatingSideEffect
          && !record.cancelled
          && !parentSignal?.aborted
          && isFailoverEligible(failInfo.kind)

        if (canPoolFailover) {
          excludedModels.add(selection.model)
          await activation?.dispose?.()
          this.children.delete(activeChildId)
          activation = null
          return await this.#executeRow(record, session, agent, row, subtask, parentSignal, attempt + 1, excludedModels)
        }

        this.#finalizeBlockedRow(record, session, row, {
          reason,
          parsed,
          artifacts,
          acceptance: parsed.acceptance,
          salvage: this.#salvageChildWork(record, row, childState, streamState),
          steps: childState.steps,
          progressFloor: 15,
        })
        if (subtask.kind === 'review' && !parsed.empty) {
          this.addRepair(record, session, parsed.summary)
        }
        return
      }

      const quality = evaluateQuality({ record, row, subtask, parsed, artifacts })
      if (!quality.ok) {
        const reason = quality.reasons.join('；')
        this.updateRow(record, session, row, {
          status: 'blocked',
          closure: 'blocked',
          qualityStatus: 'blocked',
          progress: Math.min(85, row.progress || 25),
          error: reason,
          summary: parsed.summary,
          report: parsed.report ?? row.report ?? '',
          artifacts,
          acceptance: parsed.acceptance,
          verification: 'unverified',
          finishedAt: Date.now(),
        })
        if (subtask.kind === 'review') {
          this.addRepair(record, session, `${parsed.summary}｜${reason}`)
        }
        return
      }

      this.scheduler.recordSuccess(selection.provider, selection.model)
      this.updateRow(record, session, row, {
        status: 'done',
        closure: 'verified',
        qualityStatus: 'verified',
        progress: 100,
        summary: parsed.summary,
        report: parsed.report ?? parsed.summary ?? '',
        artifacts,
        acceptance: parsed.acceptance,
        verification: quality.verification,
        error: null,
        finishedAt: Date.now(),
      })

      if ((subtask.kind === 'repair' && !this.recheckWithModel) || subtask.kind === 'recheck') {
        this.#markRepairVerified(record, session, subtask, row.subtaskId)
      }
    } catch (cause) {
      if (childState.abortError) {
        this.#finalizeBlockedRow(record, session, row, {
          reason: childState.abortError.publicMessage || childState.abortError.message,
          parsed: null,
          artifacts: row.artifacts,
          acceptance: row.acceptance,
          salvage: this.#salvageChildWork(record, row, childState, this.#childStreamState(activeChildId, requestedChildId)),
          steps: childState.steps,
          progressFloor: 15,
        })
        return
      }
      if (record.cancelled || classifyFailure(cause) === 'cancelled') {
        if (row.status === 'in_progress') {
          this.updateRow(record, session, row, {
            status: 'blocked',
            closure: 'blocked',
            progress: Math.min(85, row.progress || 10),
            error: '用户取消计划',
            finishedAt: Date.now(),
          })
        }
        return
      }

      const info = publicFailure(cause)
      if (selection) this.scheduler.recordFailure(selection.provider, selection.model, cause)

      const hasMutatingSideEffect = (record.toolEvidence ?? []).some(
        (item) => item.subtaskId === row.subtaskId && item.mutating,
      )
      const canFailover = attempt < 1
        && selection
        && isFreeRoute(this.catalog, selection.provider, selection.model)
        && !hasMutatingSideEffect
        && !parentSignal?.aborted
        && isFailoverEligible(info.kind)

      if (canFailover) {
        excludedModels.add(selection.model)
        this.updateRow(record, session, row, {
          status: 'in_progress',
          closure: 'assigned',
          progress: Math.max(10, Math.min(85, row.progress || 10)),
          error: `模型连接受阻，自动切换备用免费模型（${info.message}）`,
        }, false)
        await activation?.dispose?.()
        this.children.delete(activeChildId)
        activation = null
        return await this.#executeRow(record, session, agent, row, subtask, parentSignal, attempt + 1, excludedModels)
      }

      this.#finalizeBlockedRow(record, session, row, {
        reason: info.message,
        parsed: null,
        artifacts: row.artifacts,
        acceptance: row.acceptance,
        salvage: this.#salvageChildWork(record, row, childState, this.#childStreamState(activeChildId, requestedChildId)),
        steps: childState.steps,
        progressFloor: 10,
      })
    } finally {
      this.children.delete(requestedChildId)
      this.children.delete(activeChildId)
      this.childStreams.delete(requestedChildId)
      if (activeChildId !== requestedChildId) this.childStreams.delete(activeChildId)
      try { await activation?.dispose?.() } catch { /* settled */ }
      this.scheduler.detach(requestedChildId)
      if (activeChildId !== requestedChildId) this.scheduler.detach(activeChildId)
    }
  }

  async #syncRootFreeEffort(agent) {
    if (typeof agent?.model?.select !== 'function') return
    const sel = agent.model.current?.()
    if (!sel?.provider || !sel?.model || !isOpenRouterProvider(sel.provider)) return
    await this.catalog.load()
    if (!isFreeRoute(this.catalog, sel.provider, sel.model)) return
    const capability = this.catalog.get(sel.model)
    const runtimeInfo = await this.catalog.runtimeInfo(this.ctx, sel.provider, sel.model)
    const effort = selectReasoningEffort(sel.model, 'low', capability, runtimeInfo)
    try {
      agent.model.select({
        ...sel,
        provider: sel.provider,
        model: sel.model,
        reasoningEffort: effort,
      })
    } catch { /* host selection rejected */ }
  }

  prepareRootBudget(session, task, complexity = 'simple', agent = null) {
    const record = {
      plan: { complexity, originalRequest: task },
      budget: budgetFor(complexity, this.budgetOverrides),
      usage: emptyUsage(),
      requestPolicy: { outputPolicy: 'explicit-preference-v3' },
    }
    this.rootBudgets.set(session.id, record)
    this.scheduler.attach(session.id, record, 'coordinator')

    const liveAgent = agent ?? this.ctx?.agents?.get?.(session?.id)
    if (typeof liveAgent?.model?.select === 'function') {
      const sel = liveAgent.model.current?.()
      if (sel?.provider && sel?.model && isFreeRoute(this.catalog, sel.provider, sel.model)) {
        const cap = this.catalog.get(sel.model)
        const effort = selectReasoningEffort(sel.model, 'low', cap, null)
        try {
          liveAgent.model.select({
            ...sel,
            provider: sel.provider,
            model: sel.model,
            reasoningEffort: effort,
          })
        } catch { /* ignore sync select errors */ }
      }
    }
    return record
  }

  #trackChildStream(sessionId, inner) {
    if (!sessionId || !this.children.has(sessionId)) return inner
    const state = this.childStreams.get(sessionId) ?? { text: '', error: null, at: Date.now() }
    state.at = Date.now()
    this.childStreams.set(sessionId, state)
    if (this.childStreams.size > 200) {
      const oldest = [...this.childStreams.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest) this.childStreams.delete(oldest[0])
    }
    return (async function* tracked() {
      try {
        for await (const chunk of inner) {
          if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
            state.text = `${state.text}${chunk.text}`.slice(-8000)
          } else if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
            state.text = `${state.text}${chunk.block.text}`.slice(-8000)
          }
          yield chunk
        }
      } catch (error) {
        state.error = error
        throw error
      }
    })()
  }

  #childStreamState(...ids) {
    for (const id of ids) {
      if (!id) continue
      const state = this.childStreams.get(id)
      if (state) return state
    }
    return null
  }

  // 把子代理已经做过的工作抢救进结果行，避免「跑了 24 步却什么都没留下」。
  #salvageChildWork(record, row, childState, streamState) {
    const tools = (record.toolEvidence ?? []).filter((item) => item.subtaskId === row.subtaskId)
    const evidenceText = compactEvidence(record, [row.subtaskId])
    const lastText = String(streamState?.text ?? '').trim().slice(-4000)
    return {
      steps: Number(childState?.steps) || 0,
      toolCalls: tools.length,
      evidenceCount: tools.length,
      lastText,
      evidenceText,
      rescued: Boolean(evidenceText || lastText),
    }
  }

  // 产物核验：只有「会产出文件」的子任务才要求文件是本次任务期间写出或更新的；
  // 只读/复盘子任务本来就禁止改文件，强制新鲜度会把合法引用判成无效。
  #verifyRowArtifacts(record, row, subtask, list, planCwd) {
    const readOnly = isReadOnlyContext(record.plan, subtask)
    const artifacts = verifyArtifacts(list, planCwd, readOnly ? {} : { notBefore: row.startedAt })
    row.artifactsTruncated = artifacts.truncated ? Number(artifacts.omitted) || 0 : 0
    return artifacts
  }

  // 子代理受阻时，把它在工具调用里真正写下的文件找出来（只作线索展示，不参与质量门禁）：
  // 子代理没有提交 artifacts 时，看板上原本一片空白，用户会以为白干一遍而重做。
  #salvagedArtifactRefs(record, row) {
    const planCwd = record.plan?.cwd || this.cwd
    const notBefore = Number(row.startedAt) || 0
    if (!notBefore) return []
    const tools = (record.toolEvidence ?? []).filter((item) => item.subtaskId === row.subtaskId && item.ok !== false)
    const refs = new Set()
    for (const item of tools) {
      const command = String(item?.command ?? '')
      if (!command) continue
      for (const token of command.split(/[\s"'\x60;|&<>()]+/)) {
        const candidate = token.replace(/[,;：:]+$/, '')
        if (!candidate || candidate.includes('*') || candidate.includes('$') || candidate.includes('\\')) continue
        if (!candidate.includes('/')) continue
        if (!/\.[A-Za-z0-9]{1,10}$/.test(candidate)) continue
        refs.add(candidate)
        if (refs.size >= 20) break
      }
      if (refs.size >= 20) break
    }
    if (!refs.size) return []
    const verified = verifyArtifacts([...refs], planCwd, { notBefore })
    return verified.filter((item) => item.valid).map((item) => item.ref).slice(0, 20)
  }

  #finalizeBlockedRow(record, session, row, input) {
    const { reason, parsed, artifacts, acceptance, salvage, steps, progressFloor } = input
    const head = steps > 0 ? `子代理在第 ${steps} 步中止（${reason}）` : `子代理中止（${reason}）`
    const summary = salvage.rescued
      ? `${head}；已保留 ${salvage.evidenceCount} 条工具证据与部分结论`
      : `${head}；未收集到可保留的工具证据`
    const report = [
      salvage.rescued ? '[已抢救的部分成果]' : '',
      parsed?.report ? String(parsed.report) : '',
      salvage.evidenceText ? `工具证据：\n${salvage.evidenceText}` : '',
      salvage.lastText ? `子代理最后一段可见输出：\n${salvage.lastText}` : '',
    ].filter(Boolean).join('\n\n')
    this.updateRow(record, session, row, {
      status: 'blocked',
      closure: 'blocked',
      progress: Math.min(85, row.progress || progressFloor || 15),
      error: String(reason).slice(0, 1200),
      summary,
      report,
      artifacts: artifacts ?? row.artifacts,
      acceptance: acceptance ?? row.acceptance,
      partial: {
        steps: salvage.steps,
        toolCalls: salvage.toolCalls,
        evidenceCount: salvage.evidenceCount,
        lastText: salvage.lastText,
        artifactRefs: this.#salvagedArtifactRefs(record, row),
      },
      finishedAt: Date.now(),
    })
  }

  #completionMessage(record, snapshot) {
    const { done, total, blocked } = snapshot.stats
    const dependencyBlocked = Number(snapshot.stats?.dependencyBlocked) || 0
    const tail = snapshot.deliveryReady
      ? '请根据已核验的子任务真实结果向用户清晰汇报。'
      : `仍有 ${blocked} 个子任务受阻、未通过核验；请如实向用户说明已完成部分与受阻原因，不得把未核验内容当作已核验成果。`
    const blockedNote = dependencyBlocked > 0 ? `（其中 ${dependencyBlocked} 项因上游未完成从未启动）` : ''
    return `【工作计划已完成】「${record.plan.title}」完成 ${done}/${total}，受阻 ${blocked}${blockedNote}。${tail}`
  }

  #notifyRoot(record, session, agent, snapshot, enabled) {
    if (!enabled || record.cancelled || record.wokeRoot) return
    const message = this.#completionMessage(record, snapshot)
    const liveAgent = agent ?? this.ctx?.agents?.get?.(session?.id)
    if (liveAgent?.status === 'idle' && typeof liveAgent?.followup === 'function') {
      record.wokeRoot = true
      Promise.resolve(liveAgent.followup(text(message))).catch(() => {})
      return
    }
    // 主代理正忙：把完成通知持久化进会话，绝不丢弃（下一轮主代理读到会话即可看到）。
    this.store.append(
      session,
      'workplan',
      '工作计划完成通知已排队',
      { kind: 'workplan-notice-v2', version: 2, code: 'DISPATCH_FINISHED', planId: record.plan.planId, at: Date.now() },
      message,
    )
  }

  #activePendingClarification(sessionId, turn, session) {
    let pending = this.pendingClarifications.get(sessionId)
    if (!pending && session) {
      const restored = this.store.readClarificationState?.(session) ?? null
      if (restored && restored.cancelled !== true && restored.consumed !== true) {
        pending = { ...restored, restored: true }
        this.pendingClarifications.set(sessionId, pending)
      }
    }
    if (!pending) return null
    const age = Date.now() - (Number(pending.createdAt) || 0)
    const registeredTurn = Number(pending.turn) || 0
    const currentTurn = Number(turn) || 0
    const turnGap = registeredTurn > 0 && currentTurn > 0 ? Math.abs(currentTurn - registeredTurn) : 0
    if (age > PENDING_CLARIFICATION_TTL_MS || turnGap > PENDING_CLARIFICATION_MAX_TURN_GAP) {
      this.pendingClarifications.delete(sessionId)
      return null
    }
    return pending
  }

  #requiresClarification(record) {
    if (!record) return false
    if (record.clarified === true || record.approved === true) return false
    return needsClarificationFirst(record.plan?.originalRequest ?? '', { ignoreAnsweredMarker: true })
  }

  async #startClarifiedTask(session, payload, pending, answerText, images) {
    const mergedTask = `${pending.text}\n\n用户确认答复：\n${answerText}`
    const complexity = classifyTask(mergedTask)
    if (complexity === 'simple') {
      this.prepareRootBudget(session, mergedTask, complexity, payload.agent)
      await this.#syncRootFreeEffort(payload.agent)
      return { ok: true }
    }
    const started = await this.createPlan(session, payload.agent, mergedTask, payload.turn, {
      complexity,
      userImages: images,
      clarified: true,
      originalText: pending.text,
    })
    if (started?.ok) return { ok: true }
    this.#reportPlanFailure(session, started, pending, { clarified: true })
    return { ok: false, failure: started }
  }

  #nudgeClarification(session, task) {
    const shown = String(task ?? '').trim().slice(0, 40) || '（空消息）'
    const why = isClarificationControlText(task)
      ? `「${shown}」只是操作指令，不包含任何澄清信息`
      : `「${shown}」没有提供可执行的澄清信息`
    this.store.append(
      session,
      'workplan',
      `上一条请求明确要求「先向用户澄清再开始」，而${why}。请先调用 ask_user_question 提出具体问题（例如：要哪个标的或范围、要哪个时间区间、要什么形式的交付），拿到明确答复后再开始执行；在此之前插件不会创建或派发任何子任务。`,
      { kind: 'workplan-notice-v2', version: 2, code: 'CLARIFICATION_REQUIRED', at: Date.now() },
    )
  }

  #reportPlanFailure(session, started, pending, options = {}) {
    if (pending?.failureReported === true) return
    if (pending) pending.failureReported = true
    const code = String(started?.code ?? 'PLAN_START_FAILED')
    const reason = String(started?.error ?? '未知原因').slice(0, 400)
    this.ctx.logger?.info?.(`dsh-workplan: plan not started (${code}): ${reason}`)
    const prefix = options.clarified === true ? '已收到用户澄清答复，但工作计划未能启动' : '工作计划未能启动'
    const suffix = options.clarified === true ? '澄清记录已保留，可重试。' : '可修正后重新派发。'
    this.store.append(
      session,
      'workplan',
      `${prefix}（${code}）：${reason}。${suffix}`,
      { kind: 'workplan-notice-v2', version: 2, code, at: Date.now() },
    )
  }

  async onPreStep(payload, next) {
    const decision = await next()
    const session = payload.agent?.session
    this.store.flush(session)
    if (decision.kind === 'reject') return decision

    const child = session?.id ? this.children.get(session.id) : null
    if (child) {
      child.steps = Math.max(child.steps + 1, Number(payload.step) || 1)
      if (child.abortError) {
        this.updateRow(child.record, child.session, child.row, {
          status: 'blocked',
          closure: 'blocked',
          progress: Math.min(85, child.row.progress || 15),
          error: child.abortError.publicMessage || child.abortError.message,
          finishedAt: Date.now(),
        })
        child.controller.abort(child.abortError)
        return { kind: 'reject' }
      }
      if (payload.step > MAX_CHILD_SAFETY_STEPS) {
        const fuseErr = new Error(STEP_LIMIT_MESSAGE)
        fuseErr.code = 'WORKPLAN_CHILD_STEP_LIMIT'
        fuseErr.publicMessage = STEP_LIMIT_MESSAGE
        child.abortError = fuseErr
        this.updateRow(child.record, child.session, child.row, {
          status: 'blocked',
          closure: 'blocked',
          progress: Math.min(85, child.row.progress || 80),
          error: STEP_LIMIT_MESSAGE,
          finishedAt: Date.now(),
        })
        child.controller.abort(fuseErr)
        return { kind: 'reject' }
      }
      if (child.row.status === 'in_progress') {
        child.row.progress = Math.min(85, Math.max(child.row.progress ?? 5, 10 + child.steps * 5))
        child.record.updatedAt = Date.now()
      }
    }

    if (!session?.id || session.header?.parentSession || session.header?.origin === 'subagent' || !this.autoDispatch) {
      return decision
    }

    if (this.planModeActive(session, payload.agent)) {
      const latestInPlanMode = extractLatestUserTurn(payload.messages, false)
      // 锚点只登记一次：后续的「好，执行吧」这类批准语不得把用户最初的要求顶掉，
      // 否则只读与领域判定会按批准语重新计算。
      if (!this.planModeTasks.has(session.id)
        && latestInPlanMode.text
        && (shouldPlanTask(latestInPlanMode.text) || hasWorkIntent(latestInPlanMode.text))) {
        this.planModeTasks.set(session.id, latestInPlanMode)
      }
      return decision
    }

    const pendingClarification = this.#activePendingClarification(session.id, payload.turn, session)
    if (pendingClarification?.answered) {
      const started = await this.#startClarifiedTask(
        session,
        payload,
        pendingClarification,
        pendingClarification.answerText,
        pendingClarification.images ?? [],
      )
      if (started.ok) {
        this.pendingClarifications.delete(session.id)
        this.#persistClarification(session, { consumed: true, at: Date.now() })
      }
      return decision
    }

    if (payload.step !== 1) return decision

    const { text: task, images } = extractLatestUserTurn(payload.messages, true)
    if (!task || isAutomaticTaskEnvelope(task)) return decision

    if (pendingClarification && !pendingClarification.answered) {
      if (isClarificationCancelText(task)) {
        this.pendingClarifications.delete(session.id)
        this.#persistClarification(session, { cancelled: true, at: Date.now() })
        return decision
      }
      if (!isSubstantiveClarificationAnswer(task)) {
        // 「重试 / 继续 / 好的 / ok」不含任何澄清信息：保留待澄清项，并提醒模型先向用户提问。
        this.#nudgeClarification(session, task)
        return decision
      }
      const started = await this.#startClarifiedTask(
        session,
        payload,
        pendingClarification,
        task,
        [...(pendingClarification.images ?? []), ...(images ?? [])],
      )
      if (started.ok) {
        this.pendingClarifications.delete(session.id)
        this.#persistClarification(session, { consumed: true, at: Date.now() })
      }
      return decision
    }

    if (!this.approvalStarts.has(session.id)) {
      this.planModeTasks.delete(session.id)
    }

    const record = this.record(session)
    if (isContinuationText(task) && record && !record.running) {
      if (this.#requiresClarification(record)) {
        this.pendingClarifications.set(session.id, {
          text: record.plan?.originalRequest ?? task,
          images: record.userImages ?? [],
          answered: false,
          answerText: '',
          createdAt: Date.now(),
          turn: Number(payload.turn) || 0,
        })
        this.#persistClarification(session, this.pendingClarifications.get(session.id))
        this.#nudgeClarification(session, task)
        return decision
      }
      Promise.resolve(this.dispatch(session, payload.agent, { mode: 'async', signal: payload.signal })).then(
        (result) => {
          if (result && result.ok === false) this.#reportPlanFailure(session, result)
        },
        () => {},
      )
      return decision
    }

    if (shouldPlanTask(task) && (!record || (!record.running && (!isSameTask(record, task) || record.cancelled)))) {
      if (needsClarificationFirst(task, { ignoreAnsweredMarker: true })) {
        this.pendingClarifications.set(session.id, {
          text: task,
          images,
          answered: false,
          answerText: '',
          createdAt: Date.now(),
          turn: Number(payload.turn) || 0,
        })
        this.#persistClarification(session, this.pendingClarifications.get(session.id))
        return decision
      }
      const complexity = classifyTask(task)
      if (complexity === 'simple') {
        this.prepareRootBudget(session, task, complexity, payload.agent)
        await this.#syncRootFreeEffort(payload.agent)
      } else {
        const started = await this.createPlan(session, payload.agent, task, payload.turn, {
          complexity,
          userImages: images,
        })
        // 失败必须让用户看见：否则模型会说「已拆解执行」，而实际上什么都没发生。
        if (started && started.ok === false) this.#reportPlanFailure(session, started)
      }
    }
    return decision
  }

  async onRequest(payload, next) {
    const config = await next()
    const session = payload.agent?.session
    const sessionId = session?.id ?? config.sessionId
    const binding = this.scheduler.contextFor(sessionId)
    const record = binding?.record
    const profile = record?.budget
    if (!profile) return config

    const role = binding.role === 'review' || binding.role === 'verifier'
      ? 'verifier'
      : binding.role === 'repair'
        ? 'repair'
        : binding.role === 'executor'
          ? 'executor'
          : 'root'

    let capability = null
    if (isOpenRouterProvider(config?.provider)) {
      await this.catalog.load()
      capability = this.catalog.get(config.model)
    }
    const runtimeInfo = await this.catalog.runtimeInfo(this.ctx, config.provider, config.model)
    const runtimeDefault = Math.floor(Number(runtimeInfo?.defaultMaxTokens))
    const canSelectOnAgent = typeof payload.agent?.model?.select === 'function'
    const freeRoute = isFreeRoute(this.catalog, config.provider, config.model)

    if (role === 'root') {
      const simpleRoot = this.rootBudgets.has(sessionId)
      const legacyOutputCap = record?.requestPolicy?.outputPolicy !== 'explicit-preference-v3'
        && (config.maxTokens === profile.maxOutputTokens || config.maxTokens === 2048 || config.maxTokens === 3072)
        && runtimeDefault > config.maxTokens

      if ((!simpleRoot || !freeRoute) && config.maxTokens === undefined) {
        return { ...config }
      }

      let nextConfig
      if (legacyOutputCap) {
        nextConfig = { ...config, maxTokens: runtimeDefault }
      } else {
        const budget = resolveBudget({
          capability,
          runtimeInfo,
          role: 'root',
          profile: simpleRoot ? profile : undefined,
          isSimpleFreeRoot: simpleRoot && freeRoute,
          requestedMaxTokens: config.maxTokens,
          remainingTokens: undefined,
        })
        nextConfig = { ...config, maxTokens: budget.maxTokens }
      }

      if (!canSelectOnAgent && simpleRoot && freeRoute) {
        const effort = selectReasoningEffort(config.model, 'low', capability, runtimeInfo)
        if (effort) nextConfig.reasoningEffort = effort
        else delete nextConfig.reasoningEffort
      }
      return nextConfig
    }

    // 输出上限必须先给「本次请求的输入成本」留出位置：
    // 把「全部剩余额度」直接当输出上限，会让每一次请求必然超限（与 usage.js 的统一口径一致）。
    const roleRemaining = remainingFor(record, role)
    const estimatedInputCost = this.scheduler.usage.estimateNextInputCost(config?.provider, config?.model)
    const affordableOutput = Number.isFinite(roleRemaining) && Number.isFinite(estimatedInputCost)
      ? Math.max(0, roleRemaining - estimatedInputCost)
      : roleRemaining
    const budget = resolveBudget({
      capability,
      runtimeInfo,
      role,
      profile,
      requestedMaxTokens: config.maxTokens,
      remainingTokens: affordableOutput,
      reasoningEffort: config.reasoningEffort,
    })

    const nextConfig = { ...config, maxTokens: budget.maxTokens }
    return nextConfig
  }

  onStream(options, next) {
    // 绝不把 maxTokens ≤ 0 的请求真正发给上游：插件自己判定预算已耗尽时直接以预算错误拒绝，
    // 不依赖宿主是否会把 0 透传成实际请求。
    const binding = this.scheduler.contextFor(options?.sessionId)
    if (Number(options?.maxTokens) <= 0 && binding?.record && remainingFor(binding.record) <= 0) {
      const error = new Error('工作计划 Token 预算已耗尽，未发送新请求')
      error.code = 'WORKPLAN_BUDGET_EXCEEDED'
      error.publicMessage = error.message
      return (async function* refuse() { throw error })()
    }
    // 子代理上下文膨胀的唯一安全子集：只裁剪超大的工具输出，不整体压缩。
    // 估算与实际发送用的是同一份裁剪后内容，账本不会因为「估大了」而提前掐死子代理。
    const childBound = binding?.record && binding.role !== 'root' && binding.role !== 'coordinator'
    if (childBound) {
      const capped = capOversizedToolOutputs(options?.messages)
      if (capped) options.messages = capped
    }
    // 「最后一次交付」必须真的收尾：预判这次请求会被放行成最终答复时，
    // 在请求末尾追加收尾指令（追加在末尾不改动前缀，宿主的提示缓存不会因此失效）。
    const ledger = this.scheduler.usage
    const isFinalAnswer = ledger.preflight(options)?.finalAnswer === true
    const requestOptions = isFinalAnswer ? withFinalAnswerDirective(options) : options
    const inner = this.scheduler.stream(requestOptions, next, {
      serialized: isFreeRoute(this.catalog, options.provider, options.model),
    })
    const tracked = this.#trackChildStream(options?.sessionId, inner)
    if (!isFinalAnswer) return tracked
    // 放行的收尾请求如果什么都没写出来（模型又去干活了），归还这次机会：
    // 否则子代理会在没有正文的情况下被掐断，全部成果随子任务一起丢失。
    const sessionId = options?.sessionId
    return (async function* watched() {
      let visible = false
      try {
        for await (const chunk of tracked) {
          if (chunk?.type === 'text-delta' && String(chunk?.text ?? '').trim()) visible = true
          if (chunk?.type === 'block-end' && chunk?.block?.type === 'text' && String(chunk.block?.text ?? '').trim()) visible = true
          yield chunk
        }
      } finally {
        if (!visible) ledger.refundFinalAnswer(sessionId)
      }
    })()
  }

  async onToolPreExecute(exec, next) {
    const decision = await next()
    if (decision.kind !== 'allow') return decision
    const session = exec.agent?.session
    const toolName = String(exec.name ?? '').trim()

    const child = session?.id ? this.children.get(session.id) : null
    if (child) {
      if (toolName === 'send_message' || toolName === 'subagent' || toolName === 'subagent_fork' || toolName === 'workflow') {
        return {
          kind: 'deny',
          reason: '当前为单层工作计划受控子代理，无需也不允许调用 send_message 或继续派生子代理；请直接在最终回复正文中写出完整成果并在末尾附上 WORKPLAN_EVIDENCE 证据块。',
        }
      }
      const childReadOnly = isReadOnlyContext(child.record.plan, child.subtask)
      if (childReadOnly && isMutatingTool(toolName)) {
        return {
          kind: 'deny',
          reason: '当前子任务处于只读保护模式（或只读独立复核角色），严禁创建、修改或删除任何文件。',
        }
      }
    }

    const record = session ? this.record(session) : null
    const root = session && !session.header?.parentSession && session.header?.origin !== 'subagent'
    if (root && record?.running && ROOT_DENIED_TOOLS_WHILE_RUNNING.has(toolName)) {
      return {
        kind: 'deny',
        reason: '工作计划正在执行；主代理不能与子代理重复修改或并发执行命令。请使用 dsh_workplan_dispatch(mode:"wait") 等待，或使用 dsh_workplan_status 查看进度。',
      }
    }
    return decision
  }

  onToolResult(exec, result) {
    const session = exec?.agent?.session
    const child = session?.id ? this.children.get(session.id) : null
    if (child) {
      const ev = recordToolEvidence(child.record, child.row, exec, result)
      const rawArgs = typeof exec?.arguments === 'string'
        ? exec.arguments
        : JSON.stringify(exec?.arguments ?? {})
      const sig = `${exec?.name ?? ''}:${rawArgs.slice(0, 400)}`

      if (ev?.ok) {
        child.consecutiveErrors = 0
        child.totalSuccesses += 1
        child.repeatFailCount = 0
        child.lastSignature = ''
      } else {
        child.consecutiveErrors += 1
        if (sig === child.lastSignature) child.repeatFailCount += 1
        else {
          child.lastSignature = sig
          child.repeatFailCount = 1
        }
        const sigCount = (child.failingSignatures.get(sig) ?? 0) + 1
        child.failingSignatures.set(sig, sigCount)

        if (child.repeatFailCount >= 3 || sigCount >= 3 || (child.consecutiveErrors >= 3 && child.totalSuccesses === 0)) {
          const stallErr = new Error(STALL_ERROR_MESSAGE)
          stallErr.code = 'WORKPLAN_CHILD_STALL'
          stallErr.publicMessage = STALL_ERROR_MESSAGE
          child.abortError = stallErr
          // 瞬态标注：紧随其后的中止分支会以 persist=true 持久化同一行。
          this.updateRow(child.record, child.session, child.row, { error: STALL_ERROR_MESSAGE }, false)
          child.controller.abort(stallErr)
        }
      }
    }

    const root = session && !session.header?.parentSession && session.header?.origin !== 'subagent'
    if (!root) return

    if (exec?.name === ASK_USER_QUESTION && result?.isError === false && this.pendingClarifications.has(session.id)) {
      const pending = this.pendingClarifications.get(session.id)
      const answerText = extractClarificationAnswer(exec, result)
      // 只有拿到真实答复才算「已澄清」；兜底串或空答复不得放行。
      if (answerText && answerText !== CLARIFICATION_FALLBACK_ANSWER) {
        pending.answered = true
        pending.answerText = answerText
        this.#persistClarification(session, { ...pending })
      } else {
        // 没读到用户的真实选择：明确请用户再答一次，
        // 否则插件既不建计划也不吭声，用户只能干等。
        this.store.append(
          session,
          'workplan',
          '未能读取到澄清答复内容，请让用户重新回答一次',
          { kind: 'workplan-notice-v2', version: 2, code: 'CLARIFICATION_ANSWER_UNREADABLE', at: Date.now() },
        )
      }
      return
    }

    if (!this.autoDispatch) return
    const approval = approvedPlanCall(exec, result)
    if (!approval) return
    if (approval.callId && this.approvedCallIds.has(approval.callId)) return
    if (approval.callId) {
      this.approvedCallIds.add(approval.callId)
      if (this.approvedCallIds.size > 100) {
        this.approvedCallIds.delete(this.approvedCallIds.values().next().value)
      }
    }

    const saved = this.planModeTasks.get(session.id)
    const fallback = saved ? null : latestHumanTurnFromSession(session)
    const originalText = typeof saved === 'string' ? saved : (saved?.text || fallback?.text || '')
    const originalImages = Array.isArray(saved?.images) ? saved.images : (fallback?.images ?? [])

    this.startApprovedPlan(
      session,
      exec.agent,
      approval.plan,
      originalText,
      exec?.log?.turn ?? 0,
      originalImages,
    ).catch(() => {})
  }

  startApprovedPlan(session, agent, plan, original = '', turn = 0, userImages = []) {
    const existing = this.approvalStarts.get(session.id)
    if (existing) return existing

    const classificationText = `${original}\n${plan}`
    if (!hasWorkIntent(classificationText)) {
      this.ctx.logger?.info?.('dsh-workplan: approved plan skipped, no executable work intent in plan or original request')
      return Promise.resolve(failure('已批准方案不需要自动工作计划', 'PLAN_NOT_REQUIRED'))
    }

    const releaseNotices = this.store.defer(session)
    const promise = (async () => {
      try {
        const complexity = classifyTask(classificationText)
        const started = await this.createPlan(session, agent, approvedTaskText(plan, original), turn, {
          complexity,
          approved: true,
          approvedPlan: plan,
          originalAnchor: original,
          userImages,
        })
        if (started?.ok) this.ctx.logger?.info?.(`dsh-workplan: approved plan started ${started.planId}`)
        return started
      } catch (cause) {
        const info = publicFailure(cause)
        this.ctx.logger?.warn?.(`dsh-workplan: approved plan start failed: ${info.detail}`)
        return failure(info.message, 'APPROVED_PLAN_START_FAILED')
      } finally {
        this.planModeTasks.delete(session.id)
        setImmediate(releaseNotices)
      }
    })()

    this.approvalStarts.set(session.id, promise)
    promise.finally(() => {
      if (this.approvalStarts.get(session.id) === promise) this.approvalStarts.delete(session.id)
    }).catch(() => {})
    return promise
  }

  async cancel(session, _agent) {
    const record = this.record(session)
    if (!record) return failure('当前会话还没有工作计划', 'NO_PLAN')
    record.cancelled = true
    record.updatedAt = Date.now()
    const inFlight = record.dispatchPromise

    for (const [childId, child] of this.children) {
      if (child.record !== record) continue
      const cancelErr = new Error('WORKPLAN_CANCELLED')
      cancelErr.code = 'WORKPLAN_CANCELLED'
      child.controller.abort(cancelErr)
      try {
        this.ctx.subagents.interrupt(childId, { kind: 'ancestor', agent: child.agent })
      } catch { /* best effort */ }
      if (child.row.status === 'in_progress') {
        this.updateRow(record, session, child.row, {
          status: 'blocked',
          closure: 'blocked',
          progress: Math.min(85, child.row.progress || 10),
          error: '用户取消计划',
          finishedAt: Date.now(),
        })
      }
    }

    await inFlight?.catch(() => {})
    this.store.append(session, 'workplan-cancel', '计划已取消', {
      kind: 'workplan-cancel-v2',
      version: 2,
      planId: record.plan.planId,
      at: Date.now(),
    })
    return { ok: true, planId: record.plan.planId, cancelled: true }
  }

  hold(session, hold) {
    const record = this.record(session)
    if (!record) return failure('当前会话还没有工作计划', 'NO_PLAN')
    record.hold = hold ?? { reason: 'manual', at: Date.now() }
    record.updatedAt = Date.now()
    this.store.append(session, 'workplan-hold', '计划已按住', {
      kind: 'workplan-hold-v2',
      version: 2,
      planId: record.plan.planId,
      hold: record.hold,
      at: record.updatedAt,
    })
    return { ok: true, held: true }
  }

  release(session, agent) {
    const record = this.record(session)
    if (!record) return failure('当前会话还没有工作计划', 'NO_PLAN')
    if (!record.hold) return failure('计划没有被按住', 'NOT_HELD')
    record.hold = null
    record.updatedAt = Date.now()
    this.store.append(session, 'workplan-release', '计划已放行', {
      kind: 'workplan-release-v2',
      version: 2,
      planId: record.plan.planId,
      at: record.updatedAt,
    })
    return this.dispatch(session, agent, { mode: 'async' })
  }

  async send(_session, agent, args) {
    const childId = String(args?.sessionId ?? args?.childId ?? '')
    const message = String(args?.message ?? args?.instruction ?? '').trim()
    if (!childId || !message) return failure('sessionId 与 message 均为必填', 'INVALID_ARGUMENT')
    try {
      const messageId = await this.ctx.subagents.sendMessage(
        agent,
        childId,
        text(message),
        { signal: args.signal ?? new AbortController().signal },
      )
      return { ok: true, messageId }
    } catch (cause) {
      return failure(publicFailure(cause).message, 'DELIVERY_FAILED')
    }
  }

  async childAction(session, args) {
    for (const child of this.children.values()) {
      if (child.childId !== session?.id) continue
      if (args.action === 'escalate') {
        this.updateRow(child.record, child.session, child.row, {
          status: 'blocked',
          closure: 'escalated',
          progress: Math.min(85, child.row.progress || 20),
          error: String(args.question ?? '子代理请求指示'),
          finishedAt: Date.now(),
        })
        return { ok: true, subtaskId: child.row.subtaskId, closure: 'escalated' }
      }
      if (args.action === 'verify') {
        const planCwd = child.record.plan?.cwd || this.cwd
        const subtask = allSubtasks(child.record.plan).find((item) => item.id === child.row.subtaskId)
        const artifacts = this.#verifyRowArtifacts(child.record, child.row, subtask, args.artifacts, planCwd)
        const quality = evaluateQuality({
          record: child.record,
          row: child.row,
          subtask,
          artifacts,
          parsed: { acceptance: args.acceptance ?? [] },
        })
        const passed = quality.ok && args.allPassed !== false
        this.updateRow(
          child.record,
          child.session,
          child.row,
          passed
            ? {
                status: 'done',
                closure: 'verified',
                qualityStatus: 'verified',
                progress: 100,
                verification: quality.verification,
                artifacts,
                acceptance: args.acceptance ?? [],
                error: null,
                finishedAt: Date.now(),
              }
            : {
                status: 'blocked',
                closure: 'blocked',
                qualityStatus: 'blocked',
                progress: Math.min(85, child.row.progress || 25),
                error: quality.reasons.join('；') || '核验未通过或产物无效',
                artifacts,
                finishedAt: Date.now(),
              },
        )
        return { ok: passed, passed, artifacts }
      }
      return {
        ok: true,
        direct: true,
        selfEffortAccepted: args.self_effort ?? args.reasoningEffort ?? null,
      }
    }
    return failure('当前子会话不属于正在执行的工作计划', 'NOT_CHILD_SESSION')
  }

  dispose() {
    for (const child of this.children.values()) {
      child.controller.abort(new Error('WORKPLAN_DISPOSED'))
    }
    this.children.clear()
    this.planModeTasks.clear()
    this.pendingClarifications.clear()
    this.approvedCallIds.clear()
    this.approvalStarts.clear()
  }
}
