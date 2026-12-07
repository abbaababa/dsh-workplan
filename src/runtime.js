import { OpenRouterCatalog } from './catalog.js'
import { WorkplanEngine } from './engine.js'
import { allSubtasks, createStatuses, isSameTask, validatePlan } from './plan.js'
import { RequestScheduler } from './scheduler.js'
import { applyHardeningHeaders, SessionStore, trimPlansPayload, verifyArtifacts } from './store.js'
import { isReadOnlyContext } from './quality.js'
import { budgetFor } from './usage.js'

export const ENGINE_REVISION = '7.3.1-clarify-hardening'

// 工具可调预算的硬上限：防止模型把闸门整个关掉。
const MAX_REQUESTS_CEILING = 96
const MAX_TOTAL_TOKENS_CEILING = budgetFor('complex', { subtaskCount: 6 }).maxTotalTokens
const VALID_ROW_STATUSES = new Set(['pending', 'in_progress', 'done', 'blocked', 'paused'])

function formatStatusLine(row) {
  const parts = [`[${row.subtaskId}] ${row.title || row.subtaskId}（${row.status || 'pending'}）`]
  if (Array.isArray(row.artifacts) && row.artifacts.length > 0) {
    const validRefs = row.artifacts.map((a) => `${a.ref || a.path || ''}${a.valid ? '✓' : '✗'}`).filter(Boolean)
    if (validRefs.length > 0) parts.push(`产物：${validRefs.join(', ')}`)
  }
  if (row.status === 'blocked' && row.error) {
    parts.push(`受阻原因：${row.error}`)
  }
  if (row.partial && Number(row.partial.evidenceCount) > 0) {
    parts.push(`已抢救：${row.partial.evidenceCount} 条工具证据（${Number(row.partial.steps) || 0} 步）`)
  }
  if (Array.isArray(row.partial?.artifactRefs) && row.partial.artifactRefs.length > 0) {
    parts.push(`已抢救产物线索：${row.partial.artifactRefs.slice(0, 10).join('、')}`)
  }
  if (Number(row.artifactsTruncated) > 0) {
    parts.push(`另有 ${Number(row.artifactsTruncated)} 个产物未核验（超出单次核验上限）`)
  }
  const body = String(row.report || row.summary || '').trim()
  if (body) {
    parts.push(`结论：\n${body.slice(0, 5000)}`)
  }
  return parts.join('\n')
}

function resultText(value) {
  if (!value) return '操作已完成'
  // 错误与统计同时存在时两者都要保留：只有错误会丢掉「已完成多少 / 受阻原因」。
  if (value.stats) {
    let usagePart = ''
    if (value.usage && value.budget) {
      const billed = Number(value.usage.billedTokens ?? value.usage.totalTokens ?? 0) || 0
      const inflight = Math.max(0, Number(value.usage.estimatedTokens) || 0)
      // 实测 = 已结算部分（只增不减）；在途预留 = 尚未结算的保守估算。
      const settled = Math.max(0, billed - inflight)
      const cacheRead = Number(value.usage.cacheReadTokens) || 0
      const cachePart = cacheRead > 0 ? `，缓存命中 ${cacheRead}（按 0.15 折算）` : ''
      const exhausted = value.usage.budgetExhausted === true ? '｜预算已耗尽（未发送新请求）' : ''
      const requestPart = `｜请求 ${value.usage.requests}/${value.budget.maxRequests}${exhausted}`
      // 没有在途预留时保持原有简洁口径；一旦有在途预留就拆开显示，避免把估算当实测、
      // 也避免结算后数字看起来「倒退」。
      usagePart = inflight > 0
        ? `｜有效 Token 实测 ${settled} · 在途预留 ${inflight} / 上限 ${value.budget.maxTotalTokens}${cachePart}${requestPart}`
        : `｜有效 Token ${settled}/${value.budget.maxTotalTokens}（${value.usage.source === 'actual' ? '实测' : '含估算'}${cachePart}）${requestPart}`
    }
    const header = `完成 ${value.stats.done}/${value.stats.total}；进行中 ${value.stats.inProgress}；受阻 ${value.stats.blocked}${usagePart}${value.deliveryReady ? '｜✓ 证据已核验' : '｜尚未全部核验'}`
    const details = Array.isArray(value.statuses) && value.statuses.length > 0 && value.code !== 'STILL_RUNNING'
      ? value.statuses.map(formatStatusLine).filter(Boolean).join('\n\n')
      : ''
    const errorLine = value.error ? `⚠ ${String(value.error)}` : ''
    return [errorLine, header, details].filter(Boolean).join('\n\n')
  }
  if (value.error) return String(value.error)
  if (value.text) return String(value.text)
  if (value.summary) return String(value.summary)
  if (value.ok) return '操作已完成'
  return JSON.stringify(value ?? {}).slice(0, 1000)
}

function defineTool(name, description, properties, required, execute) {
  return {
    name,
    description,
    parameters: { type: 'object', properties, required: required ?? [], additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: resultText(value) }],
    },
    execute,
  }
}

// 每个会话同时只有一个计划，因此不再暴露被忽略的 planId/subtaskId 过滤参数。
const subtaskIdArg = { subtaskId: { type: 'string' } }

export function createDispatchTool(runtime) {
  return defineTool(
    'dsh_workplan_dispatch',
    '派发或等待当前工作计划。免费模型自动串行限流；缺省 async 立即返回；wait 默认最多等待 4 分钟而不取消后台任务。',
    {
      mode: { type: 'string', enum: ['async', 'wait'] },
      task: { type: 'string', description: '没有计划时，用该原始任务创建确定性计划；不调用规划器模型。' },
      provider: { type: 'string', description: '可选：本次计划的模型提供商，不修改用户默认选择。' },
      model: { type: 'string', description: '可选：本次计划的模型 ID，需与 provider 同时提供。' },
      complexity: { type: 'string', enum: ['auto', 'simple', 'standard', 'complex'] },
      maxRequests: { type: 'integer', minimum: 1, maximum: MAX_REQUESTS_CEILING },
      maxTotalTokens: { type: 'integer', minimum: 1000, maximum: MAX_TOTAL_TOKENS_CEILING },
      tokenBudget: { type: 'integer', minimum: 1000, maximum: MAX_TOTAL_TOKENS_CEILING },
      startPhases: { type: 'object', description: '旧版兼容字段；仅留痕。' },
    },
    [],
    (args, exec) => runtime.dispatch(exec.agent.session, exec.agent, args),
  )
}

export function createStatusTool(runtime) {
  return defineTool(
    'dsh_workplan_status',
    '只读查看当前计划、子任务进度、模型健康度与真实验收状态。等待在途任务请优先用 dispatch(mode:"wait")。',
    {},
    [],
    (_args, exec) => runtime.status(exec.agent.session),
  )
}

export function createUpdateTool(runtime) {
  return defineTool(
    'dsh_workplan_update',
    '核对结果后更新子任务记录；也可向执行中的子会话下达补充指示。人工标记 done 不会绕过质量核验。',
    {
      ...subtaskIdArg,
      status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked', 'paused'] },
      note: { type: 'string' },
      instruction: { type: 'string' },
      verification: { type: 'string' },
      acceptance: { type: 'array', items: { type: 'object' } },
      artifacts: { type: 'array', items: { type: 'object' }, description: '提交的产物会先做本地存在性与工作目录校验再入库。' },
      sessionId: { type: 'string' },
      reopen: { type: 'boolean', description: '把已完成子任务改回进行中/待办时必须显式传 true。' },
    },
    ['subtaskId', 'status'],
    (args, exec) => runtime.update(exec.agent.session, exec.agent, args),
  )
}

export function createCancelTool(runtime) {
  return defineTool(
    'dsh_workplan_cancel',
    '取消当前计划并等待活跃子代理安全停机；不会把未完成项伪报完成。',
    {},
    [],
    (args, exec) => runtime.cancel(exec.agent.session, exec.agent, args),
  )
}

export function createReplanTool(runtime) {
  return defineTool(
    'dsh_workplan_replan',
    '需求变化时取消、替换或新增子任务（保留未改动子任务的已完成状态）；修改后可重新 dispatch。',
    {
      ...subtaskIdArg,
      action: { type: 'string', enum: ['cancel', 'replace', 'add'] },
      subtask: { type: 'object' },
    },
    ['action'],
    (args, exec) => runtime.replan(exec.agent.session, exec.agent, args),
  )
}

export function createHoldTool(runtime) {
  return defineTool(
    'dsh_workplan_hold',
    '按住计划，阻止新的派发。',
    { reason: { type: 'string' } },
    [],
    (args, exec) => runtime.hold(exec.agent.session, args),
  )
}

export function createReleaseTool(runtime) {
  return defineTool(
    'dsh_workplan_release',
    '解除按住并异步恢复派发。',
    {},
    [],
    (_args, exec) => runtime.release(exec.agent.session, exec.agent),
  )
}

export function createFollowupTool(runtime) {
  return defineTool(
    'dsh_workplan_followup',
    '给直接子会话补发一条收尾说明。',
    { sessionId: { type: 'string' }, message: { type: 'string' } },
    ['sessionId', 'message'],
    (args, exec) => runtime.send(exec.agent.session, exec.agent, args),
  )
}

export function createInstructTool(runtime) {
  return defineTool(
    'dsh_workplan_instruct',
    '向执行中的子会话发送明确指示。',
    { sessionId: { type: 'string' }, subtaskId: { type: 'string' }, instruction: { type: 'string' } },
    ['instruction'],
    (args, exec) => runtime.instruct(exec.agent.session, exec.agent, args),
  )
}

export function createEscalateTool(runtime) {
  return defineTool(
    'dsh_workplan_escalate',
    '子代理遇阻时上报一个需要主代理或用户决定的明确问题。',
    { question: { type: 'string' }, subtaskId: { type: 'string' } },
    ['question'],
    (args, exec) => runtime.childAction(exec.agent.session, { ...args, action: 'escalate' }),
  )
}

export function createDelegateTool(runtime) {
  return defineTool(
    'dsh_workplan_delegate',
    '单层执行兼容入口：登记 direct/self_effort/status；不会创建第三层子代理。',
    {
      action: { type: 'string', enum: ['review', 'direct', 'self_effort', 'status', 'dispatch'] },
      self_effort: { type: 'string' },
      reasoningEffort: { type: 'string' },
      consolidation: { type: 'object' },
      startPhases: { type: 'object' },
    },
    ['action'],
    (args, exec) => runtime.childAction(exec.agent.session, args),
  )
}

export function createVerifyTool(runtime) {
  return defineTool(
    'dsh_workplan_verify',
    '提交本地可复核的产物与逐项验收证据；由本地质量门禁校验，不调用额外模型裁判。',
    {
      ...subtaskIdArg,
      allPassed: { type: 'boolean' },
      acceptance: { type: 'array', items: { type: 'object' } },
      artifacts: { type: 'array', items: { type: 'object' } },
    },
    ['subtaskId'],
    (args, exec) => {
      if (!Array.isArray(args.acceptance) && !Array.isArray(args.artifacts)) {
        return { ok: false, code: 'INVALID_ARGUMENT', error: 'acceptance 与 artifacts 至少要提供一个' }
      }
      return runtime.childAction(exec.agent.session, { ...args, action: 'verify' })
    },
  )
}

export function createLessonsTool() {
  return defineTool(
    'dsh_workplan_lessons',
    '只读说明：不把长篇历史教训注入每个子代理，以控制上下文体积。',
    { action: { type: 'string', enum: ['list', 'search', 'stats'] }, query: { type: 'string' } },
    [],
    async () => ({ ok: true, items: [], count: 0, text: '不自动注入历史长文本；请直接读取当前任务真实证据。' }),
  )
}

export function createHandoffTool(runtime) {
  return defineTool(
    'dsh_workplan_handoff',
    '查看、登记或关闭跨子任务交接需求。',
    {
      planId: { type: 'string' },
      action: { type: 'string', enum: ['list', 'assign', 'resolve', 'close'] },
      handoffId: { type: 'string' },
      response: { type: 'string' },
      department: { type: 'string' },
    },
    ['action'],
    (args, exec) => runtime.handoff(exec.agent.session, args),
  )
}

export function createWorkplanRuntime(ctx, options = {}) {
  const store = options.store ?? new SessionStore()
  const catalog = options.catalog ?? new OpenRouterCatalog(options.catalogOptions)
  const scheduler = options.scheduler ?? new RequestScheduler({ minIntervalMs: options.minRequestIntervalMs ?? 5_000 })
  const engine = new WorkplanEngine(ctx, {
    store,
    catalog,
    scheduler,
    cwd: options.cwd ?? process.cwd(),
    autoDispatch: options.autoDispatch,
    budgetOverrides: options.budgetOverrides,
    recheckWithModel: options.recheckWithModel,
  })

  async function boundedWait(promise, session) {
    const cap = options.dispatchWaitCapMs === undefined ? 240_000 : Number(options.dispatchWaitCapMs)
    if (!(cap > 0)) return promise
    let timer
    const pause = new Promise((resolve) => {
      timer = setTimeout(() => {
        const status = engine.status(session)
        const notice = '等待超时：工作计划仍在后台执行，未被取消。可稍后再次调用 dsh_workplan_dispatch(mode:"wait") 继续等待，或用 dsh_workplan_status 查看进度。'
        if (status?.ok !== true) {
          resolve({ ok: false, code: 'STILL_RUNNING', error: notice })
          return
        }
        resolve({ ...status, ok: false, code: 'STILL_RUNNING', error: notice })
      }, cap)
    })
    try {
      return await Promise.race([promise, pause])
    } finally {
      clearTimeout(timer)
    }
  }

  async function dispatch(session, agent, args = {}) {
    const releaseNotices = store.defer(session)
    try {
      let created = false
      const existing = engine.record(session)
      if (args.mode === 'wait' && existing?.running && existing.dispatchPromise) {
        return await boundedWait(existing.dispatchPromise, session)
      }
      const needsPlan = args.task && (!existing || (!existing.running && !isSameTask(existing, args.task)))
      if (needsPlan) {
        // 工具路径同样受澄清闸门约束：只有已真实取得用户答复时才放行。
        const pending = engine.clarificationFor(session)
        const clampRequests = (value) => (value === undefined || value === null
          ? undefined
          : Math.min(MAX_REQUESTS_CEILING, Math.max(1, Math.floor(Number(value) || 0))))
        const clampTotal = (value) => (value === undefined || value === null
          ? undefined
          : Math.min(MAX_TOTAL_TOKENS_CEILING, Math.max(1000, Math.floor(Number(value) || 0))))
        const creation = await engine.createPlan(session, agent, args.task, 0, {
          autoDispatch: false,
          complexity: args.complexity,
          provider: args.provider,
          model: args.model,
          maxRequests: clampRequests(args.maxRequests),
          maxTotalTokens: clampTotal(args.maxTotalTokens ?? args.tokenBudget),
          ...(pending?.answered ? { clarified: true, originalText: pending.text } : {}),
        })
        if (!creation.ok) return creation
        created = true
      }
      let result
      if (created && args.mode === 'wait') result = engine.record(session)?.dispatchPromise
      result ??= engine.dispatch(session, agent, { mode: args.mode ?? 'async', signal: args.signal })
      return await (args.mode === 'wait' ? boundedWait(result, session) : result)
    } finally {
      if (args.mode === 'wait') releaseNotices()
      else setImmediate(releaseNotices)
    }
  }

  function update(session, agent, args) {
    const record = engine.record(session)
    if (!record) return { ok: false, code: 'NO_PLAN', error: '当前会话还没有工作计划' }
    // handler 内也要校验：不能只依赖 JSON schema。
    if (!VALID_ROW_STATUSES.has(args.status)) {
      return { ok: false, code: 'INVALID_STATUS', error: `非法状态：${args.status}（允许 pending/in_progress/done/blocked/paused）` }
    }
    const row = record.statuses.find((item) => item.subtaskId === args.subtaskId)
    if (!row) return { ok: false, code: 'UNKNOWN_SUBTASK', error: `未知子任务：${args.subtaskId}` }
    if (row.status === 'done' && (args.status === 'in_progress' || args.status === 'pending') && args.reopen !== true) {
      return { ok: false, code: 'REOPEN_REQUIRED', error: '已完成的子任务不能直接改回进行中或待办；如确需重做，请显式传 reopen: true' }
    }
    const noteBody = args.note ?? row.summary
    // 提交的产物先做本地存在性与工作目录校验再入库，与工具描述「核对结果后更新」一致。
    const subtaskDef = allSubtasks(record.plan).find((item) => item.id === args.subtaskId)
    const readOnlyRow = isReadOnlyContext(record.plan, subtaskDef)
    const artifacts = Array.isArray(args.artifacts)
      ? verifyArtifacts(
        args.artifacts,
        record.plan?.cwd || engine.cwd,
        readOnlyRow ? {} : { notBefore: row.startedAt },
      )
      : row.artifacts
    const artifactsTruncated = Array.isArray(args.artifacts)
      ? (artifacts.truncated ? Number(artifacts.omitted) || 0 : 0)
      : (Number(row.artifactsTruncated) || 0)
    engine.updateRow(record, session, row, {
      status: args.status,
      closure: args.status === 'done' ? 'reported' : args.status === 'blocked' ? 'blocked' : 'instructed',
      progress: args.status === 'done' ? 100 : Math.min(85, row.progress || 0),
      summary: noteBody,
      report: row.report || noteBody || '',
      error: args.status === 'blocked' ? (args.note ?? row.error) : null,
      verification: args.verification ?? row.verification,
      acceptance: args.acceptance ?? row.acceptance,
      artifacts,
      artifactsTruncated,
      finishedAt: args.status === 'done' || args.status === 'blocked' ? Date.now() : null,
    })
    if (args.instruction && args.sessionId) {
      return engine.send(session, agent, { sessionId: args.sessionId, message: args.instruction })
    }
    return { ok: true, subtaskId: row.subtaskId, status: row.status }
  }

  function replan(session, agent, args) {
    if (args.action === 'cancel') return engine.cancel(session, agent)
    const record = engine.record(session)
    if (!record) return { ok: false, code: 'NO_PLAN', error: '当前会话还没有工作计划' }
    if (record.running) return { ok: false, code: 'RUNNING', error: '执行中不能改计划；请先取消' }
    if (!args.subtask || typeof args.subtask !== 'object') {
      return { ok: false, code: 'INVALID_SUBTASK', error: 'subtask 必须是完整对象' }
    }

    const nextPlan = structuredClone(record.plan)
    const firstStage = nextPlan?.stages?.[0]
    if (!firstStage || !Array.isArray(firstStage.subtasks)) {
      return { ok: false, code: 'INVALID_PLAN', error: '当前计划结构不完整，无法修改' }
    }
    let replacedId = null
    if (args.action === 'replace') {
      const index = firstStage.subtasks.findIndex((item) => item.id === args.subtaskId)
      if (index < 0) return { ok: false, code: 'UNKNOWN_SUBTASK', error: '找不到要替换的子任务' }
      replacedId = args.subtaskId
      firstStage.subtasks[index] = { ...firstStage.subtasks[index], ...args.subtask }
    } else {
      firstStage.subtasks.push(args.subtask)
    }

    const valid = validatePlan(nextPlan)
    if (!valid.ok) return { ok: false, code: 'INVALID_PLAN', error: valid.errors.join('；') }

    const prevById = new Map((record.statuses ?? []).map((row) => [row.subtaskId, row]))
    record.plan = nextPlan
    record.statuses = createStatuses(record.plan).map((fresh) => {
      if (fresh.subtaskId === replacedId) return fresh
      const prev = prevById.get(fresh.subtaskId)
      if (!prev) return fresh
      return {
        ...fresh,
        ...prev,
        stageId: fresh.stageId,
        title: fresh.title,
        department: fresh.department,
        kind: fresh.kind,
        role: fresh.role,
      }
    })
    record.revision = (record.revision ?? 0) + 1
    record.updatedAt = Date.now()

    store.append(session, 'workplan-replan', '计划已更新并持久化', {
      kind: 'workplan-replan-v2',
      version: 2,
      planId: record.plan.planId,
      plan: record.plan,
      replacedSubtaskId: replacedId,
      revision: record.revision,
      at: record.updatedAt,
    })
    return { ok: true, planRevision: record.revision }
  }

  function instruct(session, agent, args) {
    if (args.sessionId) {
      return engine.send(session, agent, { sessionId: args.sessionId, message: args.instruction })
    }
    const row = engine.record(session)?.statuses.find((item) => item.subtaskId === args.subtaskId && item.childId)
    if (!row?.childId) return { ok: false, code: 'NO_CHILD', error: '请提供 sessionId，或带活跃 childId 的 subtaskId' }
    return engine.send(session, agent, { sessionId: row.childId, message: args.instruction })
  }

  function handoff(session, args) {
    const record = engine.record(session)
    if (!record) return { ok: false, code: 'NO_PLAN', error: '当前会话还没有工作计划' }
    record.handoffs ??= []
    if (args.action === 'list') return { ok: true, handoffs: record.handoffs }
    if (args.action === 'assign') {
      const created = {
        id: `H${record.handoffs.length + 1}`,
        department: args.department ?? 'unknown',
        status: 'assigned',
        response: args.response ?? '',
      }
      record.handoffs.push(created)
      record.updatedAt = Date.now()
      store.append(session, 'workplan-handoff', `交接需求已登记：${created.id}`, {
        kind: 'workplan-handoff-v2',
        version: 2,
        planId: record.plan.planId,
        handoffs: record.handoffs,
        at: record.updatedAt,
      })
      return { ok: true, handoff: created }
    }
    const row = record.handoffs.find((item) => item.id === args.handoffId)
    if (!row) return { ok: false, code: 'NO_HANDOFF', error: '找不到交接需求' }
    row.status = args.action === 'close' ? 'closed' : 'answered'
    row.response = args.response ?? row.response
    record.updatedAt = Date.now()
    store.append(session, 'workplan-handoff', `交接需求已更新：${row.id}`, {
      kind: 'workplan-handoff-v2',
      version: 2,
      planId: record.plan.planId,
      handoffs: record.handoffs,
      at: record.updatedAt,
    })
    return { ok: true, handoff: row }
  }

  function route(req, res) {
    applyHardeningHeaders(res)
    if (req?.method !== 'GET' && req?.method !== 'HEAD') {
      res.statusCode = 405
      res.setHeader('allow', 'GET, HEAD')
      res.end()
      return
    }
    const url = new URL(req?.url ?? '/dsh-workplan/plans', 'http://localhost')
    let body
    const requestedSessionId = url.searchParams.get('sessionId') || undefined
    try {
      body = JSON.stringify(trimPlansPayload(
        engine.plans(requestedSessionId),
        undefined,
        { keepSessionId: requestedSessionId ?? null },
      ))
    } catch (cause) {
      // 看板接口绝不能因为一条损坏的计划记录而整页挂死。
      const errorBody = JSON.stringify({ ok: false, error: '读取工作计划失败', detail: String(cause?.message ?? cause).slice(0, 200) })
      res.statusCode = 500
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('content-length', Buffer.byteLength(errorBody))
      res.end(req?.method === 'HEAD' ? undefined : errorBody)
      return
    }
    res.statusCode = 200
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('content-length', Buffer.byteLength(body))
    res.end(req?.method === 'HEAD' ? undefined : body)
  }

  return {
    engine,
    store,
    catalog,
    scheduler,
    state: engine.state,
    dispatch,
    update,
    replan,
    instruct,
    handoff,
    route,
    status: (session) => ({ ...engine.status(session), engineRevision: ENGINE_REVISION }),
    cancel: (session, agent) => engine.cancel(session, agent),
    hold: (session, args) => engine.hold(session, args?.reason ? { reason: args.reason, at: Date.now() } : undefined),
    release: (session, agent) => engine.release(session, agent),
    send: (session, agent, args) => engine.send(session, agent, args),
    childAction: (session, args) => engine.childAction(session, args),
    onPreStep: (payload, next) => engine.onPreStep(payload, next),
    onRequest: (payload, next) => engine.onRequest(payload, next),
    onStream: (options, next) => engine.onStream(options, next),
    onToolPreExecute: (exec, next) => engine.onToolPreExecute(exec, next),
    onToolResult: (exec, result) => engine.onToolResult(exec, result),
    dispose: () => engine.dispose(),
  }
}

export { applyHardeningHeaders, trimPlansPayload }
