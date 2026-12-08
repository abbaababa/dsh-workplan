import { contentText } from './budget.js'

const MAX_TOOL_EVIDENCE = 100
// 证据块进提示词的体积上限：子代理每一步都要重读它，必须压住。
const MAX_EVIDENCE_LINES = 14
const MAX_EVIDENCE_CHARS = 1500

const STOCK_CODE_PHRASE = /(?:股票|证券|基金|A股|港股|美股|深交所|上交所|北交所|创业板|科创板)\s*代码\s*[：:("“（]?\s*[A-Za-z0-9._-]{2,12}[)"”）]?/gi
const BARE_TICKER_CODE = /代码\s*[：:("“（]?\s*(?:\d{6}(?:\.[A-Za-z]{2})?|\d{5}(?:\.HK)?|[A-Z]{1,5}\.[A-Z]{1,4})[)"”）]?/gi
const GENERIC_ASSET_CODE = /股票代码|证券代码|基金代码/gi

const SHELL_TOOL = /(?:^|_)(?:bash|sh|zsh|pwsh|powershell|shell|terminal|terminal_write)(?:$|_)|(?:bash|shell|terminal)/i
const MUTATING_TOOL = /^(?:write|write_file|edit|edit_file|multi_edit|apply_patch|str_replace_editor|create_file|delete_file|notebook_edit)$/i
const FAKE_TEST_PREFIX = /^\s*(?:echo|printf)\b/i
const FAKE_TEST_SUFFIX = /(?:\|\||;)\s*(?:true|:|exit\s+0)\s*$/i
const REAL_TEST_RUNNER = /(?:^|[;&|()\s])(?:npm\s+(?:run\s+)?(?:test|verify)\b|pnpm\s+(?:run\s+)?(?:test|verify)\b|yarn\s+(?:run\s+)?test\b|bun\s+test\b|node\s+(?:[^\n|;&]*\s)?--test\b|npx\s+(?:vitest|jest|mocha|ava)\b|vitest\b|jest\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|unittest\b|go\s+test\b|cargo\s+test\b|ctest\b|make\s+(?:test|check)\b)/i
const TRIVIAL_EVIDENCE = /^(?:ok|pass|passed|done|true|yes|已完成|通过|没问题|无问题|正常)[。！! ]*$/i

function short(value, max = 500) {
  return String(value ?? '').trim().slice(0, max)
}

function stripAssetCodePhrases(text) {
  return String(text ?? '')
    .replace(STOCK_CODE_PHRASE, ' ')
    .replace(BARE_TICKER_CODE, ' ')
    .replace(GENERIC_ASSET_CODE, ' ')
}

function commandOf(exec) {
  const args = exec?.arguments
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args)
      if (parsed && typeof parsed === 'object') {
        return short(parsed.command ?? parsed.cmd ?? parsed.text ?? parsed.input ?? '', 1000)
      }
    } catch { /* plain string command */ }
    return short(args, 1000)
  }
  return short(args?.command ?? args?.cmd ?? args?.text ?? args?.input ?? '', 1000)
}

function argsOf(exec) {
  const args = exec?.arguments
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch { return {} }
  }
  return args && typeof args === 'object' ? args : {}
}

const PATH_FIELD_RE = /^(?:path|file|file_path|filepath|filename|file_name|target|output|output_path|dest|destination|notebook_path|src|source)$/i

function collectPathFields(value, out, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 3) return
  if (Array.isArray(value)) {
    for (const item of value) collectPathFields(item, out, depth + 1)
    return
  }
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      if (PATH_FIELD_RE.test(key) && entry.trim()) out.add(entry.trim())
    } else if (entry && typeof entry === 'object') {
      collectPathFields(entry, out, depth + 1)
    }
  }
}

// 产物线索：写文件类工具未必带 command（很多用 path/file/target 字段），
// 所以从所有路径类字段里取候选，而不是只认 command。
function extractPathCandidates(exec) {
  const out = new Set()
  collectPathFields(argsOf(exec), out)
  return [...out].slice(0, 20)
}

function exitCodeOf(result) {
  const value = result?.meta?.exitCode ?? result?.value?.exitCode ?? result?.value?.code
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isInteger(number) ? number : null
}

// 只读判定的唯一实现：计划级只读、子任务级只读、以及复核/复检角色都属于只读。
export function isReadOnlyContext(plan, subtask) {
  return plan?.readOnly === true
    || subtask?.readOnly === true
    || subtask?.kind === 'review'
    || subtask?.kind === 'recheck'
}

export function isMutatingTool(name) {
  return MUTATING_TOOL.test(String(name ?? '').trim())
}

export function isTestCommand(name, command) {
  if (!SHELL_TOOL.test(String(name ?? ''))) return false
  const cmd = String(command ?? '').trim()
  if (!cmd || FAKE_TEST_PREFIX.test(cmd) || FAKE_TEST_SUFFIX.test(cmd)) return false
  return REAL_TEST_RUNNER.test(cmd)
}

export function requiresTestEvidence(record, subtask) {
  if (!subtask) return false
  if (subtask.kind === 'review' || subtask.kind === 'recheck' || subtask.kind === 'collect' || subtask.kind === 'format') {
    return false
  }
  if (record?.plan?.readOnly === true || subtask.readOnly === true) return false
  if (record?.plan?.domain && record.plan.domain !== 'engineering') return false
  if (subtask.department !== 'engineering') return false
  const stripped = stripAssetCodePhrases(`${record?.plan?.originalRequest ?? ''} ${subtask.objective ?? ''}`)
  return /代码|源码|插件|函数|模块|脚本|修复|实现|重构|重写|构建|单元测试|回归测试|code|plugin|fix|implement|refactor|rewrite|build/i.test(stripped)
}

export function recordToolEvidence(record, row, exec, result) {
  if (!record || !row || !exec) return null
  const command = commandOf(exec)
  const exitCode = exitCodeOf(result)
  const name = String(exec.name ?? '').trim()
  const test = isTestCommand(name, command)
  const mutating = MUTATING_TOOL.test(name)
  const ok = result?.isError === false && (exitCode === null || exitCode === 0)
  const evidence = {
    callId: short(exec.callId ?? exec.rootCallId, 120),
    subtaskId: row.subtaskId,
    name,
    ok,
    exitCode,
    test,
    mutating,
    pinned: test || mutating,
    command: short(command, 400),
    paths: extractPathCandidates(exec),
    summary: short(contentText(result?.content) || result?.error?.message, 1200),
    at: Date.now(),
  }
  record.toolEvidence ??= []
  record.toolEvidence.push(evidence)

  while (record.toolEvidence.length > MAX_TOOL_EVIDENCE) {
    const removableIndex = record.toolEvidence.findIndex((item) => !item.pinned)
    if (removableIndex >= 0) record.toolEvidence.splice(removableIndex, 1)
    else record.toolEvidence.shift()
  }
  return evidence
}

export function evaluateQuality(input = {}) {
  const { record, row, subtask, parsed, artifacts } = input
  const reasons = []

  if (parsed?.malformed) {
    reasons.push('提交的验收证据 JSON 格式损坏')
  }

  const subtaskTools = (record?.toolEvidence ?? []).filter((item) => item.subtaskId === row?.subtaskId)
  const enforceReadOnly = isReadOnlyContext(record?.plan, subtask)

  if (enforceReadOnly && subtaskTools.some((item) => item.mutating)) {
    reasons.push('只读任务违规修改了文件')
  }

  const acceptance = Array.isArray(parsed?.acceptance) ? parsed.acceptance : []
  const expectedCount = Math.max(1, Array.isArray(subtask?.acceptance) ? subtask.acceptance.length : 1)

  if (!acceptance.length) {
    reasons.push('缺少逐项验收证据')
  } else if (acceptance.length < expectedCount) {
    reasons.push(`逐项验收证据数量不足（需至少 ${expectedCount} 项，实交 ${acceptance.length} 项）`)
  }

  acceptance.forEach((item, index) => {
    if (item?.result !== 'pass') reasons.push(`验收 ${index + 1} 未通过`)
    const ev = short(item?.evidence, 500)
    if (!ev) reasons.push(`验收 ${index + 1} 没有证据`)
    else if (TRIVIAL_EVIDENCE.test(short(ev, 40))) reasons.push(`验收 ${index + 1} 的证据过于空泛`)
  })

  if ((artifacts ?? []).some((artifact) => !artifact.valid)) {
    reasons.push('产物文件核验失败')
  }

  const needsTests = requiresTestEvidence(record, subtask)
  const tests = needsTests
    ? subtaskTools.filter((item) => item.test && item.ok && item.exitCode === 0)
    : []
  if (needsTests && !tests.length) {
    reasons.push('没有真实测试命令的成功记录')
  }

  return {
    ok: reasons.length === 0,
    status: reasons.length === 0 ? 'verified' : 'blocked',
    reasons,
    checks: acceptance.slice(0, 20),
    testEvidence: tests.slice(-5),
    verification: tests.length ? 'tool-observed' : 'evidence-checked',
  }
}

export function compactEvidence(record, subtaskIdOrIds) {
  const all = Array.isArray(record?.toolEvidence) ? record.toolEvidence : []
  if (!all.length) return ''
  const filterSet = Array.isArray(subtaskIdOrIds)
    ? new Set(subtaskIdOrIds.filter(Boolean))
    : subtaskIdOrIds
      ? new Set([subtaskIdOrIds])
      : null

  const scoped = filterSet ? all.filter((item) => filterSet.has(item.subtaskId)) : all
  if (!scoped.length) return ''

  // 均匀取样 + 首尾保留：只留尾部会丢掉最早的关键动作，整段塞进去又会撑爆提示词。
  const pinned = scoped.filter((item) => item.pinned).slice(-6)
  const head = scoped.slice(0, 2)
  const tail = scoped.slice(-4)
  const selected = new Set([...pinned, ...head, ...tail])
  const middle = scoped.filter((item) => !selected.has(item))
  const room = Math.max(0, MAX_EVIDENCE_LINES - selected.size)
  if (room > 0 && middle.length) {
    const step = middle.length / room
    for (let index = 0; index < room; index += 1) {
      const item = middle[Math.min(middle.length - 1, Math.floor(index * step))]
      if (item) selected.add(item)
    }
  }
  const ordered = scoped.filter((item) => selected.has(item))

  return ordered.map((item) => {
    const codePart = item.exitCode === null ? '' : `｜退出码 ${item.exitCode}`
    const cmdPart = item.command ? `｜${short(item.command, 160)}` : ''
    return `${item.subtaskId}:${item.callId || 'tool'}｜${item.name}${cmdPart}｜${item.ok ? '成功' : '失败'}${codePart}｜${short(item.summary, 300)}`
  }).join('\n').slice(0, MAX_EVIDENCE_CHARS)
}
