export function buildClarificationDecisionPrompt(params) {
    const { ledger, availableCapabilities, effortLabel } = params;
    return [
        '你是需求理解与征询判定助手。现在还没有做完整规划；请先判断：为了让后续规划与执行不跑偏，是否有必须现在问用户的关键问题。',
        '【四条提问条件（必须同时满足才问）】',
        '1. 答案会实质改变做法、结果、费用或风险；',
        '2. 无法从任务原文、已有回答、可查证来源或安全默认假设可靠解决；',
        '3. 只有用户能提供或只能由用户拍板；',
        '4. 问的收益大于打断用户的代价。',
        '清晰任务（无论简单复杂）不要问，直接给出 needsAsk=false；该问的最多问 1~3 个、问一次问清，不重复问已回答过的话题。',
        '',
        '【任务与已有回答】',
        ledger.fusedBrief,
        ledger.entries.length > 0
            ? `【已融合的用户回答】\n${ledger.entries.map((e) => `- ${e.topicKey}：${[...e.selected, ...(e.custom ? [e.custom] : [])].join('、') || e.question}`).join('\n')}`
            : '【已融合的用户回答】暂无',
        `【可用能力】${availableCapabilities.join('、') || '（未知）'}`,
        effortLabel ? `【用户档位口径】${effortLabel}` : '',
        '',
        '严格只输出一个 JSON 对象（不要输出其它文字）：',
        '{"needsAsk":false,"reason":"为什么不需要问（或为什么必须问）","questions":[{"id":"q1","header":"短标题","topicKey":"话题键","question":"要问用户的问题（带理由/影响）","multiSelect":false,"options":[{"label":"选项A","description":"影响说明"},{"label":"选项B","description":"影响说明"}]}],"assumptions":[{"assumption":"默认假设","impact":"影响与回退方式","reversible":true}]}',
        '要求：needsAsk=false 时 questions 必须是空数组，并在 assumptions 写清按什么默认假设继续；needsAsk=true 时 questions 必须有 1~3 条且每条带 id/topicKey/question。',
    ]
        .filter(Boolean)
        .join('\n');
}
function normalizeQuestion(raw, index) {
    if (!raw || typeof raw !== 'object')
        return undefined;
    const r = raw;
    const question = typeof r.question === 'string' ? r.question.trim() : '';
    if (!question)
        return undefined;
    const topicKey = typeof r.topicKey === 'string' && r.topicKey.trim()
        ? r.topicKey.trim()
        : typeof r.header === 'string' && r.header.trim()
            ? r.header.trim()
            : `q${index + 1}`;
    const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `q${index + 1}`;
    const options = Array.isArray(r.options)
        ? r.options
            .filter((o) => Boolean(o && typeof o === 'object'))
            .map((o) => ({
            label: typeof o.label === 'string' ? o.label.trim() : '',
            ...(typeof o.description === 'string' && o.description.trim()
                ? { description: o.description.trim() }
                : {}),
        }))
            .filter((o) => o.label.length > 0)
        : [];
    return {
        id,
        ...(typeof r.header === 'string' && r.header.trim() ? { header: r.header.trim() } : {}),
        topicKey,
        question,
        ...(typeof r.multiSelect === 'boolean' ? { multiSelect: r.multiSelect } : {}),
        ...(options.length > 0 ? { options } : {}),
    };
}
export function parseClarificationDecision(rawText) {
    const empty = {
        parsed: false,
        needsAsk: false,
        reason: '',
        questions: [],
        assumptions: [],
    };
    const match = /\{[\s\S]*\}/.exec(rawText);
    if (!match)
        return empty;
    let parsed;
    try {
        parsed = JSON.parse(match[0]);
    }
    catch {
        return empty;
    }
    if (typeof parsed.needsAsk !== 'boolean')
        return empty;
    const rawQuestions = Array.isArray(parsed.questions) ? parsed.questions : [];
    const questions = rawQuestions
        .map((q, i) => normalizeQuestion(q, i))
        .filter((q) => q !== undefined)
        .slice(0, 3);
    const assumptions = Array.isArray(parsed.assumptions)
        ? parsed.assumptions
            .filter((a) => Boolean(a && typeof a === 'object'))
            .map((a) => ({
            assumption: typeof a.assumption === 'string' ? a.assumption.trim() : '',
            impact: typeof a.impact === 'string' ? a.impact.trim() : '',
            reversible: a.reversible !== false,
        }))
            .filter((a) => a.assumption.length > 0)
            .slice(0, 6)
        : [];
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
        ? parsed.reason.trim()
        : parsed.needsAsk
            ? '模型判定存在会改变做法/结果/费用/风险、且只能由用户决定的关键问题。'
            : '模型判断信息足够，按默认假设直接规划执行。';
    const needsAsk = parsed.needsAsk === true && questions.length > 0;
    return {
        parsed: true,
        needsAsk,
        reason,
        questions: needsAsk ? questions : [],
        assumptions,
    };
}
