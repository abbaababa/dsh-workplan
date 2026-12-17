import { charterPromptBlock } from '../core/charter.js';
import { renderBlackboardDigest } from './blackboard.js';
import { requirementsPromptBlock } from './context.js';
/**
 * 静态不变前导规范（放在每条子代理提示最前面，最大化命中底层 Transformer KV Cache 前缀复用）。
 * 注意：这里只放所有角色共通的通用纪律，不把“写脚本”硬塞给没有终端权限的步骤。
 */
const STATIC_EXECUTION_PREAMBLE = [
    '【执行原则（通用高质省额度协议）】',
    '1. 一切数据与事实以真实查询、读取或程序运行结果为准，查不到就诚实写入 gaps，严禁靠臆测或文字心算充数。',
    '2. 约定 JSON 字段必须直接放在 JSON 最外层顶层（禁止包在 contract/data 等子对象里）；上游大文件优先按摘要「结构透视」用脚本读取，勿把巨型文件全文塞入对话。',
    '3. 交卷工具 dsh_workplan_report 内置了 0 额度全量预检器：目标文件写好并完成关键验证后请直接调用 dsh_workplan_report 交卷（若有缺口会当场指出供同一回合补齐），切勿对已通过的成品反复分段 read 空转烧额度！',
    '4. 反空转纪律：写完成品并做少量关键自检后立即交卷；系统会给出精确缺口清单。交卷前不要连续多轮重复自检/润色/逐词排查超过 3 次；上游已核实的证据、数据和结论优先复用，不要重复联网搜索同一事实。每多一步都会重发上下文，白白消耗预算。',
    '5. 证据纪律：交卷时 claims 只能引用真实存在且已列出的 evidence id；没有证据的推测、假设或传闻写入 gaps 并说明，严禁编造证据编号、引用不存在的编号，或把假设写成已核实事实。',
].join('\n');
function describeCheckRule(check) {
    switch (check.kind) {
        case 'file_exists':
            return `文件存在且非空：${check.path}`;
        case 'json_keys':
            return `${check.path} 是合法 JSON 且顶层包含字段：${check.requiredKeys.join('、')}`;
        case 'chars':
            return `${check.path} 有效字数不少于 ${check.min}${check.max !== undefined ? ` 且不超过 ${check.max}` : ''}`;
        case 'no_empty_slots':
            return `${check.path} 无未填充空槽`;
        case 'deliverable_clean':
            return `${check.path} 面向读者正文不含内部工程代号、中间文件名或未替换占位`;
        case 'evidence_coverage':
            return `${check.path} 必须出现以下全部关键分析维度的名称或编号：${check.requiredFactorIds.join('、')}`;
        case 'must_include':
            return `${check.path} 必须包含片段：${check.patterns.join('、')}`;
        default:
            return '';
    }
}
export function buildUnitExecutionPrompt(plan, unit, availability) {
    const factorMap = new Map(plan.factors.map((f) => [f.id, f]));
    const assignedFactors = unit.factorIds
        .map((fid) => factorMap.get(fid))
        .filter((f) => f !== undefined)
        .map((f) => `- [${f.id}] ${f.title}（依据方式=${f.evidenceMethod}）：${f.whyItMatters}`);
    const clauseMap = new Map(plan.ledger.mandatoryClauses.map((c) => [c.id, c]));
    const assignedClauses = unit.clauseIds
        .map((cid) => clauseMap.get(cid))
        .filter((c) => c !== undefined)
        .map((c) => `- (${c.id}) ${c.text}`);
    const contractFiles = plan.contract.sharedFiles
        .filter((sf) => sf.producer === unit.id || unit.outputs.includes(sf.path))
        .map((sf) => {
        const details = [
            sf.format,
            sf.requiredKeys?.length ? `顶层字段=${sf.requiredKeys.join(',')}` : '',
            sf.slots?.length ? `模块槽位=${sf.slots.join(',')}` : '',
        ]
            .filter(Boolean)
            .join(' | ');
        return `- ${sf.path} (${details})`;
    });
    const digest = renderBlackboardDigest(plan, unit.dependsOn);
    const hasShell = unit.capabilities.includes('shell');
    const hasWeb = unit.capabilities.includes('web');
    const isFinanceWebTask = hasWeb && /股票|股价|行情|A股|涨跌|资金/.test(plan.ledger.originalTask);
    const repairInstruction = plan.units.find((u) => u.spec.id === unit.id)?.repairInstruction;
    const sections = [
        STATIC_EXECUTION_PREAMBLE,
        '',
        `【当前步骤】${unit.id} · ${unit.title}（角色：${unit.role}）`,
        requirementsPromptBlock(plan),
        charterPromptBlock(plan.charter),
        `【本步目标】${unit.objective}`,
        hasShell && unit.computeToCode
            ? '【计算卸载要求】本步拥有命令行工具，所有统计、指标、情景数值计算与脚本拼装务必写短脚本跑出精确结果并存盘，禁止纯文字心算。'
            : !hasShell
                ? '【职责边界提示】本步骤专注采集/分析，不需要写脚本，数值精算交由后续计算步骤完成。'
                : '',
        hasWeb
            ? '【联网容错要求】需要实时事实时优先用联网工具交叉核验并记录来源；若 web_search 返回余额不足（HTTP 402）或不可用报错，切勿反复重试，立即改用 web_fetch 直连权威公开页面/接口抓取，仍无法获取的内容诚实写入 gaps。'
            : '',
        hasWeb && availability?.webUnavailable
            ? '【联网工具状态】当前模型线路不能使用联网工具（web_search / web_fetch 暂不可用）。不要反复尝试调用它们；请基于已有资料完成能做的部分，查不到的最新事实诚实写入 gaps，绝不编造。'
            : '',
        isFinanceWebTask
            ? '【公开市场接口补充提示】直连东方财富/新浪/腾讯公开接口时，除日K与公告外也可尝试公开个股资金流向与两融接口；若确不可得，再如实记入 gaps。'
            : '',
        unit.deliverable
            ? '【面向读者终稿净空铁律】本步产出直接面向最终用户阅读，正文中严禁出现 U1/U2/U3、workplan/xxx.json、raw_u*、adjustment_notes、seed= 等内部工程代号；若生成单文件 HTML，正文里用到的每个 CSS class（例如 visually-hidden）必须在 <style> 中完整定义！'
            : '',
        repairInstruction
            ? `【本次为终审缺口定向修补（不要重做上游步骤）】\n${repairInstruction}`
            : '',
        assignedFactors.length > 0 ? `【本步必须落实的关键分析维度】\n${assignedFactors.join('\n')}` : '',
        assignedClauses.length > 0 ? `【必须满足的用户具体条款】\n${assignedClauses.join('\n')}` : '',
        contractFiles.length > 0
            ? `【共享黑板数据结构契约】\n${contractFiles.join('\n')}`
            : `【要求输出文件路径】\n${unit.outputs.join(', ') || '（无需额外文件，提交结构化结论即可）'}`,
        unit.checks.length > 0
            ? `【本步验收清单（交卷前必须满足；系统会自动核对，缺口会当场退回）】\n${unit.checks
                .map((c, i) => `${i + 1}. ${describeCheckRule(c)}`)
                .filter((line) => line.length > 3)
                .join('\n')}`
            : '',
        `【上游前置步骤摘要】\n${digest}`,
    ].filter(Boolean);
    return sections.join('\n\n');
}
export function buildHotRepairPrompt(gaps, advice) {
    return [
        '【原地定向修补单（仅补齐缺口，勿重写已完成部分）】',
        '刚才提交的产出在自动核对中发现以下具体缺口：',
        ...gaps.map((g, i) => `${i + 1}. ${g}`),
        '',
        // ⑧1 参谋建议书：合议分歧只作参考建议递进去，采不采纳、怎么改由干活的一方自己定（参谋不夺帅印）。
        ...(advice && advice.length > 0
            ? ['【参谋建议书（仅供参考，最终如何修补由你决定）】', ...advice.map((a) => `· ${a}`), '']
            : []),
        '请直接在现有工作区文件上精准补齐以上缺口（可继续使用工具读取/计算/改写），完成后再次调用 dsh_workplan_report 提交更新结果。',
    ].join('\n');
}
export function buildWarmResumePrompt(reason, expectedOutputs, switchedModelName) {
    const reasonLine = reason === 'rate_limit'
        ? switchedModelName
            ? `刚才主免费通道持续拥堵，已为你原地切到备用免费模型（${switchedModelName}）继续。`
            : '刚才模型通道暂时排队限流，现在已恢复。'
        : reason === 'network'
            ? '刚才网络连接临时抖断，现在已恢复。'
            : '刚才上一轮提前结束了，但还未完成结构化交卷。';
    const outputHint = expectedOutputs.length > 0
        ? `请检查是否已写入约定文件（${expectedOutputs.join('、')}）；若尚未落盘请立刻基于上文已掌握的数据写入完整文件，不要重复重查已拿到的数据。`
        : '请直接基于上文已掌握的结论收尾。';
    return [
        '【保记忆原地复工通知】',
        reasonLine,
        '你之前已经查到、算好的所有工具结果和对话记忆都完整保留在当前上下文中！',
        outputHint,
        '确认落盘后，请务必调用 dsh_workplan_report（传入 summary、files、facts、gaps、coveredFactorIds）正式交卷。',
    ].join('\n');
}
