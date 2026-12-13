// 11.5.0 服务编排（DSH 0.3.0-rc.1 严格验真对账＋从零隔离沙盒＋跨产物信息守恒）：
//   1) 澄清优先 + 记忆传承重拆（replan 继承已有回答，不二次打扰）；
//   2) 隔离沙盒 ＋ tools.guard 单调防偷看门禁（「从零开始」自动迁入 .workplan-runs/<planId>/，彻底屏蔽历史旧文件）；
//   3) 全链路新鲜成果指纹账本 + 睁眼分层信息守恒终审；
//   4) 严格单调闭环对账（曾阻断计划只展示未修/损坏文件绝不洗白，真修好并同步校准 verify/report 才结项）；
//   5) 起飞前同步安检（budget 下限校验 + resume 预算预检 + archive/cleanup_stale 离线清理）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync, } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { capabilityNotes, hostCapacity, probeCapabilities } from './capabilities.js';
import { attemptsFor, resolveConfig } from './config.js';
import { Store10 } from './store.js';
import { isApprovalOrSmallTalk, isDiscussionOnly, needsModelReview, reviewTriage, triageTask } from './triage.js';
import { createPlan10, detectFreshStart, executableNodes, extractUserReferencedPaths, planProgress, refreshReady, setNodeState, setPlanState, } from './plan.js';
import { stableId } from './ids.js';
import { parsePlanPayload, planWithModel, preflightQuestions } from './planner.js';
import { checkFollowupWithModel, dedupeQuestions, reconWorkspace, understandWithModel, } from './understand.js';
import { isFinalDeliverableNode, nextReady, runPlan10 } from './scheduler.js';
import { billed, estimateNodeTokens, Ledger10, recommendedBudgetFor } from './ledger.js';
import { createSubagentExecutor10, readChildPressure, readSessionTokenUsage, restrictChildTools } from './executor.js';
import { filterSafeCapabilities } from './repair-router.js';
import { deliverableGaps, safePath, typedChecks, verifyNode } from './verify.js';
import { judgeNode } from './judge.js';
import { extractArtifactManifest, formatUpstreamManifestBlock } from './manifest.js';
import { mergeLanes } from './merge.js';
import { analyzeAssemble, detectDeliverableCorruption, planAssemble, writeAssembled } from './assemble.js';
import { buildNodeBrief, parseChildReportRecord } from './evidence.js';
import { callModel10, selectionOf } from './model.js';
import { mapLevel, resolveSupportedLevels } from './effort.js';
import { DEFAULT_BUDGET, isRecord, } from './types.js';
const MAX_HANDLED_FINGERPRINTS = 500;
export class WorkplanService10 {
    ctx;
    config;
    store;
    aborts = new Map();
    runningRuns = new Map();
    recent = new Map();
    handled = new Set();
    pendingByKey = new Map();
    activeChildren = new Map();
    childEndListeners = new Map();
    disposed = false;
    constructor(ctx, config, storeDir) {
        this.ctx = ctx;
        this.config = resolveConfig(config);
        this.store = new Store10(storeDir);
    }
    get caps() {
        return probeCapabilities(this.ctx);
    }
    waitForRunning(planId) {
        return this.runningRuns.get(planId) ?? null;
    }
    isRunning(planId) {
        return this.runningRuns.has(planId);
    }
    isSessionOnline(sessionId) {
        if (!sessionId)
            return false;
        try {
            return Boolean(this.ctx.get('agents')?.get(sessionId));
        }
        catch {
            return false;
        }
    }
    sanitizeRuntimeState(plan) {
        if (plan.state === 'running' && !this.runningRuns.has(plan.planId)) {
            setPlanState(plan, 'paused', '检测到上次运行已中断（后台无活跃执行器），已自动修正为已暂停');
            this.store.save(plan);
        }
        return plan;
    }
    /** DSH 0.3.0-rc.1 原生 tools/result 钩子：登记主对话通过 present 或写文件交付的产物路径 */
    onToolResult(exec, result) {
        try {
            const agent = exec?.agent;
            const sessionId = agent?.session?.id;
            const header = agent?.session?.header;
            if (!agent || !sessionId || header?.parentSession || header?.origin === 'subagent')
                return;
            if (result?.isError === true || result?.ok === false)
                return;
            const toolName = String(exec.name ?? '').toLowerCase();
            const isWriteTool = ['write', 'edit', 'write_file', 'edit_file', 'str_replace_editor', 'apply_patch'].includes(toolName);
            if (toolName !== 'present' && !isWriteTool) {
                return;
            }
            const paths = extractPathsFromToolCall(exec.args ?? exec.arguments, result);
            if (paths.length === 0)
                return;
            const plan = this.store.loadBySession(sessionId);
            if (!plan || plan.state === 'done' || plan.state === 'cancelled')
                return;
            const existing = new Set(plan.presentedDeliverables ?? []);
            let changed = false;
            for (const item of paths) {
                if (!existing.has(item)) {
                    existing.add(item);
                    changed = true;
                }
            }
            if (isWriteTool) {
                const written = new Set(plan.hostWrittenDeliverables ?? []);
                for (const item of paths) {
                    if (!written.has(item)) {
                        written.add(item);
                        changed = true;
                    }
                }
                plan.hostWrittenDeliverables = [...written].slice(0, 50);
            }
            if (changed) {
                plan.presentedDeliverables = [...existing].slice(0, 50);
                this.store.save(plan);
            }
        }
        catch {
            // 不因交付路径登记异常影响宿主工具链
        }
    }
    /** DSH 0.3.0-rc.1 原生 agent/turn-stopping 钩子：主对话交货收尾时自动与硬盘成品对账结项 */
    onTurnStopping(payload) {
        try {
            const agent = payload?.agent;
            const sessionId = agent?.session?.id;
            const header = agent?.session?.header;
            if (!agent || !sessionId || header?.parentSession || header?.origin === 'subagent')
                return;
            const plan = this.store.loadBySession(sessionId);
            if (!plan || this.runningRuns.has(plan.planId))
                return;
            if (plan.state === 'done' || plan.state === 'cancelled' || plan.state === 'running' || plan.state === 'draft') {
                return;
            }
            if (this.reconcilePlanWithDisk(plan)) {
                this.store.save(plan);
            }
        }
        catch {
            // ignore
        }
    }
    /** DSH 0.3.0-rc.1 原生 agent/disposed 钩子：主会话关闭时立即收尾后台计划，避免留下幽灵 running */
    onAgentDisposed(payload) {
        try {
            const sessionId = payload?.agent?.session?.id ?? payload?.agent?.id;
            if (!sessionId)
                return;
            for (const plan of this.store.liveForSession(sessionId)) {
                const controller = this.aborts.get(plan.planId);
                if (controller)
                    controller.abort(new Error('SESSION_DISPOSED'));
                if (plan.state === 'running') {
                    setPlanState(plan, 'paused', '所在会话已关闭，已自动暂停并释放后台任务');
                    this.store.save(plan);
                }
            }
        }
        catch {
            // ignore
        }
    }
    reconcilePlanWithDisk(plan) {
        if (this.runningRuns.has(plan.planId))
            return false;
        if (!['paused', 'blocked', 'ready'].includes(plan.state))
            return false;
        const cwd = plan.cwd;
        if (!cwd)
            return false;
        const packages = plan.nodes.filter((node) => node.kind === 'package');
        const deliverablePkgs = packages.filter((pkg) => /[\\/]|\.[A-Za-z0-9]{1,8}$/.test(pkg.deliverable.trim()));
        if (deliverablePkgs.length === 0)
            return false;
        const presented = new Set((plan.presentedDeliverables ?? []).map((p) => p.trim().replace(/^\.\//, '')).filter(Boolean));
        const presentedNames = new Set([...presented].map((p) => basename(p)));
        const hostWritten = new Set((plan.hostWrittenDeliverables ?? []).map((p) => p.trim().replace(/^\.\//, '')).filter(Boolean));
        const hostWrittenNames = new Set([...hostWritten].map((p) => basename(p)));
        const failedNodes = plan.nodes.filter((n) => n.state === 'blocked' || n.verify?.passed === false || n.report?.status === 'blocked');
        const hasPriorFailure = failedNodes.length > 0;
        const lastFailureAt = failedNodes.reduce((max, n) => Math.max(max, n.finishedAt ?? 0), 0) || plan.updatedAt || plan.createdAt;
        const allLanesFinished = deliverablePkgs.every((pkg) => {
            const lanes = plan.nodes.filter((n) => n.kind === 'lane' && n.parentId === pkg.id);
            return lanes.length > 0 && lanes.every((l) => l.state === 'done');
        });
        if (!allLanesFinished && presented.size === 0)
            return false;
        for (const pkg of deliverablePkgs) {
            const ref = pkg.deliverable.trim().replace(/^\.\//, '');
            const gaps = deliverableGaps({ ...pkg, readOnly: false }, { cwd, freshStart: plan.freshStart === true, planCreatedAt: plan.createdAt });
            if (gaps.length > 0)
                return false;
            const typed = typedChecks(pkg, cwd);
            if (typed.some((item) => item.result !== 'pass'))
                return false;
            // 11.5.0 结构健康门禁：存在 JSON 语法错误或双份 HTML 拼接损坏时绝不允许自动结项
            const abs = safePath(cwd, ref);
            if (!abs || !existsSync(abs))
                return false;
            try {
                const buf = readFileSync(abs);
                const sliced = buf.length > 512 * 1024 ? buf.subarray(0, 512 * 1024) : buf;
                const corruption = detectDeliverableCorruption(ref, sliced.toString('utf8'));
                if (corruption)
                    return false;
            }
            catch {
                return false;
            }
            // 11.5.0 严格验真才放行：只要存在曾失败/阻断节点，必须证明主对话在失败后真正重新修改/覆写了成品，仅调用 present 展示旧/坏文件绝不洗白
            if (hasPriorFailure) {
                const rewrittenByHost = hostWritten.has(ref) || hostWrittenNames.has(basename(ref));
                let freshAfterFailure = false;
                try {
                    freshAfterFailure = statSync(abs).mtimeMs > lastFailureAt + 1_000;
                }
                catch {
                    freshAfterFailure = false;
                }
                if (!rewrittenByHost && !freshAfterFailure)
                    return false;
            }
            const pkgLanes = plan.nodes.filter((n) => n.kind === 'lane' && n.parentId === pkg.id);
            const pkgLanesDone = pkgLanes.length > 0 && pkgLanes.every((l) => l.state === 'done');
            const pkgPresented = presented.has(ref) || presentedNames.has(basename(ref));
            if (!pkgLanesDone && !pkgPresented)
                return false;
        }
        const now = Date.now();
        for (const node of plan.nodes) {
            node.failure = null;
            if (node.state !== 'done') {
                node.state = 'done';
                if (node.startedAt === null)
                    node.startedAt = now;
                node.finishedAt = now;
            }
            if (node.verify && node.verify.passed === false) {
                node.verify = {
                    passed: true,
                    checks: node.verify.checks.map((c) => (c.result === 'pass' ? c : { ...c, result: 'pass', evidence: '主对话补齐重修后复核通过' })),
                    gaps: [],
                    evidenceOk: true,
                };
            }
            if (node.report && node.report.status === 'blocked') {
                node.report = {
                    ...node.report,
                    status: 'done',
                    openQuestions: [],
                    summary: `已由主对话修补完整并通过结构与验收复核（${node.deliverable}）`,
                };
            }
        }
        plan.reconciledByHost = true;
        plan.pendingQuestions = [];
        plan.clarification = [];
        setPlanState(plan, 'done', hasPriorFailure
            ? '检测到主对话在阻断后已重新修补交付物并通过结构与验收全部核查，自动同步校准并结项'
            : '检测到主对话已直接补齐并交付最终成果，自动对账结项');
        return true;
    }
    /* ───────────────────────── 子代理创建 & 工具裁剪 ───────────────────────── */
    onAgentCreated(payload) {
        try {
            const agent = payload?.agent;
            const parentSession = agent?.session?.header?.parentSession;
            if (!agent || !parentSession)
                return;
            let label = '';
            const events = agent.session?.snapshotEvents?.();
            if (Array.isArray(events)) {
                for (const ev of events) {
                    if (ev?.type === 'subagent/descriptor' && ev.data && typeof ev.data === 'object') {
                        const candidate = ev.data.label;
                        if (typeof candidate === 'string') {
                            label = candidate;
                            break;
                        }
                    }
                }
            }
            if (label.startsWith('workplan:')) {
                const pending = this.pendingByKey.get(`${parentSession}::${label}`);
                if (pending && agent.session) {
                    pending.session = agent.session;
                    if (agent.session.id)
                        this.activeChildren.set(agent.session.id, pending);
                    this.captureChildTelemetry(pending, agent.session);
                }
                restrictChildTools(agent, pending ? pending.node : false);
                return;
            }
            // 若宿主未把 label 写入 session 事件，检查当前是否存在该父会话的待创建 workplan 子节点
            for (const [key, entry] of this.pendingByKey) {
                if (key.startsWith(`${parentSession}::workplan:`)) {
                    if (agent.session) {
                        entry.session = agent.session;
                        if (agent.session.id)
                            this.activeChildren.set(agent.session.id, entry);
                        this.captureChildTelemetry(entry, agent.session);
                    }
                    restrictChildTools(agent, entry.node);
                    return;
                }
            }
        }
        catch {
            // 绝不因工具裁剪阻断子代理启动
        }
    }
    /** DSH 0.3.0-rc.1 原生 subagent/start 生命周期钩子：抢先绑定并实施最小白名单裁剪 */
    onSubagentStart(info) {
        try {
            if (!info?.id)
                return;
            const active = this.activeChildren.get(info.id);
            const liveAgent = this.ctx.get('agents')?.get(info.id);
            if (active) {
                if (liveAgent)
                    restrictChildTools(liveAgent, active.node);
                if (liveAgent?.session) {
                    active.session = liveAgent.session;
                    this.captureChildTelemetry(active, liveAgent.session);
                }
            }
        }
        catch {
            // ignore
        }
    }
    /** DSH 0.3.0-rc.1 原生 tools.guard 单调防偷看门禁：freshStart 模式下严防子代理偷看历史旧文件 */
    guardChildToolCall(exec) {
        try {
            const agent = exec?.agent;
            const childSessionId = agent?.session?.id;
            const parentSession = agent?.session?.header?.parentSession;
            let active = childSessionId ? this.activeChildren.get(childSessionId) : undefined;
            if (!active && parentSession) {
                for (const [key, entry] of this.pendingByKey) {
                    if (key.startsWith(`${parentSession}::workplan:`)) {
                        active = entry;
                        break;
                    }
                }
            }
            if (!active || !active.plan.freshStart)
                return undefined;
            const cwd = active.plan.cwd;
            if (!cwd)
                return undefined;
            const cwdAbs = resolve(cwd);
            const runRel = (active.plan.runDir || `.workplan-runs/${active.plan.planId}`).replace(/^\.\//, '');
            const runDirAbs = resolve(cwdAbs, runRel);
            const cutoff = (active.plan.createdAt ?? Date.now()) - 2_000;
            const allowedRefs = new Set((active.plan.userReferencedPaths ?? [])
                .map((p) => p.trim())
                .filter(Boolean)
                .map((p) => (isAbsolute(p) ? resolve(p) : resolve(cwdAbs, p))));
            const writableDeliverables = new Set([...collectWritableOriginals(active.plan)].map((p) => (isAbsolute(p) ? resolve(p) : resolve(cwdAbs, p))));
            const isPathAllowed = (candidateAbs, allowDirOnlyInRun = true) => {
                if (insideDir(runDirAbs, candidateAbs))
                    return true;
                if (!insideDir(cwdAbs, candidateAbs))
                    return true;
                if (allowedRefs.has(candidateAbs) && !writableDeliverables.has(candidateAbs))
                    return true;
                if (!existsSync(candidateAbs))
                    return true;
                try {
                    const st = statSync(candidateAbs);
                    if (st.isDirectory())
                        return allowDirOnlyInRun ? false : st.mtimeMs >= cutoff;
                    return st.mtimeMs >= cutoff;
                }
                catch {
                    return false;
                }
            };
            const hintPaths = active.node.inputs.length > 0
                ? `（本步合法新鲜输入：${active.node.inputs.slice(0, 4).join('、')}）`
                : `（可用沙盒目录：${runRel}/）`;
            const denyMsg = (target) => `隔离门禁拦截：当前任务已设定「完全从零开始」，禁止读取或扫描历史旧路径「${target}」${hintPaths}`;
            const tool = String(exec.name ?? '').toLowerCase();
            const rawArgs = exec.arguments ?? exec.args;
            const args = isRecord(rawArgs) ? rawArgs : {};
            if (['read', 'read_file', 'read_image', 'view_file'].includes(tool) ||
                (tool === 'str_replace_editor' && String(args.command ?? '').toLowerCase() === 'view')) {
                const rawPath = String(args.file_path ?? args.path ?? args.target_file ?? '').trim();
                if (!rawPath)
                    return undefined;
                const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwdAbs, rawPath);
                if (!isPathAllowed(abs, true))
                    return denyMsg(rawPath);
                return undefined;
            }
            if (['glob', 'grep', 'find', 'list_dir', 'ls', 'find_by_name', 'grep_search'].includes(tool)) {
                const rawDir = String(args.path ?? args.dir ?? args.directory ?? args.root ?? args.SearchPath ?? args.SearchDirectory ?? '').trim();
                const rawPat = String(args.pattern ?? '').trim().replace(/^\.\//, '');
                if (!rawDir || rawDir === '.') {
                    if (tool === 'glob' && (rawPat === runRel || rawPat.startsWith(`${runRel}/`))) {
                        return undefined;
                    }
                    return denyMsg(rawDir || '.');
                }
                const abs = isAbsolute(rawDir) ? resolve(rawDir) : resolve(cwdAbs, rawDir);
                if (!isPathAllowed(abs, true))
                    return denyMsg(rawDir);
                return undefined;
            }
            if (['bash', 'tool:bash', 'shell', 'run_command'].includes(tool)) {
                const cmd = String(args.command ?? args.cmd ?? '').trim();
                if (!cmd)
                    return undefined;
                const strippedOutRedirects = cmd
                    .replace(/(?:1?>?>|&>)\s*['"]?([^\s'";|&]+)['"]?/g, ' ')
                    .replace(/\bmkdir\b(?:\s+-[a-zA-Z]+)*(?:\s+['"]?[^\s'";|&]+['"]?)+/g, ' ');
                const pathRe = /(?:^|[\s"'`=(,])(\.?\/?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.*-]*|[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?=$|[\s"'`),;|&\n])/g;
                for (const m of strippedOutRedirects.matchAll(pathRe)) {
                    const tok = (m[1] ?? '').trim();
                    if (!tok || tok.startsWith('http://') || tok.startsWith('https://'))
                        continue;
                    if (tok.includes('*')) {
                        const basePart = tok.split('*')[0].replace(/\/$/, '') || '.';
                        const baseAbs = isAbsolute(basePart) ? resolve(basePart) : resolve(cwdAbs, basePart);
                        if (!isPathAllowed(baseAbs, true))
                            return denyMsg(tok);
                        continue;
                    }
                    const abs = isAbsolute(tok) ? resolve(tok) : resolve(cwdAbs, tok);
                    if (!isPathAllowed(abs, true))
                        return denyMsg(tok);
                }
                const scriptScanRe = /(?:listdir|readdir(?:Sync)?|scandir|walk|glob)\s*\(\s*['"](\.|[^'"]+)['"]/g;
                for (const m of strippedOutRedirects.matchAll(scriptScanRe)) {
                    const rawDir = (m[1] ?? '').trim();
                    if (!rawDir)
                        continue;
                    const abs = isAbsolute(rawDir) ? resolve(rawDir) : resolve(cwdAbs, rawDir);
                    if (!isPathAllowed(abs, true))
                        return denyMsg(rawDir);
                }
                if (/\b(?:ls|find|tree|du)\b/.test(strippedOutRedirects)) {
                    const hasSandboxTarget = strippedOutRedirects.includes(runRel);
                    const refsAllowedOnly = allowedRefs.size > 0 && [...allowedRefs].some((p) => strippedOutRedirects.includes(p));
                    if (!hasSandboxTarget && !refsAllowedOnly) {
                        const bareArgs = strippedOutRedirects
                            .replace(/^[A-Za-z0-9_./-]*\b(?:ls|find|tree|du)\b/, '')
                            .trim()
                            .split(/\s+/);
                        for (const arg of bareArgs) {
                            const clean = arg.replace(/^['"]|['"]$/g, '');
                            if (!clean || clean.startsWith('-'))
                                continue;
                            const abs = isAbsolute(clean) ? resolve(clean) : resolve(cwdAbs, clean);
                            if (!isPathAllowed(abs, true))
                                return denyMsg(clean);
                        }
                        if (bareArgs.every((a) => !a || a.startsWith('-'))) {
                            return denyMsg('.');
                        }
                    }
                }
            }
            return undefined;
        }
        catch {
            return undefined;
        }
    }
    /** DSH 0.3.0-rc.1 纯 JS 转发器：避免运行时动态注册 Cordis effect，防止停机态 INACTIVE_EFFECT 崩溃 */
    subscribeChildEnd(childId, listener) {
        if (!childId || this.disposed) {
            if (childId && this.disposed) {
                queueMicrotask(() => {
                    try {
                        listener(abortedEndInfo(childId));
                    }
                    catch {
                        // ignore
                    }
                });
            }
            return () => { };
        }
        let listeners = this.childEndListeners.get(childId);
        if (!listeners) {
            listeners = new Set();
            this.childEndListeners.set(childId, listeners);
        }
        listeners.add(listener);
        return () => {
            const set = this.childEndListeners.get(childId);
            if (!set)
                return;
            set.delete(listener);
            if (set.size === 0)
                this.childEndListeners.delete(childId);
        };
    }
    /** DSH 0.3.0-rc.1 原生 subagent/end 生命周期钩子：在会话销毁前抢存真实用量与 tokenMeter 压力，并转发纯 JS 事件 */
    onSubagentEnd(info) {
        try {
            if (!info?.id)
                return;
            const active = this.activeChildren.get(info.id);
            if (active) {
                const liveSession = this.ctx.get('sessions')?.get(info.id) ?? active.session;
                if (liveSession)
                    this.captureChildTelemetry(active, liveSession);
            }
            const listeners = this.childEndListeners.get(info.id);
            if (listeners && listeners.size > 0) {
                const snapshot = [...listeners];
                this.childEndListeners.delete(info.id);
                for (const listener of snapshot) {
                    try {
                        listener(info);
                    }
                    catch {
                        // 单个回调异常不影响其他监听器
                    }
                }
            }
        }
        catch {
            // ignore
        }
    }
    captureChildTelemetry(active, session) {
        const captured = readSessionTokenUsage(session);
        if (captured)
            active.capturedUsage = captured;
        const pressure = readChildPressure(this.ctx, session);
        if (pressure)
            active.capturedPressure = pressure;
    }
    /* ───────────────────────── 自动触发 ───────────────────────── */
    async onPreStep(payload, next) {
        try {
            const agent = payload.agent;
            const header = agent?.session?.header;
            if (header?.parentSession || header?.origin === 'subagent') {
                const active = agent?.session?.id ? this.activeChildren.get(agent.session.id) : undefined;
                if (active) {
                    restrictChildTools(agent, active.node);
                    if (agent.session) {
                        if (!active.session)
                            active.session = agent.session;
                        this.captureChildTelemetry(active, agent.session);
                    }
                }
                return next();
            }
            await this.maybeAutoPlan(payload);
        }
        catch (error) {
            this.warn(`自动触发失败：${messageOf(error)}`);
        }
        return next();
    }
    latestUserMessage(messages) {
        for (let index = messages.length - 1; index >= 0; index -= 1) {
            const message = messages[index];
            if (!message || message.role !== 'user')
                continue;
            const sourceKind = message.source?.kind;
            if (typeof sourceKind === 'string' && sourceKind !== 'user')
                continue;
            const text = message.content
                .map((block) => (block.type === 'text' ? block.text : ''))
                .join('\n')
                .trim();
            if (text)
                return { text, id: typeof message.id === 'string' ? message.id : null };
        }
        return null;
    }
    markHandled(key) {
        if (this.handled.has(key))
            return;
        if (this.handled.size >= MAX_HANDLED_FINGERPRINTS) {
            const oldest = this.handled.values().next().value;
            if (oldest !== undefined)
                this.handled.delete(oldest);
        }
        this.handled.add(key);
    }
    async maybeAutoPlan(payload) {
        if (this.disposed || !this.config.autoTrigger)
            return;
        const agent = payload.agent;
        const sessionId = agent?.session?.id;
        if (!agent || !sessionId)
            return;
        const header = agent.session?.header;
        if (header?.parentSession || header?.origin === 'subagent')
            return;
        const latest = this.latestUserMessage(payload.messages);
        if (!latest)
            return;
        const text = latest.text;
        if (isGoalRoundText(text))
            return;
        if (this.hasActiveGoal(agent))
            return;
        this.pushRecent(sessionId, text);
        if (text.length < 4)
            return;
        if (isApprovalOrSmallTalk(text) || isDiscussionOnly(text))
            return;
        if (/(批准执行|同意执行|按此执行|开始执行)/.test(text) && text.length <= 300)
            return;
        const key = `${sessionId}::${latest.id || text.slice(0, 40)}`;
        if (this.handled.has(key))
            return;
        this.markHandled(key);
        const live = this.store.liveForSession(sessionId);
        const current = live[0];
        if (current && current.state !== 'blocked') {
            if (text.length <= 200 && !current.task.includes(text)) {
                current.task = `${current.task}\n\n【用户补充】\n${text}`;
                this.store.save(current);
            }
            return;
        }
        const triage = triageTask(text);
        if (triage.kind === 'simple')
            return;
        const context = (this.recent.get(sessionId) ?? []).slice(0, -1).slice(-4).join('\n---\n');
        const created = await this.planTask({
            sessionId,
            agent,
            task: text,
            mode: 'auto',
            ...(context ? { context } : {}),
            selection: payload.modelSelection ?? selectionOf(agent),
        });
        if (!created.plan)
            return;
        if (created.plan.pendingQuestions.length > 0)
            return;
        if (!this.config.autoRun)
            return;
        void this.runPlanFor({
            sessionId,
            planId: created.plan.planId,
            agent,
            mode: 'async',
        }).catch((error) => this.warn(`后台执行失败：${messageOf(error)}`));
    }
    hasActiveGoal(agent) {
        try {
            const goals = this.ctx.get('goals');
            const view = goals?.get?.(agent);
            return view?.phase === 'active' || view?.phase === 'blocked';
        }
        catch {
            return false;
        }
    }
    pushRecent(sessionId, text) {
        const list = this.recent.get(sessionId) ?? [];
        list.push(text);
        while (list.length > 8)
            list.shift();
        this.recent.set(sessionId, list);
    }
    explicitClarification(task, assumptions, understanding = '') {
        if (!/(必须先.*(询问|确认|问)|先问清楚|不清楚.*(先问|询问)|得到用户.*(答复|确认).*(再|才).*开始)/i.test(task)) {
            return [];
        }
        const core = understanding.trim() || assumptions[0] || '按任务原文的字面要求执行';
        const assumptionText = assumptions.length > 0 ? `（默认做法：${assumptions.slice(0, 2).join('；').slice(0, 120)}）` : '';
        return [
            {
                id: 'confirm_scope',
                question: `我对任务的理解是：${core.slice(0, 180)}${assumptionText}。是否按此理解直接开始？`,
                whyMatters: '确认我对您真实意图的理解是否准确；选“可以”后将立即生成施工方案并全速执行，无需多余问答。',
                options: ['可以，理解准确，按此方案开始（推荐）', '我要补充或修改要求'],
                default: '可以，理解准确，按此方案开始（推荐）',
            },
        ];
    }
    /* ───────────────────────── 澄清通道 ───────────────────────── */
    async rebuildWithAnswers(plan, answers, agent) {
        const block = answers
            .map((item, index) => `A${index + 1}. ${item.question} → ${item.answer}`)
            .join('\n');
        const wasLazy = plan.blueprintPending === true;
        const baseTask = plan.task.replace(/\n\n【用户已确认，必须逐条落实】[\s\S]*$/, '').trim();
        const answeredTask = `${baseTask}\n\n【用户已确认，必须逐条落实】\n${block}`;
        plan.answers = answers;
        plan.task = answeredTask;
        const selection = selectionOf(agent);
        if (!selection || !this.caps.llm) {
            plan.notes.push('已收到用户回答，但没有可用模型生成终稿蓝图；停在待确认，不使用旧计划硬跑');
            return { ok: false, error: '没有可用模型按回答生成计划，已停在待确认' };
        }
        const freshStart = detectFreshStart(answeredTask, answers);
        const userReferencedPaths = extractUserReferencedPaths(baseTask);
        const recon = freshStart ? '' : plan.workspaceRecon || reconWorkspace(plan.cwd, baseTask);
        const enrichedParts = [];
        if (plan.deepUnderstanding) {
            enrichedParts.push(`【阶段一深度理解】\n${plan.deepUnderstanding}`);
        }
        if (freshStart) {
            enrichedParts.push(`【隔离沙盒纪律】用户已明确从零开始，严禁读取或参考历史旧文件；中间产物将隔离在 .workplan-runs/${plan.planId}/ 下${userReferencedPaths.length > 0 ? `；仅用户点名路径可读：${userReferencedPaths.join('、')}` : ''}。`);
        }
        else if (recon) {
            enrichedParts.push(`【当前工作区现状】\n${recon}`);
        }
        enrichedParts.push('【提示】需求澄清已全部完成，本次只需专注输出最优质、高并行的工作包/车道终稿蓝图，questions 必须输出 []。');
        enrichedParts.push(answeredTask);
        const outcome = await planWithModel(enrichedParts.join('\n\n'), this.modelCall(selection, 'high'));
        if (!outcome.ok || outcome.packages.length === 0) {
            const why = outcome.error ?? '模型没有返回可用计划';
            plan.notes.push(`按回答生成终稿蓝图失败：${why}；停在待确认，不使用旧计划硬跑`);
            return { ok: false, error: `按回答生成计划失败：${why}` };
        }
        let fresh;
        try {
            fresh = createPlan10({
                planId: plan.planId,
                task: answeredTask,
                sessionId: plan.sessionId,
                cwd: plan.cwd,
                packages: outcome.packages,
                requirements: mergeRequirements(outcome.requirements, answers),
                triage: plan.triage,
                intent: outcome.intent || plan.intent,
                qualityMode: plan.qualityMode,
                economyMode: plan.economyMode,
                budget: { maxTokens: plan.budget.maxTokens, reserveTokens: plan.budget.reserveTokens },
                warnings: outcome.warnings,
                freshStart,
                userReferencedPaths,
            });
        }
        catch (error) {
            const message = messageOf(error);
            plan.notes.push(`按回答生成蓝图不合法：${message}；停在待确认`);
            return { ok: false, error: `按回答生成计划不合法：${message}` };
        }
        plan.nodes = fresh.nodes;
        plan.intent = fresh.intent;
        plan.fingerprint = fresh.fingerprint;
        plan.budget = fresh.budget;
        plan.requirements = fresh.requirements;
        const rawAssumptions = outcome.assumptions.length > 0 ? outcome.assumptions : (plan.assumptions ?? []);
        plan.assumptions = filterConflictingAssumptions(rawAssumptions, freshStart);
        if (fresh.freshStart) {
            plan.freshStart = true;
            if (fresh.runDir)
                plan.runDir = fresh.runDir;
            else
                delete plan.runDir;
            plan.workspaceRecon = '';
        }
        else {
            delete plan.freshStart;
            delete plan.runDir;
        }
        if (fresh.userReferencedPaths && fresh.userReferencedPaths.length > 0) {
            plan.userReferencedPaths = fresh.userReferencedPaths;
        }
        else {
            delete plan.userReferencedPaths;
        }
        plan.pendingQuestions = [];
        plan.clarification = [];
        plan.blueprintPending = false;
        plan.decisions = [];
        plan.degradation = null;
        this.chargePlanUsage(plan, outcome.usage);
        plan.usage.requests += outcome.usage?.requests ?? 0;
        const laneCount = plan.nodes.filter((node) => node.kind === 'lane').length;
        const pkgCount = plan.nodes.filter((node) => node.kind === 'package').length;
        plan.notes.push(wasLazy
            ? `阶段二：已结合深度理解与用户回答一次性拆出终稿蓝图（包 ${pkgCount} 个、车道 ${laneCount} 条），未浪费草图 Token`
            : '已按用户回答重建计划，旧计划的默认值已丢弃');
        plan.notes.push(...answers.map((item) => `用户回答：${item.question} → ${item.answer}`));
        ensureAnswerCoverage(plan);
        if (plan.state === 'awaiting-confirm')
            setPlanState(plan, 'ready');
        return { ok: true };
    }
    async askDecision(input) {
        const plan = this.loadPlan(input.sessionId, input.planId);
        if (!plan)
            return { ok: false, started: false, answers: [], error: '找不到计划' };
        if (plan.state === 'done')
            return { ok: false, started: false, answers: [], error: '计划已完成' };
        if (plan.state === 'cancelled') {
            return { ok: false, started: false, answers: [], error: '计划已取消' };
        }
        if (plan.state === 'running') {
            return {
                ok: false,
                started: false,
                answers: [],
                error: '计划正在执行；等它卡住后再决策，避免边跑边改',
            };
        }
        if (plan.state === 'awaiting-confirm') {
            return this.askClarifications({
                sessionId: input.sessionId,
                planId: plan.planId,
                agent: input.agent,
                autoRun: input.autoRun,
            });
        }
        const blocked = plan.nodes.find((node) => node.state === 'blocked');
        if (!blocked) {
            return {
                ok: false,
                started: false,
                answers: [],
                error: '没有具体卡住的节点；用 control resume 重试或 cancel',
            };
        }
        const text = input.question.trim();
        if (!text)
            return { ok: false, started: false, answers: [], error: '决策问题不能为空' };
        const options = (input.options ?? [])
            .map((item) => String(item).trim())
            .filter(Boolean)
            .slice(0, 6);
        const question = {
            id: `decision_${Date.now().toString(36)}`,
            question: text.slice(0, 300),
            options,
            default: options[0] ?? '按你的建议',
        };
        plan.clarification = [question];
        plan.pendingQuestions = [question.question];
        plan.pendingDecisionNodeId = blocked.id;
        if (plan.state === 'blocked' || plan.state === 'paused')
            setPlanState(plan, 'awaiting-confirm');
        this.store.save(plan);
        return this.askNodeDecision({
            planId: plan.planId,
            agent: input.agent,
            autoRun: input.autoRun,
        });
    }
    async askNodeDecision(input) {
        const plan = this.store.load(input.planId);
        if (!plan)
            return { ok: false, started: false, answers: [], error: '找不到计划' };
        const questions = plan.clarification ?? [];
        const node = plan.nodes.find((item) => item.id === plan.pendingDecisionNodeId);
        if (!node || questions.length === 0) {
            return { ok: false, started: false, answers: [], error: '没有可继续的卡住节点' };
        }
        const service = this.ctx.get('userQuestions');
        const resolved = await askQuestionsOrFallback(service, input.agent, questions, '卡点');
        if (!resolved.ok) {
            if (resolved.note)
                plan.notes.push(resolved.note);
            this.store.save(plan);
            return {
                ok: false,
                started: false,
                answers: resolved.answers.map((item) => `${item.question} → ${item.answer}`),
                error: resolved.error,
            };
        }
        if (resolved.note)
            plan.notes.push(resolved.note);
        const answers = resolved.answers;
        plan.answers = [...(plan.answers ?? []), ...answers];
        const decisionBlock = `\n\n【用户决策（必须照做，不要重新问）】\n${answers
            .map((item) => `Q: ${item.question}\nA: ${item.answer}`)
            .join('\n')}`;
        node.goal = `${node.goal}${decisionBlock}`;
        if (node.kind === 'package' && (node.laneIds?.length ?? 0) > 0) {
            for (const lane of plan.nodes.filter((item) => item.kind === 'lane' && item.parentId === node.id)) {
                lane.goal = `${lane.goal}${decisionBlock}`;
            }
            const merge = plan.nodes.find((item) => item.kind === 'merge' && item.parentId === node.id);
            if (merge)
                merge.goal = `${merge.goal}${decisionBlock}`;
        }
        node.report = null;
        node.failure = null;
        node.startedAt = null;
        node.finishedAt = null;
        if (node.kind === 'package' && node.mergeId) {
            if (setNodeState(node, 'expanding')) {
                const merge = plan.nodes.find((item) => item.id === node.mergeId);
                if (merge && merge.state === 'blocked')
                    setNodeState(merge, 'pending');
            }
            else {
                plan.notes.push(`节点 ${node.id} 当前状态 ${node.state} 无法复位，未改动`);
            }
        }
        else if (!setNodeState(node, 'pending')) {
            plan.notes.push(`节点 ${node.id} 当前状态 ${node.state} 无法复位，未改动`);
        }
        plan.pendingQuestions = [];
        plan.clarification = [];
        delete plan.pendingDecisionNodeId;
        if (plan.state === 'awaiting-confirm')
            setPlanState(plan, 'ready');
        refreshReady(plan);
        this.store.save(plan);
        let started = false;
        if (input.autoRun && plan.state === 'ready') {
            started = true;
            void this.runPlanFor({
                sessionId: plan.sessionId,
                planId: plan.planId,
                agent: input.agent,
                mode: 'async',
            }).catch((error) => this.warn(`断点继续失败：${messageOf(error)}`));
        }
        return {
            ok: true,
            started,
            answers: answers.map((item) => `${item.question} → ${item.answer}`),
        };
    }
    async askClarifications(input) {
        const plan = this.loadPlan(input.sessionId, input.planId);
        if (!plan)
            return { ok: false, started: false, answers: [], error: '找不到计划' };
        let questions = plan.clarification ?? [];
        if (questions.length === 0 && plan.pendingQuestions.length > 0) {
            questions = plan.pendingQuestions.slice(0, 4).map((question, index) => ({
                id: `q${index + 1}`,
                question,
                options: [],
                default: '按你的建议做',
            }));
        }
        if (questions.length === 0)
            return { ok: true, started: false, answers: [] };
        const service = this.ctx.get('userQuestions');
        const resolved = await askQuestionsOrFallback(service, input.agent, questions, '计划');
        if (!resolved.ok) {
            if (resolved.note)
                plan.notes.push(resolved.note);
            this.store.save(plan);
            return {
                ok: false,
                started: false,
                answers: resolved.answers.map((item) => `${item.question} → ${item.answer}`),
                error: resolved.error,
            };
        }
        const answers = resolved.answers;
        const allAnswers = [...(plan.answers ?? []), ...answers];
        if (resolved.usedFallback && !plan.blueprintPending) {
            plan.answers = allAnswers;
            plan.pendingQuestions = [];
            plan.clarification = [];
            if (resolved.note)
                plan.notes.push(resolved.note);
            ensureAnswerCoverage(plan);
            if (plan.state === 'awaiting-confirm')
                setPlanState(plan, 'ready');
            refreshReady(plan);
            this.store.save(plan);
        }
        else {
            if (resolved.note)
                plan.notes.push(resolved.note);
            if ((plan.clarificationRound ?? 0) < 1 && resolved.hasCustomPivot && this.caps.llm) {
                const selection = selectionOf(input.agent);
                if (selection) {
                    const answersText = allAnswers
                        .map((item, idx) => `A${idx + 1}. ${item.question} → ${item.answer}`)
                        .join('\n');
                    const followup = await checkFollowupWithModel(plan.task, plan.deepUnderstanding ?? '', answersText, this.modelCall(selection, 'medium'));
                    if (followup.usage) {
                        this.chargePlanUsage(plan, usageOf(followup.usage));
                        plan.usage.requests += followup.usage.requests ?? 0;
                    }
                    if (followup.questions.length > 0) {
                        plan.clarificationRound = (plan.clarificationRound ?? 0) + 1;
                        plan.answers = allAnswers;
                        plan.clarification = followup.questions;
                        plan.pendingQuestions = followup.questions.map((item) => item.question);
                        plan.notes.push(`根据用户新分叉补充追问 ${followup.questions.length} 题（最多追加 1 轮）`);
                        this.store.save(plan);
                        return this.askClarifications(input);
                    }
                }
            }
            const rebuilt = await this.rebuildWithAnswers(plan, allAnswers, input.agent);
            this.store.save(plan);
            if (!rebuilt.ok) {
                return {
                    ok: false,
                    started: false,
                    answers: allAnswers.map((item) => `${item.question} → ${item.answer}`),
                    ...(rebuilt.error ? { error: rebuilt.error } : {}),
                };
            }
        }
        let started = false;
        if (input.autoRun && plan.state === 'ready') {
            started = true;
            void this.runPlanFor({
                sessionId: plan.sessionId,
                planId: plan.planId,
                agent: input.agent,
                mode: 'async',
            }).catch((error) => this.warn(`自动执行失败：${messageOf(error)}`));
        }
        return {
            ok: true,
            started,
            answers: allAnswers.map((item) => `${item.question} → ${item.answer}`),
        };
    }
    /* ───────────────────────── 建计划 ───────────────────────── */
    async planTask(input) {
        const text = cleanTaskText(input.task);
        let triage = triageTask(text);
        const mode = input.mode === 'force' ? 'force' : 'auto';
        let preUsage = null;
        let preRequests = 0;
        if (!text) {
            return { decision: 'skip', triage, plan: null, note: '任务为空', strategy: 'none' };
        }
        if (mode !== 'force' && needsModelReview(triage)) {
            const selection = input.selection ?? selectionOf(input.agent);
            if (selection && this.caps.llm) {
                const call = this.modelCall(selection, 'low');
                const reviewed = await reviewTriage(text, async (prompt) => {
                    const result = await call(prompt, 'plan');
                    if (result.usage) {
                        preUsage = usageOf(result.usage);
                        preRequests = result.usage.requests;
                    }
                    return result;
                });
                if (reviewed)
                    triage = reviewed;
            }
        }
        if (mode !== 'force' && triage.kind === 'simple') {
            return {
                decision: 'skip',
                triage,
                plan: null,
                note: '简单任务：插件不参与执行',
                strategy: 'none',
            };
        }
        const existing = this.store
            .liveForSession(input.sessionId)
            .find((plan) => plan.fingerprint === stableId(text));
        if (existing) {
            return {
                decision: 'plan',
                triage,
                plan: existing,
                note: `已有同一任务的计划 ${existing.planId}，直接复用，不重复拆解`,
                strategy: 'reuse',
            };
        }
        const cwd = this.cwdOf(input.agent);
        const selection = input.selection ?? selectionOf(input.agent);
        const carriedAnswers = (input.existingAnswers ?? []).filter((a) => a.question && a.answer);
        const freshStart = detectFreshStart(text, carriedAnswers);
        const userReferencedPaths = extractUserReferencedPaths(text);
        const recon = freshStart ? '' : reconWorkspace(cwd, text);
        let packages = [];
        let requirements = [];
        let strategy = 'fallback';
        let intent = text.slice(0, 200);
        let usage = null;
        let planRequests = 0;
        let degradation = null;
        let outcomeAssumptions = [...(input.existingAssumptions ?? [])];
        let outcomeQuestions = [];
        let warnings = [];
        let deepUnderstanding = input.priorUnderstanding?.trim() ?? '';
        let blueprintPending = false;
        let usedLegacyPreflight = false;
        if (selection && this.caps.llm) {
            const textParts = [];
            if (input.context?.trim()) {
                textParts.push(`【最近对话（只作上下文，不要重复执行）】\n${input.context.trim().slice(0, 1_500)}`);
            }
            if (carriedAnswers.length > 0 && !text.includes('【用户已确认')) {
                const answerLines = carriedAnswers.map((a, idx) => `A${idx + 1}. ${a.question} → ${a.answer}`).join('\n');
                textParts.push(`【用户已确认口径（严禁再次重复提问，questions 必须输出 []）】\n${answerLines}`);
            }
            textParts.push(`【当前任务】\n${text}`);
            const planningText = textParts.length > 1 ? textParts.join('\n\n') : text;
            const understandCall = this.modelCall(selection, 'high');
            const understood = await understandWithModel(planningText, recon, understandCall);
            if (understood.usage) {
                preUsage = addModelUsage(preUsage, usageOf(understood.usage));
                preRequests += understood.usage.requests ?? 0;
            }
            if (understood.ok && understood.embeddedPlanRaw) {
                // 兼容直接返回完整规划 JSON 的模型或测试 mock
                const embedded = parsePlanPayload(understood.embeddedPlanRaw);
                if (embedded.ok && embedded.value.packages.length > 0) {
                    packages = embedded.value.packages;
                    requirements = embedded.value.requirements;
                    strategy = 'model';
                    intent = embedded.value.intent || understood.intent || intent;
                    outcomeAssumptions = embedded.value.assumptions.length > 0 ? embedded.value.assumptions : understood.assumptions;
                    outcomeQuestions =
                        carriedAnswers.length > 0
                            ? []
                            : dedupeQuestions(embedded.value.questions.length > 0 ? embedded.value.questions : understood.questions);
                    warnings = embedded.value.warnings;
                    deepUnderstanding = understood.understanding || deepUnderstanding;
                }
            }
            else if (understood.ok) {
                if (understood.intent)
                    intent = understood.intent;
                deepUnderstanding = understood.understanding || deepUnderstanding;
                if (understood.assumptions.length > 0)
                    outcomeAssumptions = understood.assumptions;
                outcomeQuestions = carriedAnswers.length > 0 ? [] : dedupeQuestions(understood.questions);
                if (outcomeQuestions.length === 0 && carriedAnswers.length === 0) {
                    outcomeQuestions = this.explicitClarification(text, outcomeAssumptions, deepUnderstanding);
                }
                if (outcomeQuestions.length > 0) {
                    // 惰性蓝图：先问透再画终稿施工图，绝不提前白画第一版作废蓝图（立省 ~50% 规划 token）
                    const placeholder = fallbackPackage(text);
                    placeholder.title = (intent || placeholder.title).slice(0, 20);
                    packages = [placeholder];
                    requirements = [{ id: 'R1', text: text.slice(0, 300), source: 'user' }];
                    strategy = 'model';
                    blueprintPending = true;
                }
                else {
                    // 需求完全清晰：带着阶段一深度理解与工作区侦察结论，直接进入阶段二画终稿蓝图
                    const enrichedParts = [];
                    if (deepUnderstanding)
                        enrichedParts.push(`【阶段一深度理解】\n${deepUnderstanding}`);
                    if (recon)
                        enrichedParts.push(`【当前工作区现状】\n${recon}`);
                    enrichedParts.push(planningText);
                    const outcome = await planWithModel(enrichedParts.join('\n\n'), understandCall);
                    if (outcome.ok && outcome.packages.length > 0) {
                        packages = outcome.packages;
                        requirements = outcome.requirements;
                        strategy = 'model';
                        intent = outcome.intent || intent;
                        outcomeAssumptions = outcome.assumptions.length > 0 ? outcome.assumptions : outcomeAssumptions;
                        outcomeQuestions = carriedAnswers.length > 0 ? [] : dedupeQuestions(outcome.questions);
                        warnings = outcome.warnings;
                        if (outcome.usage) {
                            usage = usageOf(outcome.usage);
                            planRequests = outcome.usage.requests;
                        }
                    }
                    else {
                        degradation = `模型拆解失败（${outcome.error ?? '未知'}），已退回单包兜底`;
                    }
                }
            }
            else {
                // 阶段一异常时平稳退回原单阶段模型拆解，保障可用性
                const outcome = await planWithModel(planningText, understandCall);
                if (outcome.ok && outcome.packages.length > 0) {
                    packages = outcome.packages;
                    requirements = outcome.requirements;
                    strategy = 'model';
                    intent = outcome.intent || intent;
                    outcomeAssumptions = outcome.assumptions.length > 0 ? outcome.assumptions : outcomeAssumptions;
                    outcomeQuestions = carriedAnswers.length > 0 ? [] : dedupeQuestions(outcome.questions);
                    warnings = outcome.warnings;
                    if (outcome.usage) {
                        usage = usageOf(outcome.usage);
                        planRequests = outcome.usage.requests;
                    }
                }
                else {
                    degradation = `模型拆解失败（${outcome.error ?? understood.error ?? '未知'}），已退回单包兜底`;
                }
            }
        }
        else {
            degradation = '没有可用模型，已退回单包兜底';
        }
        if (packages.length === 0) {
            const fallback = fallbackPackage(text);
            packages = [fallback];
            requirements = [{ id: 'R1', text: text.slice(0, 300), source: 'user' }];
            strategy = 'fallback';
            usedLegacyPreflight = true;
            warnings.push('未能调用模型拆解：本计划只有 1 个包，质量保障有限');
        }
        if (requirements.length === 0) {
            requirements = [{ id: 'R1', text: text.slice(0, 300), source: 'user' }];
            const first = packages[0];
            if (first && !first.covers.includes('R1'))
                first.covers = [...first.covers, 'R1'];
        }
        const assumptions = filterConflictingAssumptions(outcomeAssumptions, freshStart);
        const rawQuestions = carriedAnswers.length > 0
            ? []
            : strategy === 'model'
                ? outcomeQuestions
                : [...(usedLegacyPreflight ? preflightQuestions(text) : []), ...outcomeQuestions];
        let questions = dedupeQuestions(rawQuestions);
        if (questions.length === 0 && carriedAnswers.length === 0) {
            questions = this.explicitClarification(text, assumptions, deepUnderstanding);
        }
        const finalRequirements = carriedAnswers.length > 0 ? mergeRequirements(requirements, carriedAnswers) : requirements;
        const budgetOverride = {
            reserveTokens: this.config.reserveTokens,
            ...(this.config.maxTokens !== DEFAULT_BUDGET.maxTokens ? { maxTokens: this.config.maxTokens } : {}),
        };
        let plan;
        try {
            plan = createPlan10({
                task: text,
                sessionId: input.sessionId,
                cwd,
                packages,
                requirements: finalRequirements,
                pendingQuestions: questions.map((item) => item.question),
                triage,
                intent,
                qualityMode: input.qualityMode ?? this.config.qualityMode,
                economyMode: input.economyMode ?? this.config.economyMode,
                budget: budgetOverride,
                warnings,
                freshStart,
                userReferencedPaths,
            });
        }
        catch (error) {
            return {
                decision: 'skip',
                triage,
                plan: null,
                note: `拆解结果不合法：${messageOf(error)}`,
                strategy,
            };
        }
        plan.degradation = degradation;
        plan.assumptions = assumptions;
        plan.clarification = questions;
        if (carriedAnswers.length > 0) {
            plan.answers = carriedAnswers;
            ensureAnswerCoverage(plan);
        }
        if (deepUnderstanding)
            plan.deepUnderstanding = deepUnderstanding;
        if (recon)
            plan.workspaceRecon = recon;
        plan.clarificationRound = 0;
        if (blueprintPending)
            plan.blueprintPending = true;
        if (usage) {
            this.chargePlanUsage(plan, usage);
            plan.usage.requests += planRequests;
        }
        if (preUsage) {
            this.chargePlanUsage(plan, preUsage);
            plan.usage.requests += preRequests;
        }
        const laneCount = plan.nodes.filter((node) => node.kind === 'lane').length;
        if (blueprintPending) {
            plan.notes.push(`阶段一完成：深度理解并生成 ${questions.length} 个澄清问题（惰性蓝图已暂缓，省去草图 Token）`);
        }
        else {
            plan.notes.push(`拆解策略：${strategy}；包 ${plan.nodes.filter((node) => node.kind === 'package').length} 个；车道 ${laneCount} 条；需求 ${plan.requirements.length} 条`);
        }
        if (assumptions.length > 0)
            plan.notes.push(`已采用假设：${assumptions.join('；')}`);
        if (questions.length > 0)
            plan.notes.push(`待用户确认 ${questions.length} 个问题`);
        const levels = [...new Set(plan.nodes.filter((node) => node.kind !== 'merge').map((node) => node.effort))];
        if (levels.length > 0 && !blueprintPending)
            plan.notes.push(`推理档位分布：${levels.join('、')}`);
        for (const note of capabilityNotes(this.caps))
            plan.notes.push(note);
        this.store.save(plan);
        this.store.setSessionPlan(input.sessionId, plan.planId);
        return {
            decision: 'plan',
            triage,
            plan,
            note: blueprintPending
                ? `已完成深度理解并生成 ${questions.length} 个澄清问题，等待确认后拆解终稿蓝图`
                : `已建计划 ${plan.planId}，${packages.length} 个包、${laneCount} 条车道`,
            strategy,
        };
    }
    cwdOf(agent) {
        const session = agent.session;
        const fromHeader = session?.header?.cwd;
        if (typeof fromHeader === 'string' && fromHeader)
            return fromHeader;
        try {
            const service = this.ctx.get('workingDirectory');
            if (service && session)
                return service.get(session);
        }
        catch {
            // ignore
        }
        return process.cwd();
    }
    /* ───────────────────────── 跑计划（零空转同步托管） ───────────────────────── */
    async runPlanFor(input) {
        if (this.disposed)
            throw new Error('插件正在关闭，已取消启动执行');
        const plan = this.loadPlan(input.sessionId, input.planId);
        if (!plan)
            throw new Error('找不到计划');
        if (plan.state === 'cancelled')
            throw new Error('计划已取消');
        if (plan.state === 'done') {
            const progress = planProgress(plan);
            return {
                planId: plan.planId,
                state: plan.state,
                done: progress.done,
                total: progress.total,
                blocked: [],
                waiting: [],
                summary: '计划已完成',
                usage: { ...plan.usage },
                deliverables: plan.nodes
                    .filter((n) => !(n.kind === 'package' && (n.laneIds?.length ?? 0) > 0) && n.state === 'done' && n.report)
                    .map((n) => ({
                    nodeId: n.id,
                    title: n.title,
                    deliverable: n.deliverable,
                    verified: n.verify?.passed === true,
                    summary: n.report.summary.slice(0, 300),
                    artifacts: n.report.artifacts,
                    ...(n.report.facts ? { facts: n.report.facts } : {}),
                })),
            };
        }
        if (plan.state === 'draft' || plan.state === 'awaiting-confirm') {
            throw new Error('计划还没就绪，不能执行');
        }
        const inFlight = this.runningRuns.get(plan.planId);
        if (inFlight) {
            if (input.mode === 'wait')
                return await inFlight;
            const progress = planProgress(plan);
            return {
                planId: plan.planId,
                state: 'running',
                done: progress.done,
                total: progress.total,
                blocked: [],
                waiting: [],
                summary: '计划已经在执行，没有重复启动',
                usage: { ...plan.usage },
            };
        }
        const runPromise = this.executePlanLoop(plan, input);
        this.runningRuns.set(plan.planId, runPromise);
        try {
            return await runPromise;
        }
        finally {
            if (this.runningRuns.get(plan.planId) === runPromise) {
                this.runningRuns.delete(plan.planId);
            }
        }
    }
    async executePlanLoop(plan, input) {
        const controller = new AbortController();
        this.aborts.set(plan.planId, controller);
        if (input.signal) {
            if (input.signal.aborted)
                controller.abort(input.signal.reason);
            else {
                input.signal.addEventListener('abort', () => controller.abort(input.signal?.reason), {
                    once: true,
                });
            }
        }
        try {
            const capacity = hostCapacity(this.ctx, input.agent, this.config.maxConcurrency);
            const contextPath = this.writeContextPack(plan);
            const verifyContext = {
                cwd: plan.cwd,
                requirements: plan.answers ?? [],
                freshStart: plan.freshStart === true,
                planCreatedAt: plan.createdAt,
            };
            const maxInlineRepairs = this.config.maxInlineRepairs;
            const childRegistry = {
                preparePending: (label, node) => {
                    const ctxObj = {
                        plan,
                        node,
                        verifyContext: { ...verifyContext, startedAt: node.startedAt ?? Date.now() },
                        inlineRepairs: 0,
                        maxInlineRepairs,
                        acceptedReport: null,
                    };
                    this.pendingByKey.set(`${plan.sessionId}::${label}`, ctxObj);
                },
                bindChild: (childId, node) => {
                    const prefix = `${plan.sessionId}::workplan:${node.id} `;
                    let found;
                    for (const [key, entry] of this.pendingByKey) {
                        if (key.startsWith(prefix)) {
                            found = entry;
                            break;
                        }
                    }
                    if (!found) {
                        found = {
                            plan,
                            node,
                            verifyContext: { ...verifyContext, startedAt: node.startedAt ?? Date.now() },
                            inlineRepairs: 0,
                            maxInlineRepairs,
                            acceptedReport: null,
                        };
                    }
                    this.activeChildren.set(childId, found);
                },
                takeAcceptedReport: (childId, nonce) => {
                    const entry = this.activeChildren.get(childId);
                    if (!entry || entry.node.nonce !== nonce)
                        return null;
                    return entry.acceptedReport;
                },
                takeChildUsage: (childId, nonce) => {
                    const entry = this.activeChildren.get(childId);
                    if (!entry || entry.node.nonce !== nonce)
                        return null;
                    return readSessionTokenUsage(entry.session) ?? entry.capturedUsage ?? null;
                },
                takeChildPressure: (childId, nonce) => {
                    const entry = this.activeChildren.get(childId);
                    if (!entry || entry.node.nonce !== nonce)
                        return undefined;
                    return readChildPressure(this.ctx, entry.session) ?? entry.capturedPressure;
                },
                takeCapabilityRequest: (childId, nonce) => {
                    const entry = this.activeChildren.get(childId);
                    if (!entry || entry.node.nonce !== nonce)
                        return undefined;
                    return entry.capabilityRequest;
                },
                subscribeChildEnd: (childId, listener) => this.subscribeChildEnd(childId, listener),
                releaseChild: (childId, label) => {
                    if (childId)
                        this.activeChildren.delete(childId);
                    if (label)
                        this.pendingByKey.delete(`${plan.sessionId}::${label}`);
                },
            };
            const executor = createSubagentExecutor10({
                ctx: this.ctx,
                parent: input.agent,
                cwd: plan.cwd,
                capabilities: this.caps,
                timeoutMs: this.config.subtaskTimeoutMs,
                childRegistry,
            });
            const deps = {
                executor,
                verify: {
                    verify: (node, report) => {
                        const context = { ...verifyContext };
                        if (node.startedAt !== null)
                            context.startedAt = node.startedAt;
                        return verifyNode(node, report, context);
                    },
                },
                merge: async (_mergeNode, pkg, lanes, reports) => {
                    const node = _mergeNode;
                    const analysis = analyzeAssemble(node, lanes, reports, plan.cwd);
                    const decision = planAssemble(analysis, node.assemble?.mode ?? 'auto');
                    const assembled = writeAssembled(analysis, node, plan.cwd, decision.mode, decision.reason);
                    const outcome = mergeLanes(pkg, lanes, reports, {
                        mergeDeliverable: node.deliverable,
                        requirements: plan.requirements,
                        mergeCovers: node.covers ?? [],
                    });
                    if (assembled.artifact)
                        outcome.report.artifacts.push(assembled.artifact);
                    outcome.report.checks.push({
                        id: 'M0',
                        criterion: '归并装配方式',
                        result: 'pass',
                        evidence: `${assembled.mode}：${decision.reason}`,
                    });
                    if (!assembled.ok) {
                        outcome.ok = false;
                        outcome.gaps.push(...assembled.gaps);
                        outcome.report.status = 'blocked';
                    }
                    return outcome;
                },
                ledger: new Ledger10(plan),
                capacity,
                getCapacity: () => hostCapacity(this.ctx, input.agent, this.config.maxConcurrency),
                maxAttempts: attemptsFor(plan.economyMode ? 'economy' : plan.qualityMode, this.config.maxAttempts),
                rateLimitRetries: this.config.rateLimitRetries,
                rateLimitBaseWaitMs: this.config.rateLimitBaseWaitMs,
                signal: controller.signal,
                brief: (node, gaps, attempt) => {
                    const extra = [`【共享上下文】${contextPath}`];
                    if (plan.freshStart) {
                        extra.push(`【隔离沙盒纪律】当前计划「完全从零开始」，严禁偷看历史旧文件或扫描工作区旧目录；中间产物仅限 ${plan.runDir ?? `.workplan-runs/${plan.planId}`}/`);
                    }
                    else if (plan.workspaceRecon) {
                        extra.push(`【工作区侦察摘要（勿扫无关文件）】\n${plan.workspaceRecon.slice(0, 420)}`);
                    }
                    const isFinal = isFinalDeliverableNode(plan, node);
                    const upstreamManifests = collectUpstreamManifests(plan, node, isFinal);
                    if (upstreamManifests.length > 0) {
                        extra.push(`【前置依赖成果清单（请优先直接读取以下新鲜成果并完整吸收，严禁遗漏）】\n${formatUpstreamManifestBlock(upstreamManifests)}`);
                    }
                    const ids = node.covers ?? [];
                    if (ids.length > 0) {
                        const requirementText = new Map(plan.requirements.map((item) => [item.id, item.text]));
                        extra.push(`【本节点必须覆盖的需求】\n${ids
                            .map((id) => `${id}：${requirementText.get(id) ?? '（见任务目标）'}`)
                            .join('\n')}`);
                    }
                    if (node.kind === 'lane' && node.parentId) {
                        const pkg = plan.nodes.find((item) => item.id === node.parentId);
                        if (pkg)
                            extra.push(`【最终成品】${pkg.deliverable}（你只做本切片，归并会合成）`);
                    }
                    return buildNodeBrief(node, gaps, attempt, extra.join('\n'));
                },
                deliverableGaps: (node) => deliverableGaps(node, verifyContext),
                onNodeCompleted: (node) => {
                    if (!node.report)
                        return;
                    const manifest = extractArtifactManifest(node, node.report, plan.cwd);
                    if (manifest)
                        node.manifest = manifest;
                },
                persist: () => this.store.save(plan),
            };
            if (this.config.judge) {
                deps.judge = {
                    judge: async (node, report, _verifyPassed, isFinal) => {
                        const finalFlag = isFinal ?? isFinalDeliverableNode(plan, node);
                        const upstreamManifests = collectUpstreamManifests(plan, node, finalFlag);
                        const judged = await judgeNode({
                            ctx: this.ctx,
                            agent: input.agent,
                            cwd: plan.cwd,
                            upstreamManifests,
                            isFinalDeliverable: finalFlag,
                        }, node, report);
                        return {
                            passed: judged.passed,
                            gaps: judged.gaps,
                            reason: judged.reason,
                            ...(judged.usage ? { usage: judged.usage } : {}),
                        };
                    },
                };
            }
            const running = runPlan10(plan, deps);
            this.store.save(plan);
            const summary = await running;
            this.store.save(plan);
            this.recordLesson(plan, summary);
            return { planId: plan.planId, ...summary };
        }
        finally {
            this.aborts.delete(plan.planId);
            const latest = this.store.load(plan.planId);
            if (latest?.state !== 'cancelled')
                this.store.save(plan);
        }
    }
    /* ───────────────────────── 主动报到交卷 & 原地热返修 ───────────────────────── */
    handleChildReport(submission, childSession) {
        const action = submission.action;
        if (action === 'progress' || action === 'escalate') {
            const noteText = String(submission.note ?? '').trim().slice(0, 300);
            if (action === 'escalate') {
                const requested = parseCapabilityEscalation(noteText);
                const active = submission.childSessionId ? this.activeChildren.get(submission.childSessionId) : undefined;
                if (active && requested.length > 0) {
                    const safe = filterSafeCapabilities(active.node, requested);
                    if (safe.length > 0) {
                        active.capabilityRequest = safe;
                        active.plan.notes.push(`${active.node.id} 申领额外能力 [${safe.join(', ')}]，安全核验通过将立即补发`);
                        this.store.save(active.plan);
                        return {
                            ok: true,
                            accepted: true,
                            concludeTurn: true,
                            nodeId: active.node.id,
                            grantedCapabilities: safe,
                            message: `已批准补发能力 [${safe.join(', ')}]，系统将立即为你挂载新工具并继续执行。`,
                            note: `已批准补发能力：${safe.join(', ')}`,
                        };
                    }
                }
            }
            const plan = this.store.loadBySession(submission.parentSessionId);
            if (!plan)
                return { ok: false, note: '父会话没有活计划' };
            plan.notes.push(`[子任务${action === 'escalate' ? '受阻' : '进度'}] ${noteText}`);
            this.store.save(plan);
            return { ok: true, note: '已记录' };
        }
        if (action === 'blocked') {
            const plan = this.store.loadBySession(submission.parentSessionId);
            if (plan) {
                const noteText = String(submission.note ?? '').trim().slice(0, 300);
                plan.notes.push(`[子任务主动上报阻塞] ${noteText}`);
                this.store.save(plan);
            }
            return { ok: true, accepted: true, note: '已记录阻塞原因，请直接结束答复' };
        }
        // action === 'done'：先定位精确的活跃子代理上下文
        let active;
        if (submission.childSessionId) {
            active = this.activeChildren.get(submission.childSessionId);
        }
        const payload = submission.reportPayload ?? {};
        const incomingNonce = typeof payload.nonce === 'string' ? payload.nonce.trim() : '';
        if (!active && incomingNonce) {
            for (const entry of this.activeChildren.values()) {
                if (entry.plan.sessionId === submission.parentSessionId && entry.node.nonce === incomingNonce) {
                    active = entry;
                    break;
                }
            }
            if (!active) {
                for (const [key, entry] of this.pendingByKey) {
                    if (key.startsWith(`${submission.parentSessionId}::`) && entry.node.nonce === incomingNonce) {
                        active = entry;
                        if (submission.childSessionId)
                            this.activeChildren.set(submission.childSessionId, entry);
                        break;
                    }
                }
            }
        }
        if (!active) {
            const plan = this.store.loadBySession(submission.parentSessionId);
            if (plan) {
                plan.notes.push(`[子任务完成报到] ${String(submission.note ?? payload.summary ?? '已完成').slice(0, 300)}`);
                this.store.save(plan);
            }
            return { ok: true, accepted: true, note: '已记录交卷' };
        }
        if (childSession) {
            active.session = childSession;
            this.captureChildTelemetry(active, childSession);
        }
        const normalizedPayload = {
            status: typeof payload.status === 'string' ? payload.status : 'done',
            summary: typeof payload.summary === 'string' && payload.summary ? payload.summary : String(submission.note ?? '已完成'),
            checks: Array.isArray(payload.checks) ? payload.checks : [],
            artifacts: Array.isArray(payload.artifacts) ? payload.artifacts : [],
            commands: Array.isArray(payload.commands) ? payload.commands : [],
            openQuestions: Array.isArray(payload.openQuestions) ? payload.openQuestions : [],
            question: typeof payload.question === 'string' ? payload.question : null,
            options: Array.isArray(payload.options) ? payload.options : [],
            ...(payload.facts !== undefined ? { facts: payload.facts } : {}),
            nonce: incomingNonce,
        };
        const parsed = parseChildReportRecord(normalizedPayload, active.node.nonce);
        if (!parsed.ok || !parsed.report) {
            const err = parsed.error ?? '交卷格式不合法';
            return {
                ok: true,
                accepted: false,
                nodeId: active.node.id,
                gaps: [err],
                message: `交卷未接收：${err}。请带回正确暗号（nonce="${active.node.nonce}"）再次调用 dsh_workplan_report(action="done")。`,
                note: err,
            };
        }
        const verify = verifyNode(active.node, parsed.report, active.verifyContext);
        if (verify.passed) {
            active.acceptedReport = parsed.report;
            active.node.verify = verify;
            active.plan.notes.push(`${active.node.id} 主动调用 dsh_workplan_report 报到并通过当场机器核验`);
            return {
                ok: true,
                accepted: true,
                concludeTurn: true,
                nodeId: active.node.id,
                message: '机器验收已全部通过，任务正式结项（已自动结束回合，无需再发消息）。',
                note: '验收通过，已正式结项',
            };
        }
        if (active.inlineRepairs < active.maxInlineRepairs) {
            active.inlineRepairs += 1;
            return {
                ok: true,
                accepted: false,
                nodeId: active.node.id,
                inlineRepair: active.inlineRepairs,
                remainingInlineRepairs: active.maxInlineRepairs - active.inlineRepairs,
                gaps: verify.gaps,
                message: `当场核验未通过：${verify.gaps.join('；')}。请直接在当前对话原地补齐上述缺口，然后再次调用 dsh_workplan_report(action="done", nonce="${active.node.nonce}") 重新交卷，无需重启。`,
                note: `尚有 ${verify.gaps.length} 项缺口，请原地补齐后重新交卷`,
            };
        }
        return {
            ok: true,
            accepted: false,
            nodeId: active.node.id,
            inlineRepair: active.inlineRepairs,
            remainingInlineRepairs: 0,
            gaps: verify.gaps,
            message: '原地热返修次数已用完，请如实结束当前回复。',
            note: '原地返修次数已用完',
        };
    }
    subtask(input) {
        const res = this.handleChildReport({
            parentSessionId: input.parentSessionId,
            action: input.action,
            note: input.note,
        });
        return { ok: res.ok, note: res.note };
    }
    loadPlan(sessionId, planId) {
        const plan = planId
            ? this.store.load(planId)
            : this.store.loadBySession(sessionId) ?? this.store.liveForSession(sessionId)[0] ?? null;
        return plan ? this.sanitizeRuntimeState(plan) : null;
    }
    writeContextPack(plan) {
        const dir = join(this.store.dir, 'plans');
        mkdirSync(dir, { recursive: true });
        const path = join(dir, `${plan.planId}.context.md`);
        const writableOriginals = collectWritableOriginals(plan);
        const readableRefs = (plan.userReferencedPaths ?? []).filter((p) => !writableOriginals.has(p.trim().replace(/^\.\//, '')));
        const lines = [
            `# 共享上下文（${plan.planId}）`,
            '',
            '## 用户任务',
            plan.task,
            '',
            '## 计划目标',
            plan.intent,
            '',
            ...(plan.freshStart
                ? [
                    '## 隔离沙盒纪律（完全从零开始）',
                    `当前已启用严格隔离保护，禁止读取、glob、grep 或参考历史旧文件；中间产物一律读写「${plan.runDir ?? `.workplan-runs/${plan.planId}`}/」内。`,
                    ...(readableRefs.length > 0 ? [`用户点名保留可读输入：${readableRefs.join('、')}`] : []),
                    '',
                ]
                : plan.workspaceRecon
                    ? ['## 工作区侦察摘要（防闲逛罗盘）', plan.workspaceRecon.slice(0, 600), '']
                    : []),
            '## 需求清单（每条都必须落实）',
            ...plan.requirements.map((item) => `- ${item.id}：${item.text}`),
            '',
            '## 已确认的假设与回答',
            ...(plan.assumptions ?? []).map((item) => `- 假设：${item}`),
            ...(plan.answers ?? []).map((item) => `- 回答：${item.question} → ${item.answer}`),
            '',
            '## 质量与预算',
            `质量目标：${plan.qualityMode}；预算：${plan.budget.maxTokens} tokens`,
            '',
            '## 纪律',
            '- 车道只做自己的切片，禁止泛读无关历史文件或重复读全局内容。',
            '- 只读车道不许写文件；可写车道只改声明的产物。',
            '- 目标 3–8 步内落盘并主动调用 dsh_workplan_report(action="done", nonce=暗号) 交卷；禁止给主代理发 send_message。',
        ];
        writeFileSync(path, lines.join('\n'), 'utf8');
        return path;
    }
    modelCall(selection, level) {
        return async (prompt) => {
            const supported = await resolveSupportedLevels(selection, this.ctx.llm);
            const planSelection = {
                provider: selection.provider,
                model: selection.model,
                ...(supported.length > 0 ? { reasoningEffort: mapLevel(level, supported) } : {}),
            };
            const result = await callModel10({
                ctx: this.ctx,
                selection: planSelection,
                prompt,
                purpose: 'workplan-plan',
                maxTokens: level === 'low' ? 700 : 8_192,
                timeoutMs: this.config.plannerTimeoutMs,
                expectJson: true,
            });
            return {
                ok: result.ok,
                text: result.text,
                ...(result.error ? { error: result.error } : {}),
                usage: {
                    requests: result.requests,
                    inputTokens: result.usage.inputTokens,
                    outputTokens: result.usage.outputTokens,
                    cacheReadTokens: result.usage.cacheReadTokens,
                    cacheWriteTokens: result.usage.cacheWriteTokens,
                    estimatedTokens: result.usage.estimatedTokens,
                },
            };
        };
    }
    notice(sessionId) {
        const plan = this.loadPlan(sessionId);
        if (!plan)
            return '';
        const progress = planProgress(plan);
        const done = progress.done;
        const total = progress.total;
        if (plan.state === 'ready') {
            return `【工作计划】${plan.planId} 已就绪（${done}/${total}）；调用 dsh_workplan_run 等待全部完成并直接交付。`;
        }
        if (plan.state === 'running') {
            return `【工作计划】${plan.planId} 正在执行（${done}/${total}）；调用 dsh_workplan_run 等待最终结果，不要重复做子任务。`;
        }
        if (plan.state === 'awaiting-confirm') {
            return `【工作计划】${plan.planId} 需要先向你确认：${plan.pendingQuestions
                .slice(0, 2)
                .join('；')}。调用 dsh_workplan_run 弹出原生问答卡，答完后会在同一次调用里自动跑完并返回结果。`;
        }
        if (plan.state === 'paused') {
            const budgetGap = this.computeBudgetShortInfo(plan);
            if (budgetGap.budgetShort) {
                return `【工作计划】${plan.planId} 因预算不足已暂停（${done}/${total}）；先调 dsh_workplan_control action=budget value=${budgetGap.recommendedBudget} autoResume=true 再继续。`;
            }
            return `【工作计划】${plan.planId} 已暂停（${done}/${total}）；用 control resume 继续。`;
        }
        if (plan.state === 'blocked') {
            return `【工作计划】${plan.planId} 卡住了（${done}/${total}）；用 dsh_workplan_status 看原因。需要用户新决策时调用 dsh_workplan_control action=decide question=...；节点失败优先 resume 重试。`;
        }
        return '';
    }
    currentPlanId(sessionId) {
        return this.loadPlan(sessionId)?.planId ?? null;
    }
    computeBudgetShortInfo(plan) {
        const ledger = new Ledger10(plan);
        const candidates = plan.nodes.filter((n) => n.kind !== 'merge' &&
            !(n.kind === 'package' && (n.laneIds?.length ?? 0) > 0) &&
            n.state !== 'done' &&
            n.state !== 'skipped');
        const hasReadyMerge = plan.nodes.some((n) => n.kind === 'merge' &&
            n.state !== 'done' &&
            n.dependsOn.every((dep) => plan.nodes.find((d) => d.id === dep)?.state === 'done'));
        const minLeafEst = candidates.length > 0 ? Math.min(...candidates.map((n) => estimateNodeTokens(n))) : 0;
        const budgetShort = plan.state === 'paused' &&
            !hasReadyMerge &&
            ((candidates.length > 0 && ledger.remaining() < minLeafEst) ||
                plan.notes.slice(-5).some((n) => n.includes('预算不足')));
        if (!budgetShort)
            return { budgetShort: false };
        return { budgetShort: true, recommendedBudget: recommendedBudgetFor(plan) };
    }
    listWithLiveness() {
        const rows = this.store.list();
        return rows.map((row) => {
            const runningLive = this.isRunning(row.planId);
            let state = row.state;
            let done = row.done;
            let total = row.total;
            if (state === 'running' && !runningLive) {
                const loaded = this.store.load(row.planId);
                if (loaded) {
                    this.sanitizeRuntimeState(loaded);
                    state = loaded.state;
                    const progress = planProgress(loaded);
                    done = progress.done;
                    total = progress.total;
                }
                else {
                    state = 'paused';
                }
            }
            return {
                ...row,
                state,
                done,
                total,
                sessionOnline: this.isSessionOnline(row.sessionId),
                runningLive,
            };
        });
    }
    cleanupStalePlans() {
        const rows = this.listWithLiveness();
        const archivedIds = [];
        for (const row of rows) {
            if (row.state === 'done' || row.state === 'cancelled')
                continue;
            if (row.sessionOnline || row.runningLive)
                continue;
            const plan = this.store.load(row.planId);
            if (!plan || plan.state === 'done' || plan.state === 'cancelled')
                continue;
            if (['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked'].includes(plan.state)) {
                plan.archivedAt = Date.now();
                setPlanState(plan, 'cancelled', '批量归档清理已离线的停滞计划');
                this.store.save(plan);
                archivedIds.push(plan.planId);
            }
        }
        return {
            ok: true,
            archivedCount: archivedIds.length,
            archivedIds,
            note: archivedIds.length > 0
                ? `已归档清理 ${archivedIds.length} 个已离线的停滞计划`
                : '没有需要清理的离线停滞计划',
        };
    }
    detail(planId) {
        const raw = this.store.load(planId);
        if (!raw)
            return null;
        const plan = this.sanitizeRuntimeState(raw);
        const view = this.status(plan.sessionId || 'web', planId);
        if (!view)
            return null;
        const budgetInfo = this.computeBudgetShortInfo(plan);
        return {
            ...view,
            task: plan.task,
            engineVersion: plan.engineVersion,
            qualityMode: plan.qualityMode,
            economyMode: plan.economyMode,
            intent: plan.intent,
            requirements: [...plan.requirements],
            usage: { ...plan.usage },
            budget: { ...plan.budget },
            assumptions: [...(plan.assumptions ?? [])],
            answers: [...(plan.answers ?? [])],
            updatedAt: plan.updatedAt,
            createdAt: plan.createdAt,
            sessionOnline: this.isSessionOnline(plan.sessionId),
            runningLive: this.isRunning(plan.planId),
            reconciledByHost: plan.reconciledByHost === true,
            budgetShort: budgetInfo.budgetShort,
            ...(budgetInfo.recommendedBudget !== undefined ? { recommendedBudget: budgetInfo.recommendedBudget } : {}),
            nodes: plan.nodes.map((node) => ({
                id: node.id,
                kind: node.kind,
                parentId: node.parentId,
                title: node.title,
                goal: node.goal,
                deliverable: node.deliverable,
                state: node.state,
                dependsOn: node.dependsOn,
                acceptance: node.acceptance,
                steps: node.steps,
                readOnly: node.readOnly,
                workload: node.workload,
                taskKind: node.taskKind,
                effort: node.effort,
                effortReason: node.effortReason,
                effortSource: node.effortSource,
                covers: node.covers ?? [],
                laneIds: node.laneIds ?? [],
                mergeId: node.mergeId ?? null,
                attempts: node.attempts ?? 0,
                report: node.report,
                verify: node.verify,
                failure: node.failure,
                budget: node.budget,
                coverage: node.coverage ?? [],
            })),
        };
    }
    status(sessionId, planId) {
        const plan = this.loadPlan(sessionId, planId);
        if (!plan)
            return null;
        const progress = planProgress(plan);
        const done = progress.done;
        const total = progress.total;
        return {
            planId: plan.planId,
            state: plan.state,
            progress: {
                done,
                total,
                percent: progress.percent,
                ready: progress.ready,
                blocked: progress.blocked,
                skipped: progress.skipped,
            },
            next: nextReady(plan).slice(0, 10),
            summary: `计划 ${plan.planId}｜状态 ${plan.state}｜进度 ${done}/${total}`,
            pendingQuestions: [...plan.pendingQuestions],
            degradation: plan.degradation,
            notes: plan.notes.slice(-10),
            decisions: plan.decisions.slice(-6),
        };
    }
    async control(input) {
        const plan = this.loadPlan(input.sessionId, input.planId);
        if (!plan)
            throw new Error('找不到计划');
        if (input.action === 'hold') {
            this.aborts.get(plan.planId)?.abort(new Error('HOLD'));
            if (plan.state === 'running')
                setPlanState(plan, 'paused', '用户暂停');
            this.store.save(plan);
            return {
                ok: true,
                planId: plan.planId,
                action: 'hold',
                state: plan.state,
                note: plan.state === 'paused' ? '已暂停；resume 继续' : '当前未开跑，无需暂停',
                newPlanId: null,
            };
        }
        if (input.action === 'cancel' || input.action === 'archive') {
            this.aborts.get(plan.planId)?.abort(new Error(input.action === 'archive' ? 'ARCHIVE' : 'CANCEL'));
            if (['draft', 'awaiting-confirm', 'ready', 'running', 'paused', 'blocked'].includes(plan.state)) {
                if (input.action === 'archive')
                    plan.archivedAt = Date.now();
                setPlanState(plan, 'cancelled', input.action === 'archive' ? '已归档清理停滞计划' : '用户取消');
            }
            this.store.save(plan);
            const settled = plan.state === 'cancelled';
            return {
                ok: true,
                planId: plan.planId,
                action: input.action,
                state: plan.state,
                note: settled ? (input.action === 'archive' ? '已归档收走' : '已取消') : '当前状态不需要处理',
                newPlanId: null,
            };
        }
        if (input.action === 'budget') {
            const ledger = new Ledger10(plan);
            const used = ledger.used();
            const reserve = Math.max(0, Math.floor(plan.budget.reserveTokens));
            const minValid = used + reserve + 10_000;
            const requested = typeof input.value === 'number' && Number.isFinite(input.value)
                ? Math.max(2_000, Math.floor(input.value))
                : plan.budget.maxTokens;
            if (typeof input.value === 'number' && Number.isFinite(input.value) && requested < minValid) {
                const recommended = recommendedBudgetFor(plan);
                return {
                    ok: false,
                    planId: plan.planId,
                    action: 'budget',
                    state: plan.state,
                    recommendedBudget: recommended,
                    note: `调整未生效：新额度 ${requested} 低于已用(${used})+预留(${reserve})+安全余量(10000)，建议至少调至 ${recommended} tokens`,
                    newPlanId: null,
                };
            }
            plan.budget.maxTokens = requested;
            plan.notes.push(`已调整预算上限至 ${requested} tokens`);
            this.store.save(plan);
            if (input.autoResume && (plan.state === 'paused' || plan.state === 'blocked') && this.isSessionOnline(plan.sessionId)) {
                const resumed = await this.control({
                    sessionId: input.sessionId,
                    planId: plan.planId,
                    agent: input.agent,
                    action: 'resume',
                });
                return {
                    ok: resumed.ok !== false,
                    planId: plan.planId,
                    action: 'budget',
                    state: resumed.state,
                    note: `预算已调至 ${requested} tokens；${resumed.note}`,
                    newPlanId: null,
                    ...(resumed.recommendedBudget !== undefined ? { recommendedBudget: resumed.recommendedBudget } : {}),
                };
            }
            return {
                ok: true,
                planId: plan.planId,
                action: 'budget',
                state: plan.state,
                note: `预算已改为 ${requested} tokens`,
                newPlanId: null,
            };
        }
        if (input.action === 'replan') {
            if (plan.state === 'running')
                this.aborts.get(plan.planId)?.abort(new Error('REPLAN'));
            if (plan.state !== 'done' && plan.state !== 'cancelled') {
                setPlanState(plan, 'cancelled', '重拆');
            }
            this.store.save(plan);
            const created = await this.planTask({
                sessionId: input.sessionId,
                agent: input.agent,
                task: plan.task,
                mode: 'force',
                context: plan.intent,
                ...(plan.answers && plan.answers.length > 0 ? { existingAnswers: plan.answers } : {}),
                ...(plan.assumptions && plan.assumptions.length > 0 ? { existingAssumptions: plan.assumptions } : {}),
                ...(plan.deepUnderstanding ? { priorUnderstanding: plan.deepUnderstanding } : {}),
            });
            let reused = 0;
            if (created.plan && created.plan.task === plan.task) {
                reused = this.reuseDoneNodes(plan, created.plan);
                this.store.save(created.plan);
            }
            return {
                ok: true,
                planId: plan.planId,
                action: 'replan',
                state: plan.state,
                note: reused > 0
                    ? `已继承口径按原任务重拆，复用 ${reused} 个已完成节点`
                    : '已继承口径按原任务重新拆解，旧计划取消',
                newPlanId: created.plan?.planId ?? null,
            };
        }
        if (input.action === 'run') {
            if (plan.state !== 'ready') {
                return {
                    ok: false,
                    planId: plan.planId,
                    action: 'run',
                    state: plan.state,
                    note: '当前状态不能开始执行，请先继续或重试',
                    newPlanId: null,
                };
            }
            void this.runPlanFor({
                sessionId: input.sessionId,
                planId: plan.planId,
                agent: input.agent,
                mode: 'async',
            }).catch((error) => this.warn(`后台执行失败：${messageOf(error)}`));
            return {
                ok: true,
                planId: plan.planId,
                action: 'run',
                state: plan.state,
                note: '已开始执行（后台）',
                newPlanId: null,
            };
        }
        if (plan.state !== 'paused' && plan.state !== 'blocked') {
            return {
                ok: true,
                planId: plan.planId,
                action: 'resume',
                state: plan.state,
                note: '当前状态不需要恢复',
                newPlanId: null,
            };
        }
        // 11.3.0 起飞前同步安检：
        //   1) 若有就绪归并节点（0 Token / 0 请求），直接放行完成；
        //   2) 若仅剩叶子节点且预算仍不够最小叶子节点预估，同步阻断并返回建议安全额度，严禁假报“已恢复后台”；
        //   3) 若仅剩请求上限拦截，恢复时自动补足安全请求上限，避免用户死锁。
        const byId = new Map(plan.nodes.map((n) => [n.id, n]));
        const readyMergeExists = plan.nodes.some((n) => n.kind === 'merge' &&
            n.state !== 'done' &&
            n.dependsOn.every((dep) => byId.get(dep)?.state === 'done'));
        const pendingLeaves = plan.nodes.filter((n) => n.kind !== 'merge' &&
            !(n.kind === 'package' && (n.laneIds?.length ?? 0) > 0) &&
            n.state !== 'done' &&
            n.state !== 'skipped');
        if (!readyMergeExists && pendingLeaves.length > 0) {
            const ledger = new Ledger10(plan);
            const minLeaf = Math.min(...pendingLeaves.map((n) => estimateNodeTokens(n)));
            if (ledger.remaining() < minLeaf) {
                const recommended = recommendedBudgetFor(plan);
                return {
                    ok: false,
                    planId: plan.planId,
                    action: 'resume',
                    state: plan.state,
                    recommendedBudget: recommended,
                    note: `预算仍不足（当前剩余 ${ledger.remaining()}，下个环节至少需 ${minLeaf} tokens），请先将额度调至 ${recommended} tokens 再继续`,
                    newPlanId: null,
                };
            }
            if (plan.usage.requests >= plan.budget.maxRequests) {
                plan.budget.maxRequests = Math.max(plan.budget.maxRequests, plan.usage.requests + Math.max(24, pendingLeaves.length * 8));
                plan.notes.push(`恢复执行时已自动扩展请求数上限至 ${plan.budget.maxRequests}`);
                this.store.save(plan);
            }
        }
        void this.runPlanFor({
            sessionId: input.sessionId,
            planId: plan.planId,
            agent: input.agent,
            mode: 'async',
        }).catch((error) => this.warn(`后台执行失败：${messageOf(error)}`));
        return {
            ok: true,
            planId: plan.planId,
            action: 'resume',
            state: plan.state,
            note: '已恢复执行（后台）',
            newPlanId: null,
        };
    }
    reuseDoneNodes(oldPlan, fresh) {
        const finished = new Map(oldPlan.nodes
            .filter((node) => node.state === 'done' && node.verify?.passed === true && node.kind !== 'merge')
            .map((node) => [node.deliverable.trim(), node]));
        let reused = 0;
        for (const node of fresh.nodes) {
            if (node.kind === 'merge')
                continue;
            const old = finished.get(node.deliverable.trim());
            if (!old || !old.report)
                continue;
            node.report = old.report;
            node.verify = old.verify;
            node.failure = null;
            node.attempts = old.attempts;
            node.startedAt = old.startedAt;
            node.finishedAt = old.finishedAt;
            node.state = 'done';
            reused += 1;
        }
        if (oldPlan.answers)
            fresh.answers = oldPlan.answers;
        if (oldPlan.assumptions)
            fresh.assumptions = oldPlan.assumptions;
        if (reused > 0)
            fresh.notes.push(`重拆复用已完成节点 ${reused} 个，避免重复执行`);
        refreshReady(fresh);
        return reused;
    }
    readArtifact(planId, requested) {
        const plan = this.store.load(planId);
        if (!plan)
            return { ok: false, error: '计划不存在' };
        const cwd = plan.cwd || homedir();
        const target = String(requested ?? '').trim();
        if (!target)
            return { ok: false, error: '缺少文件路径' };
        const candidates = [];
        for (const node of plan.nodes) {
            for (const artifact of node.report?.artifacts ?? []) {
                if (artifact.path)
                    candidates.push(artifact.path);
            }
            if (node.deliverable)
                candidates.push(node.deliverable);
        }
        for (const candidate of candidates) {
            if (candidate !== target)
                continue;
            const absolute = safePath(cwd, candidate);
            if (!absolute)
                return { ok: false, error: '只能查看计划目录内的文件' };
            if (!existsSync(absolute))
                return { ok: false, error: '这个文件不存在（可能已被移动或清理）' };
            try {
                const stat = statSync(absolute);
                if (!stat.isFile())
                    return { ok: false, error: '不是普通文件' };
                const raw = readFileSync(absolute);
                if (raw.includes(0))
                    return { ok: false, error: '这是二进制文件，不能直接预览' };
                const cap = 64 * 1024;
                const sliced = raw.subarray(0, cap);
                return {
                    ok: true,
                    path: candidate,
                    text: sliced.toString('utf8'),
                    bytes: stat.size,
                    truncated: raw.length > cap,
                };
            }
            catch (error) {
                return { ok: false, error: `读取失败：${messageOf(error)}` };
            }
        }
        return { ok: false, error: '只能查看计划声明过的产物' };
    }
    learn(limit = 5) {
        const path = join(this.store.dir, 'lessons.jsonl');
        if (!existsSync(path))
            return [];
        try {
            const lines = readFileSync(path, 'utf8')
                .split('\n')
                .filter((line) => line.trim().length > 0);
            return lines
                .slice(-Math.max(1, Math.min(20, limit)))
                .map((line) => {
                try {
                    return JSON.parse(line);
                }
                catch {
                    return { raw: line.slice(0, 200) };
                }
            });
        }
        catch {
            return [];
        }
    }
    recordLesson(plan, summary) {
        if (plan.state === 'done')
            return;
        try {
            const path = join(this.store.dir, 'lessons.jsonl');
            mkdirSync(this.store.dir, { recursive: true });
            appendFileSync(path, `${JSON.stringify({
                at: Date.now(),
                planId: plan.planId,
                engineVersion: plan.engineVersion,
                state: plan.state,
                summary: summary.summary,
                blocked: summary.blocked,
                waiting: summary.waiting,
                effortDistribution: countBy(plan.nodes.filter((node) => node.kind !== 'merge').map((node) => node.effort)),
            })}\n`, 'utf8');
        }
        catch {
            // ignore
        }
    }
    dispose() {
        this.disposed = true;
        for (const controller of this.aborts.values())
            controller.abort(new Error('DISPOSED'));
        for (const [childId, listeners] of this.childEndListeners) {
            for (const listener of [...listeners]) {
                try {
                    listener(abortedEndInfo(childId));
                }
                catch {
                    // ignore
                }
            }
        }
        this.childEndListeners.clear();
        this.aborts.clear();
        this.runningRuns.clear();
        this.pendingByKey.clear();
        this.activeChildren.clear();
    }
    warn(message) {
        this.ctx.logger?.warn?.(`[workplan] ${message}`);
    }
    chargePlanUsage(plan, usage) {
        if (!usage)
            return;
        plan.usage.inputTokens += usage.inputTokens;
        plan.usage.outputTokens += usage.outputTokens;
        plan.usage.cacheReadTokens += usage.cacheReadTokens;
        plan.usage.cacheWriteTokens += usage.cacheWriteTokens;
        plan.usage.estimatedTokens += usage.estimatedTokens;
    }
}
function extractPathsFromToolCall(args, result) {
    const found = new Set();
    const addPath = (raw) => {
        if (typeof raw !== 'string')
            return;
        const clean = raw.trim().replace(/^["'`]+|["'`]+$/g, '').replace(/^\.\//, '');
        if (clean && /[\\/]|\.[A-Za-z0-9]{1,8}$/.test(clean) && clean.length < 300) {
            found.add(clean);
        }
    };
    const scanObj = (obj) => {
        if (typeof obj === 'string') {
            addPath(obj);
            return;
        }
        if (!isRecord(obj))
            return;
        for (const key of ['path', 'file', 'filePath', 'file_path', 'targetFile', 'Path', 'TargetFile', 'Target']) {
            addPath(obj[key]);
        }
        for (const listKey of ['paths', 'files', 'file_paths', 'artifacts', 'items']) {
            const list = obj[listKey];
            if (!Array.isArray(list))
                continue;
            for (const item of list) {
                if (typeof item === 'string')
                    addPath(item);
                else if (isRecord(item))
                    addPath(item.path ?? item.file ?? item.filePath ?? item.file_path);
            }
        }
    };
    scanObj(args);
    scanObj(result?.value);
    scanObj(result?.output);
    return [...found];
}
function abortedEndInfo(childId) {
    return {
        runId: `aborted:${childId}`,
        provider: 'spawn',
        parentSessionId: '',
        id: childId,
        local: true,
        stopReason: 'aborted',
    };
}
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
/** 解析子任务通过 escalate 申领的最小能力标签（如 need:web / need:shell / 需要联网） */
function parseCapabilityEscalation(note) {
    const found = new Set();
    if (/(?:need:\s*web|\bweb\b|联网|搜索网页|抓取网页)/i.test(note))
        found.add('web');
    if (/(?:need:\s*shell|\bshell\b|\bbash\b|终端|跑命令|运行命令|执行脚本)/i.test(note))
        found.add('shell');
    if (/(?:need:\s*write|\bwrite\b|写文件|修改文件)/i.test(note))
        found.add('write');
    if (/(?:need:\s*read|\bread\b|读文件)/i.test(note))
        found.add('read');
    return [...found];
}
function usageOf(usage) {
    return {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        estimatedTokens: usage.estimatedTokens,
    };
}
function addModelUsage(target, incoming) {
    if (!incoming)
        return target;
    if (!target)
        return { ...incoming };
    return {
        inputTokens: target.inputTokens + incoming.inputTokens,
        outputTokens: target.outputTokens + incoming.outputTokens,
        cacheReadTokens: target.cacheReadTokens + incoming.cacheReadTokens,
        cacheWriteTokens: target.cacheWriteTokens + incoming.cacheWriteTokens,
        estimatedTokens: target.estimatedTokens + incoming.estimatedTokens,
    };
}
function mergeRequirements(base, answers) {
    const result = base.map((item) => ({ ...item }));
    const texts = new Set(result.map((item) => item.text.replace(/\s+/g, '')));
    const ids = new Set(result.map((item) => item.id));
    const seenAnswers = new Set();
    for (const answer of answers) {
        const key = `${answer.question.trim()}::${answer.answer.trim()}`;
        if (seenAnswers.has(key))
            continue;
        seenAnswers.add(key);
        const text = `已确认：${answer.question} → ${answer.answer}`;
        const norm = text.replace(/\s+/g, '');
        if (texts.has(norm))
            continue;
        texts.add(norm);
        let index = result.length + 1;
        while (ids.has(`R${index}`))
            index += 1;
        const id = `R${index}`;
        ids.add(id);
        result.push({ id, text, source: 'answer' });
    }
    return result;
}
function ensureAnswerCoverage(plan) {
    const covered = new Set();
    for (const node of plan.nodes)
        for (const id of node.covers ?? [])
            covered.add(id);
    const uncovered = plan.requirements.filter((item) => item.source === 'answer' && !covered.has(item.id));
    if (uncovered.length === 0)
        return;
    const target = [...plan.nodes]
        .reverse()
        .find((node) => node.kind === 'lane' || (node.kind === 'package' && (node.laneIds?.length ?? 0) === 0));
    if (!target)
        return;
    target.covers = [...new Set([...(target.covers ?? []), ...uncovered.map((item) => item.id)])];
    for (const item of uncovered) {
        const line = `已落实：${item.text}`;
        if (!target.acceptance.some((a) => a.text === line)) {
            target.acceptance.push({
                id: `A${target.acceptance.length + 1}`,
                text: line,
            });
        }
    }
    if (target.kind === 'package' && target.mergeId) {
        const merge = plan.nodes.find((node) => node.id === target.mergeId);
        if (merge) {
            merge.covers = [...new Set([...(merge.covers ?? []), ...uncovered.map((item) => item.id)])];
            for (const item of uncovered) {
                const line = `已落实：${item.text}`;
                if (!merge.acceptance.some((a) => a.text === line)) {
                    merge.acceptance.push({
                        id: `A${merge.acceptance.length + 1}`,
                        text: line,
                    });
                }
            }
        }
    }
}
function cleanTaskText(raw) {
    return String(raw ?? '').trim().slice(0, 8_000);
}
function fallbackPackage(task) {
    const title = task.replace(/\s+/g, ' ').trim().slice(0, 20) || '完成用户任务';
    return {
        title,
        goal: task,
        inputs: [],
        deliverable: '会话内最终结果',
        acceptance: [{ id: '', text: '完整落实用户任务要求并给出可核对证据' }],
        quality: [],
        readOnly: false,
        workload: 'medium',
        taskKind: 'mixed',
        difficulty: 3,
        effort: 'medium',
        effortReason: '模型规划不可用，用中档兜底单包执行',
        covers: ['R1'],
        steps: ['核清全部要求并分步完成', '检查输出完整无遗漏'],
        dependsOn: [],
        mergeCovers: [],
        lanes: [],
        dependsOnLanes: [],
    };
}
function countBy(items) {
    const counts = {};
    for (const item of items)
        counts[item] = (counts[item] ?? 0) + 1;
    return counts;
}
function isGoalRoundText(text) {
    return /^(?:Continuing active goal|Resume goal|Goal check)/i.test(text) || /<goal-round>/i.test(text);
}
function isNonInteractiveQuestionError(msg) {
    return /no user-questions answerer|no answerer|not available|unavailable|unsupported/i.test(msg);
}
async function askQuestionsOrFallback(service, agent, questions, scopeLabel) {
    if (!service || typeof service.ask !== 'function') {
        return { ok: false, answers: [], hasCustomPivot: false, error: '宿主没有提问服务，已停在待确认' };
    }
    let answer;
    try {
        answer = await service.ask({
            agent,
            questions: questions.map((item) => ({
                id: item.id,
                question: item.question,
                ...(item.whyMatters ? { detail: item.whyMatters } : {}),
                options: item.options.map((label) => ({ label })),
                multiSelect: false,
            })),
        });
    }
    catch (error) {
        const msg = messageOf(error);
        if (!isNonInteractiveQuestionError(msg)) {
            return { ok: false, answers: [], hasCustomPivot: false, error: `提问失败：${msg}` };
        }
        const defaults = questions.map((question) => ({
            id: question.id,
            question: question.question,
            answer: question.default || question.options[0] || '按你的建议做',
        }));
        const summary = defaults.map((item) => `${item.question} → ${item.answer}`).join('；');
        return {
            ok: true,
            answers: defaults,
            usedFallback: true,
            hasCustomPivot: false,
            note: `宿主为非交互环境（无问答前端），${scopeLabel}已自动采用默认策略：${summary}`,
        };
    }
    const answers = [];
    const unanswered = [];
    let hasCustomPivot = false;
    for (const question of questions) {
        const found = answer.answers.find((item) => item.id === question.id);
        const custom = found?.custom?.trim() ?? '';
        const selected = (found?.selected ?? [])
            .map((item) => String(item).trim())
            .filter(Boolean);
        if (!custom && selected.length === 0) {
            unanswered.push(question.question);
            continue;
        }
        if (custom || selected.some((label) => /(补充|修改|自定义|其他|改用|调整)/.test(label))) {
            hasCustomPivot = true;
        }
        answers.push({ id: question.id, question: question.question, answer: custom || selected.join('、') });
    }
    if (unanswered.length > 0) {
        return {
            ok: false,
            answers,
            hasCustomPivot,
            error: '还有问题没有明确回答，计划仍停在待确认',
            note: `仍在等待用户回答：${unanswered.join('；')}`,
        };
    }
    return { ok: true, answers, usedFallback: false, hasCustomPivot };
}
function insideDir(baseAbs, targetAbs) {
    const prefix = baseAbs.endsWith(sep) ? baseAbs : `${baseAbs}${sep}`;
    return targetAbs === baseAbs || targetAbs.startsWith(prefix);
}
function collectWritableOriginals(plan) {
    const out = new Set();
    const runRel = (plan.runDir || `.workplan-runs/${plan.planId}`).replace(/^\.\//, '');
    const runPrefix = `${runRel}/`;
    for (const node of plan.nodes) {
        if (node.readOnly || !node.deliverable)
            continue;
        const clean = node.deliverable.trim().replace(/^\.\//, '');
        if (!clean)
            continue;
        out.add(clean);
        if (clean.startsWith(runPrefix)) {
            const original = clean.slice(runPrefix.length);
            if (original)
                out.add(original);
        }
    }
    return out;
}
function filterConflictingAssumptions(assumptions, freshStart) {
    if (!freshStart)
        return [...assumptions];
    return assumptions.filter((item) => !/(?:延续|基于|参考|复用|沿用).*(?:旧版|旧文件|旧数据|旧报告|历史文件)/i.test(item));
}
function collectUpstreamManifests(plan, node, isFinal) {
    const byId = new Map(plan.nodes.map((n) => [n.id, n]));
    const collected = [];
    const seenIds = new Set();
    const seenPaths = new Set();
    const pushManifest = (candidate) => {
        if (!candidate || candidate.id === node.id || candidate.state !== 'done' || !candidate.manifest)
            return;
        const normPath = candidate.manifest.path.trim().replace(/^\.\//, '');
        if (seenIds.has(candidate.id) || (normPath && seenPaths.has(normPath)))
            return;
        seenIds.add(candidate.id);
        if (normPath)
            seenPaths.add(normPath);
        collected.push(candidate.manifest);
    };
    const queue = [...node.dependsOn];
    if (node.kind === 'merge' && node.parentId) {
        for (const n of plan.nodes) {
            if (n.kind === 'lane' && n.parentId === node.parentId)
                queue.push(n.id);
        }
    }
    const visited = new Set([node.id]);
    while (queue.length > 0) {
        const depId = queue.shift();
        if (visited.has(depId))
            continue;
        visited.add(depId);
        const dep = byId.get(depId);
        if (!dep)
            continue;
        if (dep.mergeId) {
            const m = byId.get(dep.mergeId);
            pushManifest(m);
        }
        if (dep.laneIds && dep.laneIds.length > 0) {
            for (const lid of dep.laneIds) {
                const lane = byId.get(lid);
                pushManifest(lane);
            }
        }
        pushManifest(dep);
        for (const nextDep of dep.dependsOn) {
            if (!visited.has(nextDep))
                queue.push(nextDep);
        }
    }
    if (isFinal) {
        // 最终交付节点额外全盘扫描所有已完成非容器阶段，防止漏掉未显式连线的早期产线成果
        for (const candidate of plan.nodes) {
            if (candidate.kind === 'merge' || (candidate.kind === 'package' && (candidate.laneIds?.length ?? 0) === 0)) {
                pushManifest(candidate);
            }
        }
        for (const candidate of plan.nodes) {
            if (candidate.kind === 'lane')
                pushManifest(candidate);
        }
    }
    return collected;
}
