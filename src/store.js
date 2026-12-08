import { existsSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { createStatuses, durableMessage, isAutomaticTaskEnvelope, serializeRecord, validatePlan } from './plan.js'

const MAX_SCAN_EVENTS = 20_000
const MAX_ANCHOR_BACKSCAN = 20_000
const MAX_PENDING_MESSAGES = 60
const MAX_REPLAY_CACHE = 200
const MAX_CLARIFY_SCAN = 2_000
const PRESERVED_HEAD_KINDS = new Set(['workplan-plan-v2', 'workplan-replan-v2'])

function eventDurableData(event) {
  return event?.data?.source?.durable ?? event?.data?.message?.source?.durable ?? null
}

function isPlanAnchorEvent(event) {
  if (event?.type !== 'user/message') return false
  const data = eventDurableData(event)
  return data?.version === 2 && data.kind === 'workplan-plan-v2'
}

function sessionEvents(session) {
  const rows = []
  const total = Math.max(0, Math.floor(Number(session?.seq) || 0))
  const start = Math.max(0, total - MAX_SCAN_EVENTS)
  let hasAnchor = false
  for (let index = start; index < total; index += 1) {
    try {
      const event = session.eventAt(index)
      if (event) rows.push(event)
      if (!hasAnchor && isPlanAnchorEvent(event)) hasAnchor = true
    } catch { /* unreadable event must not block replay */ }
  }
  if (hasAnchor || start <= 0) return rows
  // 超长会话：扫描窗口里一条计划事件都没有时，整条计划会从看板上凭空消失。
  // 向前回溯到最近一条计划事件（上限 MAX_ANCHOR_BACKSCAN 条，避免无界扫描）。
  const floor = Math.max(0, start - MAX_ANCHOR_BACKSCAN)
  for (let index = start - 1; index >= floor; index -= 1) {
    let anchor = null
    try {
      anchor = session.eventAt(index)
    } catch { /* continue */ }
    if (!isPlanAnchorEvent(anchor)) continue
    const head = []
    for (let cursor = index; cursor < start; cursor += 1) {
      try {
        const event = session.eventAt(cursor)
        if (event) head.push(event)
      } catch { /* unreadable event must not block replay */ }
    }
    return [...head, ...rows]
  }
  return rows
}

function hasSystemHead(session) {
  const total = Math.max(0, Math.floor(Number(session?.seq) || 0))
  const limit = Math.min(total, 256)
  for (let index = 0; index < limit; index += 1) {
    try {
      if (session.eventAt(index)?.type === 'system/message') return true
    } catch { /* continue */ }
  }
  return false
}

function mergeReplanStatuses(nextPlan, prevStatuses = [], replacedSubtaskId = null) {
  const prevById = new Map((prevStatuses ?? []).map((row) => [row.subtaskId, row]))
  return createStatuses(nextPlan).map((fresh) => {
    if (fresh.subtaskId === replacedSubtaskId) return fresh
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
}

export class SessionStore {
  constructor() {
    this.pending = new Map()
    this.deferCounts = new Map()
    this.replayCache = new Map()
    this.clarificationCache = new Map()
    this.droppedEvents = 0
  }

  // 澄清状态必须能跨会话重建：只放在内存里的话，插件重载或会话回放后，
  // 「先问清楚再开工」的要求会悄悄消失，插件又会不提问就开干。
  readClarificationState(session) {
    const id = session?.id
    if (!id) return null
    const total = Math.max(0, Math.floor(Number(session?.seq) || 0))
    const cached = this.clarificationCache.get(id)
    if (cached && cached.seq === total) return cached.state

    const start = Math.max(0, total - MAX_CLARIFY_SCAN)
    let latest = null
    for (let index = start; index < total; index += 1) {
      let event = null
      try { event = session.eventAt(index) } catch { continue }
      if (event?.type !== 'user/message') continue
      const data = event.data?.source?.durable ?? event.data?.message?.source?.durable
      if (!data || data.kind !== 'workplan-clarify-v2') continue
      latest = data.state ?? null
    }
    if (this.clarificationCache.size >= MAX_REPLAY_CACHE) {
      this.clarificationCache.delete(this.clarificationCache.keys().next().value)
    }
    this.clarificationCache.set(id, { seq: total, state: latest })
    return latest
  }

  defer(session) {
    const id = session?.id
    if (!id) return () => {}
    this.deferCounts.set(id, (this.deferCounts.get(id) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (this.deferCounts.get(id) ?? 1) - 1
      if (remaining > 0) {
        this.deferCounts.set(id, remaining)
        return
      }
      this.deferCounts.delete(id)
      this.flush(session)
    }
  }

  append(session, kind, summary, durable, text) {
    if (!session?.append) return { ok: false, error: 'session.append unavailable' }
    const message = durableMessage(kind, summary, durable, text)
    if ((this.deferCounts.get(session.id) ?? 0) > 0 || !hasSystemHead(session)) {
      const queue = this.pending.get(session.id) ?? []
      queue.push(message)
      if (queue.length > MAX_PENDING_MESSAGES) {
        // 先按子任务合并状态事件（只保留最新一条），仍超限才丢弃最旧的非关键事件；
        // 关键的状态更新不再因为长任务而静默消失。
        const latestBySubtask = new Map()
        for (let index = queue.length - 1; index >= 0; index -= 1) {
          const durable = queue[index]?.source?.durable
          if (durable?.kind === 'workplan-status-v2' && durable.subtaskId) {
            if (latestBySubtask.has(durable.subtaskId)) {
              queue.splice(index, 1)
              this.droppedEvents += 1
            } else {
              latestBySubtask.set(durable.subtaskId, index)
            }
          }
        }
      }
      while (queue.length > MAX_PENDING_MESSAGES) {
        const dropIndex = queue.findIndex((item) => !PRESERVED_HEAD_KINDS.has(item?.source?.durable?.kind))
        if (dropIndex >= 0) queue.splice(dropIndex, 1)
        else queue.shift()
        this.droppedEvents += 1
      }
      this.pending.set(session.id, queue)
      return { ok: true, queued: true }
    }
    try {
      const appended = session.append('user/message', message, { surfaceOp: 'append' })
      this.replayCache.delete(session.id)
      return { ok: true, seq: appended?.seq }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).slice(0, 500) }
    }
  }

  flush(session) {
    if (!session?.id || (this.deferCounts.get(session.id) ?? 0) > 0) return 0
    if (!hasSystemHead(session)) return 0
    const queue = this.pending.get(session.id)
    if (!queue?.length) return 0
    this.pending.delete(session.id)
    let written = 0
    for (const message of queue) {
      try {
        session.append('user/message', message, { surfaceOp: 'append' })
        written += 1
      } catch { /* in-memory state remains authoritative */ }
    }
    if (written > 0) this.replayCache.delete(session.id)
    return written
  }

  reconstructCached(session) {
    const id = session?.id
    if (!id) return null
    const seq = Math.max(0, Math.floor(Number(session?.seq) || 0))
    const cached = this.replayCache.get(id)
    if (cached && cached.seq === seq) return cached.record
    const record = this.reconstruct(session)
    if (this.replayCache.size >= MAX_REPLAY_CACHE) {
      this.replayCache.delete(this.replayCache.keys().next().value)
    }
    this.replayCache.set(id, { seq, record })
    return record
  }

  reconstruct(session) {
    let record = null
    let replayedDispatches = 0
    const history = []

    for (const event of sessionEvents(session)) {
      if (event?.type !== 'user/message') continue
      const data = event.data?.source?.durable ?? event.data?.message?.source?.durable
      if (!data || data.version !== 2) continue

      // 回放前先校验结构：损坏或被截断的计划记录不得让整个看板接口抛异常。
      if (data.kind === 'workplan-plan-v2' && data.plan?.planId
        && Array.isArray(data.plan?.stages?.[0]?.subtasks) && validatePlan(data.plan).ok) {
        if (record) {
          history.push({ ...serializeRecord(record), history: [] })
          if (history.length > 5) history.shift()
        }
        replayedDispatches = 0
        record = {
          sessionId: session.id,
          plan: data.plan,
          statuses: createStatuses(data.plan),
          phase: 'pending',
          running: false,
          dispatchedAt: null,
          updatedAt: data.plan.createdAt,
          errors: [],
          resumeCount: 0,
          revision: 0,
          hold: null,
          cancelled: isAutomaticTaskEnvelope(data.plan.originalRequest),
          clarified: data.clarified === true,
          approved: data.approved === true,
          usage: null,
          budget: data.budget ?? null,
          quality: null,
          repairCount: 0,
          requestPolicy: data.requestPolicy ?? null,
          handoffs: [],
          history: [...history],
        }
      } else if (!record || data.planId !== record.plan.planId) {
        continue
      } else if (data.kind === 'workplan-status-v2') {
        const row = record.statuses.find((item) => item.subtaskId === data.subtaskId)
        if (row && data.status) Object.assign(row, data.status, { revision: (row.revision ?? 0) + 1 })
        record.updatedAt = data.at ?? Date.now()
      } else if (data.kind === 'workplan-repair-v2' && data.subtask) {
        const stage = record.plan?.stages?.[0]
        if (!stage || !Array.isArray(stage.subtasks)) continue
        if (!stage.subtasks.some((item) => item.id === data.subtask.id)) {
          stage.subtasks.push(data.subtask)
          record.statuses.push(...createStatuses({ stages: [{ id: 'S1', subtasks: [data.subtask] }] }))
        }
        if (data.recheckSubtask && !stage.subtasks.some((item) => item.id === data.recheckSubtask.id)) {
          stage.subtasks.push(data.recheckSubtask)
          record.statuses.push(...createStatuses({ stages: [{ id: 'S1', subtasks: [data.recheckSubtask] }] }))
        }
        record.repairCount = data.repairCount ?? 1
        record.revision = (record.revision ?? 0) + 1
        record.updatedAt = data.at ?? Date.now()
      } else if (data.kind === 'workplan-dispatch-v2') {
        replayedDispatches += 1
        record.dispatchedAt = data.at
        record.running = false
        record.updatedAt = data.at
        record.usage = data.usage ?? record.usage
        record.budget = data.budget ?? record.budget
        record.quality = data.quality ?? record.quality
        record.repairCount = data.repairCount ?? record.repairCount
        if (typeof data.resumeCount === 'number') {
          record.resumeCount = data.resumeCount
        } else if (typeof data.isResume === 'boolean') {
          if (data.isResume) record.resumeCount = (record.resumeCount ?? 0) + 1
        } else {
          record.resumeCount = Math.max(record.resumeCount ?? 0, Math.max(0, replayedDispatches - 1))
        }
      } else if (data.kind === 'workplan-replan-v2' && data.plan?.planId === record.plan.planId && validatePlan(data.plan).ok) {
        record.statuses = mergeReplanStatuses(data.plan, record.statuses, data.replacedSubtaskId ?? null)
        record.plan = data.plan
        record.revision = data.revision ?? (record.revision ?? 0) + 1
        record.updatedAt = data.at ?? Date.now()
      } else if (data.kind === 'workplan-usage-v2') {
        // 用量增量落盘后，重放时据此恢复额度，避免崩溃或重载后额度归零。
        record.usage = data.usage ?? record.usage
        record.budget = data.budget ?? record.budget
        record.updatedAt = data.at ?? record.updatedAt
      } else if (data.kind === 'workplan-cancel-v2') {
        record.cancelled = true
        record.updatedAt = data.at ?? Date.now()
      } else if (data.kind === 'workplan-hold-v2') {
        record.hold = data.hold ?? null
        record.updatedAt = data.at ?? Date.now()
      } else if (data.kind === 'workplan-release-v2') {
        record.hold = null
        record.updatedAt = data.at ?? Date.now()
      } else if (data.kind === 'workplan-handoff-v2' && Array.isArray(data.handoffs)) {
        record.handoffs = data.handoffs
        record.updatedAt = data.at ?? Date.now()
      }
    }
    return record
  }
}

export function verifyArtifacts(artifacts, cwd, options = {}) {
  const baseCwd = resolve(String(cwd || process.cwd()))
  const list = Array.isArray(artifacts) ? artifacts : []
  const notBefore = Number(options.notBefore)
  const enforceFreshness = Number.isFinite(notBefore) && notBefore > 0
  const rows = list.slice(0, 20).map((artifact) => {
    const rawObj = artifact && typeof artifact === 'object' ? artifact : {}
    const ref = String(typeof artifact === 'string' ? artifact : artifact?.ref ?? artifact?.path ?? '').trim()
    if (!ref) return { ...rawObj, kind: 'file', ref: '', exists: false, valid: false, reason: '产物路径为空' }
    const targetPath = isAbsolute(ref) ? resolve(ref) : resolve(baseCwd, ref)
    const rel = relative(baseCwd, targetPath)
    const outsideCwd = rel.startsWith('..') || isAbsolute(rel)
    if (outsideCwd && !isAbsolute(ref) && options.allowOutsideCwd !== true) {
      return { kind: 'file', ref, exists: false, valid: false, reason: '相对路径越出当前工作目录' }
    }
    try {
      const stat = statSync(targetPath)
      // 产物必须是本次子任务期间真实写出或更新过的文件：
      // 这同时堵住「拿任意既有文件冒充产物」，又不会误伤用户明确要求写到工作目录之外的交付。
      const stale = enforceFreshness && stat.mtimeMs < notBefore
      const valid = stat.isFile() && stat.size > 0 && !stale
      return {
        kind: 'file',
        ref,
        exists: true,
        valid,
        sizeBytes: stat.size,
        ...(outsideCwd ? { outsideCwd: true } : {}),
        ...(valid ? {} : {
          reason: stale
            ? (outsideCwd ? '工作目录之外且早于子任务开始时间，不能作为本次产物' : '文件早于子任务开始时间，未被本次任务更新')
            : '文件为空或不是普通文件',
        }),
      }
    } catch {
      return { kind: 'file', ref, exists: false, valid: false, reason: '文件不存在' }
    }
  })
  if (list.length > 20) {
    rows.truncated = true
    rows.omitted = list.length - 20
  }
  return rows
}

function sessionActivityRank(session) {
  return Number(
    session?.updatedAt
    ?? session?.header?.updatedAt
    ?? session?.header?.createdAt
    ?? 0,
  )
}

export function buildPlansPayload(ctx, state, store, sessionId) {
  let sessions = []
  try {
    sessions = ctx.sessions?.list?.() ?? []
  } catch {
    sessions = []
  }
  const rootSessions = sessions.filter((s) => s?.id && !s?.header?.parentSession && s?.header?.origin !== 'subagent')
  const sessionMap = new Map(rootSessions.map((s) => [s.id, s]))

  if (sessionId) {
    // 与列表分支统一：子代理会话不返回计划。
    const known = sessionMap.get(sessionId)
    const isChild = Boolean(known && (known.header?.parentSession || known.header?.origin === 'subagent'))
    const live = isChild ? null : state.records.get(sessionId)
    if (live) return { ok: true, now: Date.now(), sessions: [serializeRecord(live)], droppedEvents: store.droppedEvents ?? 0 }
    const target = isChild ? null : known
    const replayed = target ? (store.reconstructCached ? store.reconstructCached(target) : store.reconstruct(target)) : null
    return { ok: true, now: Date.now(), sessions: replayed ? [serializeRecord(replayed)] : [], droppedEvents: store.droppedEvents ?? 0 }
  }

  const seen = new Set()
  const items = []

  for (const [id, record] of state.records.entries()) {
    const known = sessionMap.get(id)
    if (known && (known.header?.parentSession || known.header?.origin === 'subagent')) continue
    seen.add(id)
    items.push(serializeRecord(record))
  }

  const sortedRoots = [...rootSessions].sort((a, b) => {
    const diff = sessionActivityRank(b) - sessionActivityRank(a)
    if (diff !== 0) return diff
    return (Number(b?.seq) || 0) - (Number(a?.seq) || 0)
  })

  for (const session of sortedRoots) {
    if (items.length >= 30 && !state.records.has(session.id)) break
    if (seen.has(session.id)) continue
    seen.add(session.id)
    const record = store.reconstructCached ? store.reconstructCached(session) : store.reconstruct(session)
    if (record) items.push(serializeRecord(record))
  }

  items.sort((a, b) => {
    const aExec = a.phase === 'executing' ? 1 : 0
    const bExec = b.phase === 'executing' ? 1 : 0
    if (bExec !== aExec) return bExec - aExec
    return (Number(b.updatedAt || b.createdAt) || 0) - (Number(a.updatedAt || a.createdAt) || 0)
  })

  return { ok: true, now: Date.now(), sessions: items, droppedEvents: store.droppedEvents ?? 0 }
}

export const HARDENING_HEADERS = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
})

export function applyHardeningHeaders(res) {
  for (const [name, value] of Object.entries(HARDENING_HEADERS)) res.setHeader?.(name, value)
}

export function trimPlansPayload(payload, maxBytes = 2_000_000, options = {}) {
  const keepSessionId = options.keepSessionId ?? null
  if (Buffer.byteLength(JSON.stringify(payload)) <= maxBytes) return payload
  let omittedDetail = payload.omittedDetail === true
  const sessions = (payload.sessions ?? []).map((item) => {
    if (!item || item.phase === 'executing') return item
    let changed = false
    const nextStatuses = Array.isArray(item.statuses)
      ? item.statuses.map((row) => {
          if (!row?.report || row.report.length <= 200) return row
          changed = true
          return { ...row, report: '' }
        })
      : item.statuses
    if (!changed) return item
    omittedDetail = true
    return { ...item, statuses: nextStatuses, omittedDetail: true }
  })
  const compactPayload = { ...payload, sessions, ...(omittedDetail ? { omittedDetail: true } : {}) }
  if (Buffer.byteLength(JSON.stringify(compactPayload)) <= maxBytes) return compactPayload

  const originalCount = sessions.length
  const dropped = []
  while (sessions.length > 1 && Buffer.byteLength(JSON.stringify({ ...compactPayload, sessions })) > maxBytes) {
    // 永不丢弃用户正在查看的会话。
    const keepIndex = keepSessionId ? sessions.findIndex((item) => item?.sessionId === keepSessionId) : -1
    let dropIndex = sessions.length - 1
    if (dropIndex === keepIndex) dropIndex = sessions.length - 2
    if (dropIndex < 0) break
    const [removed] = sessions.splice(dropIndex, 1)
    if (removed?.sessionId) dropped.push(removed.sessionId)
  }
  return {
    ...compactPayload,
    sessions,
    truncated: true,
    omittedSessions: Math.max(0, originalCount - sessions.length),
    ...(dropped.length ? { omittedPlanIds: dropped } : {}),
  }
}

export function fileExists(path) {
  return existsSync(path)
}
