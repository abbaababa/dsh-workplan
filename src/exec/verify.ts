// 机器核验（兼容层源码重写；核验口径、缺口文案与对外契约不变）。
//
// 一句话口径：只认"可复核的事实"，不认子代理的自述。逐条落地为八条判据：
//   1. 证据块不合规（暗号错 / 回显模板 / 缺 status）→ 直接不通过；
//   2. 交卷状态必须是 done；partial、blocked 一律按未完成处理；
//   3. 验收必须逐条回应且 pass；判了 pass 却没写证据，同样算缺口；
//   4. 主产物看起来是路径就必须真实存在；目录存在即通过；文件必须非空；
//   5. 声明的字节数、sha256 指纹必须与磁盘一致（指纹格式不对也算缺口）；
//   6. 只读任务用 mtime 判断"是不是这次被改写"；插件自身数据目录（ignorePaths）的
//      mtime 变化是插件写的，不算违规；
//   7. 安全允许清单内的命令由本模块真实执行，真实退出码覆盖自报值；其余如实保留
//      source='self'（自报就写自报，绝不把自报当实测）；
//   8. 探测类命令（test/find/grep/ls/stat…）非 0 退出本身可能就是结论，不能当失败。
//
// 为什么不用 shell：spawnSync 不经过 shell，引号、空格、中文文件名都按字节传参；
// 同时显式拒绝 `; | & > <`、反引号、`$`、`{ } [ ] ( )` 与换行，杜绝任何展开。
//
// 重写版把"分词、白名单、真跑、磁盘事实、产物审计、命令审计"拆成六段纯函数流水线，
// 每段只回答一件事；判定顺序与文案保持原样，因为测试与界面都按这些可读原因展示结论。

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { Check, CommandProof, Subtask, SubtaskReport, VerifyOutcome } from '../core/types.js'
import { cleanPathRef, coverAcceptance } from '../plan/evidence.js'

/** 核验上下文：cwd 解析相对路径；startedAt 判只读任务是否被改写；runCommands=false 时只核验自报 */
export interface VerifyContext {
  cwd: string
  /** 本次尝试的开始时间（ms）：只读任务用它判断文件是否在这次被改写 */
  startedAt?: number
  /** 是否允许真实执行命令（默认允许；测试/离线场景可关） */
  runCommands?: boolean
  /** 插件自身的数据目录：这些路径的 mtime 变化是插件写的，不算"只读任务改写文件" */
  ignorePaths?: readonly string[]
  /** 单条命令超时（默认 60s，最多 60s） */
  timeoutMs?: number
  signal?: AbortSignal
}

/** 核验输入：证据块是否合规 + 解析出来的交卷 */
export interface VerifyInput {
  report: SubtaskReport
  evidenceOk: boolean
}

/** 命令分词结果：显式给 bin 与 args，任何一步都不交给 shell 再解释 */
export interface CommandTokens {
  bin: string
  args: string[]
}

/* ── 一、阈值 ─────────────────────────────────────────────────────── */

/** 单条命令默认超时 */
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000
/** 单条命令超时上限：再长就没了"卡住"的保护意义 */
const MAX_COMMAND_TIMEOUT_MS = 60_000
/** 命令输出只留末尾一小段：够判断"真的跑过"，不把整屏日志塞进计划 */
const OUTPUT_TAIL_CHARS = 400
/** 一次核验最多报多少条缺口（再多也没人看，还占预算） */
const MAX_GAP_COUNT = 12
/** mtime 容差：文件系统时间精度与"开始时间"之间允许的毫秒级抖动 */
const MTIME_SLACK_MS = 1_000
/** spawnSync 的 stdout/stderr 缓冲上限：2MB，防止一条命令把内存吃满 */
const MAX_OUTPUT_BUFFER = 2 * 1024 * 1024

/** 合法 sha256：64 位十六进制 */
const SHA256_HEX = /^[a-f0-9]{64}$/i
/** shell 元字符：本模块自己分词、不经 shell，这些都一律拒绝（引号内也拒绝） */
const SHELL_META = /[;|&><`${}\[\]()\n\r]/
/** 交付物"看起来像路径"才做存在性检查；像"代码改动""结论"这种描述不做 */
const PATH_HINT = /[\\/]|\.[A-Za-z0-9]{1,8}$/
/** 探测类命令：非 0 退出可能正是结论（文件不存在/无匹配），不能当失败 */
const PROBE_COMMAND = /^(?:test|if|find|grep|ls|stat|wc|shasum|sha256sum|git\s+(?:status|diff|log)|python3?\s+-c)\b/i

/* ── 二、磁盘事实 ─────────────────────────────────────────────────── */

/** 磁盘上"这一个路径"到底是目录、普通文件、别的东西，还是根本不存在 */
type DiskFact =
  | { kind: 'missing' }
  | { kind: 'dir' }
  | { kind: 'other' }
  | { kind: 'file'; bytes: number; mtimeMs: number }

/** 一次 stat 只回答一件事：这条路径此刻在磁盘上是什么 */
function inspectPath(target: string): DiskFact {
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(target)
  } catch {
    // 不存在与读不到在核验上等价：都拿不到"真实存在"这一事实
    return { kind: 'missing' }
  }
  if (info.isDirectory()) return { kind: 'dir' }
  if (!info.isFile()) return { kind: 'other' }
  return { kind: 'file', bytes: info.size, mtimeMs: info.mtimeMs }
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    // 目录不存在/无权访问：当作"不能在这里执行命令"，由调用方按自报处理
    return false
  }
}

function toAbsolute(cwd: string, ref: string): string {
  return isAbsolute(ref) ? ref : join(cwd, ref)
}

/** 算磁盘指纹；读不到就返回 null——核验按缺口处理，绝不编造一个值 */
function digestOfFile(target: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(target)).digest('hex')
  } catch {
    return null
  }
}

/** ignorePaths 里任一条是该路径本身或它的祖先目录 → 属于插件自己的写入，不算只读任务改写 */
function underPluginData(target: string, ignorePaths: readonly string[] | undefined): boolean {
  if (!ignorePaths || ignorePaths.length === 0) return false
  const absolute = resolve(target)
  for (const entry of ignorePaths) {
    const base = resolve(entry)
    if (absolute === base || absolute.startsWith(`${base}${sep}`)) return true
  }
  return false
}

/* ── 三、命令分词：不经过 shell ───────────────────────────────────── */

/** 把当前缓冲落成一条参数；空参数（例如 ""）也要如实保留 */
interface TokenBuffer {
  tokens: string[]
  buffer: string
  /** 当前缓冲是否"有效"（引号内即使是空串也算一条参数） */
  open: boolean
}

function pushToken(buffer: TokenBuffer): void {
  buffer.tokens.push(buffer.buffer)
  buffer.buffer = ''
  buffer.open = false
}

/**
 * 自己分词（不经过 shell）：支持 `"…"`、`'…'` 与反斜杠转义，
 * 拒绝 `; | & > <`、反引号、`$`、`{ } [ ] ( )` 与换行；引号没闭合返回 null。
 * 返回 null 就是"这条命令不解析、不执行"，绝不猜它的意图。
 */
export function tokenizeCommand(cmd: string): CommandTokens | null {
  if (typeof cmd !== 'string') return null
  const text = cmd.trim()
  // 空串与换行：换行不是"参数分隔"，而是另一条命令，整体拒绝，绝不拆成两条执行
  if (text.length === 0) return null
  if (/[\n\r]/.test(text)) return null

  const buffer: TokenBuffer = { tokens: [], buffer: '', open: false }
  let quote: '"' | "'" | null = null

  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index)

    // 引号内：只找闭合引号；双引号里的反斜杠是转义，单引号里一律按字面处理
    if (quote !== null) {
      if (char === quote) {
        quote = null
        continue
      }
      if (char === '\\' && quote === '"' && index + 1 < text.length) {
        index += 1
        buffer.buffer += text.charAt(index)
        buffer.open = true
        continue
      }
      if (SHELL_META.test(char)) return null
      buffer.buffer += char
      buffer.open = true
      continue
    }

    if (char === '"' || char === "'") {
      quote = char
      buffer.open = true
      continue
    }
    if (/\s/.test(char)) {
      if (buffer.open) pushToken(buffer)
      continue
    }
    if (char === '\\' && index + 1 < text.length) {
      index += 1
      buffer.buffer += text.charAt(index)
      buffer.open = true
      continue
    }
    if (SHELL_META.test(char)) return null
    buffer.buffer += char
    buffer.open = true
  }

  if (quote !== null) return null
  if (buffer.open) buffer.tokens.push(buffer.buffer)
  const bin = buffer.tokens[0]
  if (!bin) return null
  return { bin, args: buffer.tokens.slice(1) }
}

/* ── 四、安全允许清单：只允许只读 / 测试 / 构建类命令 ─────────────── */

const NPM_SCRIPTS: ReadonlySet<string> = new Set(['test', 'check', 'build', 'lint'])
const GIT_READONLY: ReadonlySet<string> = new Set(['status', 'diff', 'log'])
const READONLY_BINS: ReadonlySet<string> = new Set(['ls', 'wc', 'head', 'tail', 'cat', 'shasum', 'sha256sum', 'find'])
/** npx 后面的参数只允许 `--xxx` 形式的开关 */
const TSC_FLAG = /^--[A-Za-z][A-Za-z0-9-]*$/

/** npm：只允许 `npm test` 与 `npm run test|check|build|lint`，参数个数必须完全一致 */
function npmAllowed(args: readonly string[]): boolean {
  const first = args[0]
  if (first === 'test') return args.length === 1
  if (first !== 'run') return false
  const script = args[1]
  if (script === undefined || !NPM_SCRIPTS.has(script)) return false
  return args.length === 2
}

/** node：只允许 `node --version` 与 `node --test [测试文件/过滤参数]`（不含 shell 元字符） */
function nodeAllowed(args: readonly string[]): boolean {
  const first = args[0]
  if (first === '--version') return args.length === 1
  return first === '--test'
}

/** npx：只允许 `npx tsc`，后续参数只能是 `--xxx` 形式的开关 */
function npxAllowed(args: readonly string[]): boolean {
  if (args[0] !== 'tsc') return false
  return args.slice(1).every((arg) => TSC_FLAG.test(arg))
}

/** 每条规则只回答"这个程序的这组参数允不允许跑" */
interface CommandRule {
  bin: string
  allowed(args: readonly string[]): boolean
}

const COMMAND_RULES: readonly CommandRule[] = buildRules()

function buildRules(): CommandRule[] {
  const rules: CommandRule[] = [
    { bin: 'npm', allowed: npmAllowed },
    { bin: 'node', allowed: nodeAllowed },
    { bin: 'npx', allowed: npxAllowed },
    // pytest 本体只做测试：参数交给 pytest 自己解析
    { bin: 'pytest', allowed: () => true },
    { bin: 'python3', allowed: (args) => args[0] === '-m' && args[1] === 'pytest' },
    { bin: 'git', allowed: (args) => args[0] !== undefined && GIT_READONLY.has(args[0]) },
  ]
  for (const bin of READONLY_BINS) rules.push({ bin, allowed: () => true })
  return rules
}

/**
 * 安全允许清单：只允许"只读 / 测试 / 构建"类命令。
 *   npm test / npm run test|check|build|lint；node --test / --version；npx tsc；
 *   pytest；python3 -m pytest；git status|diff|log；ls/wc/head/tail/cat/shasum/sha256sum/find。
 */
export function commandAllowed(cmd: string): boolean {
  const parsed = tokenizeCommand(cmd)
  if (!parsed) return false
  const rule = COMMAND_RULES.find((item) => item.bin === parsed.bin)
  return rule ? rule.allowed(parsed.args) === true : false
}

/* ── 五、真实执行 ─────────────────────────────────────────────────── */

/** 真实退出码归一：命令不存在 127、无执行权限 126、超时/被信号杀 124、其余异常 1 */
function exitCodeOf(result: ReturnType<typeof spawnSync>): number {
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return 127
    if (code === 'EACCES') return 126
    if (code === 'ETIMEDOUT') return 124
    return 1
  }
  if (typeof result.status === 'number') return result.status
  // 被信号杀掉（含超时）：统一记 124，便于上层判断"没跑完"
  if (result.signal) return 124
  return 1
}

/** 超时夹到 [1ms, 60s]：地面值兜底，绝不让 NaN/负数传进 spawnSync */
function boundedTimeout(timeoutMs: number): number {
  const value = Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_COMMAND_TIMEOUT_MS
  return Math.max(1, Math.min(MAX_COMMAND_TIMEOUT_MS, value))
}

/** 输出尾部摘要：stdout 与 stderr 拼起来取最后 400 字（多行也压成一段） */
function tailOf(stdout: string, stderr: string): string {
  return `${stdout}${stderr}`.slice(-OUTPUT_TAIL_CHARS)
}

/**
 * 真实执行允许清单内的命令，返回真实退出码与输出摘要。
 * - 不在清单内 / 工作目录无效 / 已取消 → null（调用方按"自报"处理）；
 * - 超时 → 124；命令不存在 → 127；无执行权限 → 126。
 */
export function runCommand(
  cmd: string,
  cwd: string,
  timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  signal?: AbortSignal,
): CommandProof | null {
  if (signal?.aborted === true) return null
  if (!commandAllowed(cmd)) return null
  const parsed = tokenizeCommand(cmd)
  if (!parsed) return null
  if (!isDirectory(cwd)) return null

  const result = spawnSync(parsed.bin, parsed.args, {
    cwd,
    timeout: boundedTimeout(timeoutMs),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: MAX_OUTPUT_BUFFER,
    windowsHide: true,
  })

  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  return {
    cmd,
    exit: exitCodeOf(result),
    source: 'executed',
    output: tailOf(stdout, stderr),
  }
}

/* ── 六、产物核验 ─────────────────────────────────────────────────── */

/**
 * 主产物：像路径才查；不存在、空文件、不是普通文件都算缺口（目录存在即通过）。
 * 主产物不做字节/指纹核对——那是 artifacts 里声明的部分。
 */
function auditDeliverable(subtask: Subtask, ctx: VerifyContext, gaps: string[]): void {
  const mainRef = cleanPathRef(subtask.deliverable)
  if (!mainRef || !PATH_HINT.test(mainRef)) return
  const fact = inspectPath(toAbsolute(ctx.cwd, mainRef))
  if (fact.kind === 'missing') gaps.push(`主产物不存在：${mainRef}`)
  else if (fact.kind === 'file' && fact.bytes === 0) gaps.push(`主产物是空文件：${mainRef}`)
  else if (fact.kind === 'other') gaps.push(`主产物不是普通文件：${mainRef}`)
}

/** 只读任务改动判定：mtime 晚于本次开始时间（含容差）且不在插件数据目录 → 改写 */
function rewrittenInReadonly(
  subtask: Subtask,
  absolute: string,
  mtimeMs: number,
  ctx: VerifyContext,
): boolean {
  if (!subtask.readOnly || ctx.startedAt === undefined) return false
  if (mtimeMs <= ctx.startedAt + MTIME_SLACK_MS) return false
  return !underPluginData(absolute, ctx.ignorePaths)
}

/** 单个文件产物：非空 → 声明字节 → 声明指纹 → 只读任务的 mtime 改写（fact 由调用方一次 stat 得到） */
function auditFileArtifact(
  subtask: Subtask,
  artifact: SubtaskReport['artifacts'][number],
  absolute: string,
  ref: string,
  fact: Extract<DiskFact, { kind: 'file' }>,
  ctx: VerifyContext,
  gaps: string[],
): void {
  if (fact.bytes === 0) gaps.push(`产物是空文件：${ref}`)

  if (artifact.bytes !== null && artifact.bytes !== fact.bytes) {
    gaps.push(`产物大小不符：${ref}（声明 ${artifact.bytes} 字节，实际 ${fact.bytes} 字节）`)
  }

  if (artifact.sha256 !== null) {
    if (!SHA256_HEX.test(artifact.sha256)) {
      gaps.push(`产物指纹格式不对（应为 64 位十六进制）：${ref}`)
    } else {
      const actual = digestOfFile(absolute)
      if (actual === null) gaps.push(`产物无法读取，算不出指纹：${ref}`)
      else if (actual !== artifact.sha256.toLowerCase()) gaps.push(`产物指纹不一致：${ref}`)
    }
  }

  if (rewrittenInReadonly(subtask, absolute, fact.mtimeMs, ctx)) {
    gaps.push(`只读任务改写了文件：${ref}`)
  }
}

/**
 * 产物与声明：存在性、非空、字节、指纹、只读改写。
 * 主产物与 artifacts 走同一套磁盘事实，只是主产物不做字节/指纹核对。
 */
function auditArtifacts(subtask: Subtask, report: SubtaskReport, ctx: VerifyContext, gaps: string[]): void {
  auditDeliverable(subtask, ctx, gaps)

  for (const artifact of report.artifacts) {
    // url/note 类产物不落盘，没有可核对的磁盘事实
    if (artifact.kind !== 'file') continue
    const ref = cleanPathRef(artifact.ref)
    if (!ref) {
      gaps.push('产物路径是空的')
      continue
    }
    const absolute = toAbsolute(ctx.cwd, ref)
    const fact = inspectPath(absolute)
    if (fact.kind === 'missing') {
      gaps.push(`产物不存在：${ref}`)
      continue
    }
    // 目录产物：存在即通过（不核对字节/指纹，也不要求非空）
    if (fact.kind === 'dir') continue
    if (fact.kind !== 'file') {
      gaps.push(`产物不是普通文件：${ref}`)
      continue
    }
    auditFileArtifact(subtask, artifact, absolute, ref, fact, ctx, gaps)
  }
}

/* ── 七、命令证据 ─────────────────────────────────────────────────── */

/** 真实执行声明里的命令；真实结果写回交卷，评审与看板看到的都是"真跑"结果 */
function executeDeclaredCommands(report: SubtaskReport, ctx: VerifyContext): CommandProof[] {
  const canRun = ctx.runCommands !== false && ctx.signal?.aborted !== true
  const proofs: CommandProof[] = []

  for (const command of report.commands) {
    const cmd = typeof command.cmd === 'string' ? command.cmd.trim() : ''
    const executed =
      canRun && cmd && commandAllowed(cmd)
        ? runCommand(cmd, ctx.cwd, ctx.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS, ctx.signal)
        : null
    proofs.push(
      executed ?? {
        ...command,
        cmd: cmd || command.cmd,
        // 没真跑就如实写"自报"，绝不伪造成实测
        source: 'self',
      },
    )
  }

  // 原地写回：调用方拿到的报告与评审看到的是同一份"真跑/自报"事实
  for (let index = 0; index < proofs.length; index += 1) {
    const proof = proofs[index]
    if (proof) report.commands[index] = proof
  }
  return proofs
}

/** 探测类命令：非 0 退出本身是证据，不当失败 */
function looksLikeProbe(cmd: string): boolean {
  return PROBE_COMMAND.test(cmd.trim())
}

/** 命令证据：代码类必须有命令；真实退出码非 0 都是缺口（非代码任务的探测类除外） */
function auditCommandProofs(subtask: Subtask, proofs: readonly CommandProof[], gaps: string[]): void {
  if (subtask.kind === 'code') {
    if (proofs.length === 0) gaps.push('代码类任务没有给出任何命令证据')
    for (const proof of proofs) {
      if (proof.exit === null) gaps.push(`命令没有退出码：${proof.cmd}`)
      else if (proof.exit !== 0) gaps.push(`命令退出码非 0：${proof.cmd}（${proof.exit}）`)
    }
    return
  }

  for (const proof of proofs) {
    if (proof.exit === null || proof.exit === 0) continue
    if (looksLikeProbe(proof.cmd)) continue // 探测类：非 0 本身是证据（例如文件不存在）
    gaps.push(`命令退出码非 0：${proof.cmd}（${proof.exit}）`)
  }
}

/* ── 八、入口 ─────────────────────────────────────────────────────── */

/** 去掉空串、去重：界面与提示词里每一行都必须是"具体缺口" */
function normalizeGaps(raw: readonly string[]): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const gap of raw) {
    const text = gap.trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    unique.push(text)
  }
  return unique
}

/** 交卷状态缺口：done 之外的每一个状态都按未完成处理，并写清是哪个状态 */
function statusGaps(status: SubtaskReport['status']): string[] {
  if (status === 'done') return []
  if (status === 'partial') return ['交卷状态是 partial（按未完成处理）']
  return [`交卷状态是 ${status}（按未完成处理）`]
}

/** 验收缺口：没过 → 记一条；过了却没证据 → 也记一条（"口说无凭"不算通过） */
function acceptanceGaps(checks: readonly Check[]): string[] {
  const gaps: string[] = []
  for (const check of checks) {
    if (check.result !== 'pass') {
      gaps.push(`${check.id} 没有通过（${check.result}）`)
      continue
    }
    if (!check.evidence.trim()) gaps.push(`${check.id} 判了通过但没有给出证据`)
  }
  return gaps
}

/**
 * 核验一份子任务交卷：返回结构化结论（是否通过 + 逐条结果 + 缺口）。
 * `evidenceOk=false` 时直接判不通过（证据不合规；后面的产物检查只作为补充说明）。
 */
export function verifyReport(subtask: Subtask, input: VerifyInput, ctx: VerifyContext): VerifyOutcome {
  const report = input.report
  const evidenceOk = input.evidenceOk === true
  const checks: Check[] = coverAcceptance(subtask, report)
  const gaps: string[] = []

  if (!evidenceOk) gaps.push('证据块不合规（缺暗号/格式错误/疑似抄任务书示例）')
  gaps.push(...statusGaps(report.status), ...acceptanceGaps(checks))

  auditArtifacts(subtask, report, ctx, gaps)
  const proofs = executeDeclaredCommands(report, ctx)
  auditCommandProofs(subtask, proofs, gaps)

  const unique = normalizeGaps(gaps)
  return {
    passed: evidenceOk && unique.length === 0,
    checks,
    gaps: unique.slice(0, MAX_GAP_COUNT),
    evidenceOk,
  }
}
