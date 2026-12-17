import type {
  ClarificationEntry,
  ClarificationMode,
  ClarificationSource,
  MandatoryClause,
  ProposedQuestion,
  RequirementLedger,
} from '../core/types.js';
import type { UnitId } from '../core/ids.js';

export function normalizeTopicKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s，。！？、；："'`()[\]{}<>·—_-]+/g, '')
    .slice(0, 48);
}

export function createLedger(originalTask: string, now = Date.now()): RequirementLedger {
  const cleanTask = originalTask.trim();
  const baseClause: MandatoryClause = {
    id: 'C1',
    text: cleanTask,
    source: 'task',
    coveredByUnits: [],
  };
  return {
    originalTask: cleanTask,
    entries: [],
    fusedBrief: rebuildFusedBrief(cleanTask, []),
    mandatoryClauses: cleanTask ? [baseClause] : [],
    answeredTopics: [],
    revision: 1,
    updatedAt: now,
  };
}

function formatEntryAnswer(entry: ClarificationEntry): string {
  const parts = [...entry.selected];
  if (entry.custom && entry.custom.trim().length > 0) {
    parts.push(entry.custom.trim());
  }
  return parts.join('；').trim();
}

function rebuildFusedBrief(originalTask: string, entries: readonly ClarificationEntry[]): string {
  const lines: string[] = [`【原始复杂任务】\n${originalTask}`];
  const validEntries = entries.filter((e) => formatEntryAnswer(e).length > 0);
  if (validEntries.length > 0) {
    lines.push('【已融合的用户回答与补充要求（执行与终审必须逐条落实）】');
    validEntries.forEach((e, idx) => {
      const q = e.question ? `${e.question} → ` : '';
      lines.push(`${idx + 1}. ${q}${formatEntryAnswer(e)}`);
    });
  }
  return lines.join('\n\n');
}

export function mergeClarifications(
  ledger: RequirementLedger,
  incoming: readonly ClarificationEntry[],
  now = Date.now(),
): RequirementLedger {
  if (incoming.length === 0) return ledger;

  const byId = new Map<string, ClarificationEntry>();
  for (const prev of ledger.entries) {
    byId.set(prev.id, prev);
  }
  for (const next of incoming) {
    const answerText = formatEntryAnswer(next);
    if (!answerText) continue;
    byId.set(next.id, next);
  }

  const mergedEntries = [...byId.values()].sort((a, b) => a.capturedAt - b.capturedAt);
  const topics = [...new Set(mergedEntries.map((e) => e.topicKey).filter(Boolean))];
  const clauses: MandatoryClause[] = [];
  if (ledger.originalTask.trim()) {
    clauses.push({
      id: 'C1',
      text: ledger.originalTask.trim(),
      source: 'task',
      coveredByUnits: [],
    });
  }
  mergedEntries.forEach((entry, idx) => {
    const ans = formatEntryAnswer(entry);
    if (!ans) return;
    clauses.push({
      id: `C${idx + 2}`,
      text: entry.question ? `${entry.question}：${ans}` : ans,
      source: entry.source,
      coveredByUnits: [],
    });
  });

  return {
    originalTask: ledger.originalTask,
    entries: mergedEntries,
    fusedBrief: rebuildFusedBrief(ledger.originalTask, mergedEntries),
    mandatoryClauses: clauses,
    answeredTopics: topics,
    revision: ledger.revision + 1,
    updatedAt: now,
  };
}

export function assignClauseCoverage(
  ledger: RequirementLedger,
  clauseToUnits: ReadonlyMap<string, readonly UnitId[]>,
): RequirementLedger {
  return {
    ...ledger,
    mandatoryClauses: ledger.mandatoryClauses.map((clause) => ({
      ...clause,
      coveredByUnits: clauseToUnits.get(clause.id) ?? clause.coveredByUnits,
    })),
  };
}

/**
 * 渠道 A：捕获 DSH 0.3.0-rc.1 主代理 `ask_user_question` 调用参数与返回结果。
 */
export function extractAskUserQuestionAnswers(
  args: unknown,
  result: unknown,
  now = Date.now(),
): ClarificationEntry[] {
  const argObj = args && typeof args === 'object' ? (args as Record<string, unknown>) : null;
  const resObj = result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
  const rawQuestions = Array.isArray(argObj?.questions) ? argObj.questions : [];
  const rawAnswers = Array.isArray(resObj?.answers) ? resObj.answers : [];
  if (rawAnswers.length === 0) return [];

  const qMap = new Map<string, string>();
  for (const item of rawQuestions) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id : '';
    const q = typeof rec.question === 'string' ? rec.question : '';
    if (id && q) qMap.set(id, q);
  }

  const out: ClarificationEntry[] = [];
  for (const item of rawAnswers) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id : `q-${out.length + 1}`;
    const selected = Array.isArray(rec.selected)
      ? rec.selected.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [];
    const custom = typeof rec.custom === 'string' && rec.custom.trim().length > 0 ? rec.custom.trim() : undefined;
    if (selected.length === 0 && !custom) continue;
    const question = qMap.get(id) ?? id;
    out.push({
      id: `ask:${id}`,
      source: 'ask_user_question',
      question,
      selected,
      ...(custom !== undefined ? { custom } : {}),
      topicKey: normalizeTopicKey(question),
      capturedAt: now,
    });
  }
  return out;
}

/**
 * 渠道 B：捕获 DSH 0.3.0-rc.1 `dsh-tool-ask-user` 超时后用户异步补答的 `answer_to_pending_question` 消息。
 */
export function extractPendingQuestionMessage(text: string, now = Date.now()): ClarificationEntry[] {
  if (!text.includes('answer_to_pending_question')) return [];
  const entries: ClarificationEntry[] = [];

  try {
    const jsonMatch = /\{[\s\S]*\}/.exec(text);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      const qs = Array.isArray(parsed.questions) ? parsed.questions : [];
      const ans = Array.isArray(parsed.answers) ? parsed.answers : [];
      if (ans.length > 0) {
        return extractAskUserQuestionAnswers({ questions: qs }, { answers: ans }, now).map((e) => ({
          ...e,
          id: `pending:${e.id}`,
          source: 'pending_answer' as ClarificationSource,
        }));
      }
    }
  } catch {
    // 非标准 JSON 时按纯文本提取
  }

  const clean = text.replace(/answer_to_pending_question/g, '').trim();
  if (clean.length > 0) {
    entries.push({
      id: `pending:${now}`,
      source: 'pending_answer',
      question: '待确认问题的用户补充回答',
      selected: [],
      custom: clean.slice(0, 1200),
      topicKey: 'pending_answer',
      capturedAt: now,
    });
  }
  return entries;
}

/**
 * 仅由“过程指令”组成的句子：继续、压缩后再继续、重启完成、允许启用并继续验收等。
 * 这些句子是用户对助手/软件的操作指令，不是任务要求，绝不能写进任务合同。
 * 判定方式是从整句里剥离已知操作词，只剩空白/标点才算纯过程指令；只要还剩任务内容，
 * 就仍然允许按需求补充或澄清回答处理，避免整句话一刀切。
 */
const PROCESS_ONLY_PHRASES = [
  '重新启动',
  '上下文压缩',
  '高质量压缩',
  '重启完成',
  '压缩完成',
  '检查状态',
  '查看状态',
  '查看进度',
  '继续执行',
  '继续验收',
  '继续做',
  '接着做',
  '接着执行',
  '开始执行',
  '允许启用',
  '允许继续',
  '继续',
  '接着',
  '开始',
  '执行',
  '运行',
  '暂停',
  '停止',
  '取消',
  '归档',
  '恢复',
  '重试',
  '重启',
  '压缩',
  '启用',
  '禁用',
  '验收',
  '检查',
  '查看',
  '状态',
  '进度',
  '上下文',
  '会话',
  '对话',
  '允许',
  '麻烦',
  '帮我',
  '请',
  '先',
  '再',
  '然后',
  '之后',
  '并',
  '以及',
  '和',
  '后',
  '也',
  '就',
  '完成',
  '完毕',
  '成功',
  '现在',
  '已经',
  '已',
  '一下',
  '可以',
  '好的',
  '收到',
  '没问题',
  '高质量',
  '软件',
  '插件',
  'dsh',
  'restart',
  'resume',
  'continue',
  'retry',
  'compact',
  'compression',
  'ok',
  'okay',
].sort((a, b) => b.length - a.length);

export function isProcessOnlyInstruction(messageText: string): boolean {
  const clean = messageText
    .toLowerCase()
    .replace(/[\s，。！？；：、,.!?;:"'`()[\]{}<>·—_-]/g, '');
  if (!clean) return false;
  let rest = clean;
  for (const phrase of PROCESS_ONLY_PHRASES) {
    if (rest.includes(phrase)) rest = rest.split(phrase).join('');
  }
  return rest.length === 0;
}

/**
 * 已有执行方案（ready/draft）时，聊天消息只有在明显是在补充任务要求时才写进合同；
 * “继续、先压缩、重启完成”等过程指令一律不吸收。等待澄清回答的场景不受此判定限制。
 */
export function isTaskSupplementMessage(messageText: string): boolean {
  if (isProcessOnlyInstruction(messageText)) return false;
  return /补充|补一条|再补|追加|新增|另外|还有|再加|加上|增加|改为|改成|修改为|调整|要求|必须|不要|不能|确保|注意|希望|需要|同时|并且|而且|请把|请将|请用|请按|记得|别忘了|我要|我想|我希望/.test(
    messageText,
  );
}

/**
 * 渠道 C：捕获用户在聊天窗口中的追问或直接回答文本（排除插件自身通知、系统标签与过程指令）。
 */
export function extractChatFollowupEntry(
  messageText: string,
  revisionTag: string,
  now = Date.now(),
): ClarificationEntry | null {
  const clean = messageText.trim();
  if (clean.length < 2) return null;
  if (clean.startsWith('【工作计划】') || clean.startsWith('<SYSTEM_MESSAGE')) return null;
  if (isProcessOnlyInstruction(clean)) return null;
  return {
    id: `chat:${revisionTag}`,
    source: 'chat_followup',
    question: '用户在对话中的补充要求',
    selected: [],
    custom: clean.slice(0, 1500),
    topicKey: normalizeTopicKey(clean),
    capturedAt: now,
  };
}

/**
 * 单轮防打扰过滤：
 * - `zero_interrupt`：除非用户明确要求「先问我」，否则不弹窗；
 * - `once_fused` / `confirm_outline`：自动剔除主对话中已经回答过的话题，且同一个计划最多问 1 次。
 */
export function filterQuestionsForAsking(
  ledger: RequirementLedger,
  mode: ClarificationMode,
  proposed: readonly ProposedQuestion[],
  alreadyAskedByPlugin: boolean,
): ProposedQuestion[] {
  const userAskedToPrompt = /先问我|先确认|有疑问先问/.test(ledger.originalTask);
  if (mode === 'zero_interrupt' && !userAskedToPrompt) {
    return [];
  }
  if (alreadyAskedByPlugin) {
    return [];
  }

  const answeredSet = new Set(ledger.answeredTopics);
  const filtered: ProposedQuestion[] = [];
  for (const q of proposed) {
    const key = q.topicKey || normalizeTopicKey(q.question);
    if (answeredSet.has(key)) continue;
    // 进一步按关键词重合做语义去重，避免换种问法再问同一件事
    const fuzzyDup = [...answeredSet].some(
      (existing) => existing.length >= 4 && (existing.includes(key.slice(0, 6)) || key.includes(existing.slice(0, 6))),
    );
    if (fuzzyDup) continue;
    filtered.push({ ...q, topicKey: key });
    if (filtered.length >= 3) break;
  }
  return filtered;
}
