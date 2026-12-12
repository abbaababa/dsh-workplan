// 难易判定：规则优先，模型复核只作兜底（由服务层在低把握时决定是否付费）。
//
// 目标不是“判得准”，而是两条底线：
//   - 别把简单任务硬拉进计划（寒暄、审批、纯提问、界面吐槽都不建计划）；
//   - 别把真正的复杂任务漏掉（长任务、多句、动作词、复杂标记都要接住）。
//
// 判定只读任务原文，不读历史、不调模型，保证可复现、可解释。

import type { Triage } from './types.js';

/** 复杂任务标记：出现任一即倾向于复杂 */
const COMPLEX_MARKERS =
  /(报告|方案|设计|实现|开发|重构|修复|研究|分析|预测|对比|评估|审查|复盘|迁移|部署|搭建|清洗|抓取|取证|统计|建模|图表|可视化|HTML|PDF|Excel|PPT|文档|代码|脚本|接口|数据库|测试|验收|多个|各|分别|每个|全部|完整|批量|系统|插件|工作流|自动化|来源|数据源|行情|公告|财务|行业)/i;

/** 动作词：用户在下任务，而不是在闲聊 */
const ACTION_MARKERS =
  /(写|做|生成|制作|整理|分析|研究|实现|开发|修复|重构|设计|搭建|部署|测试|核对|验证|收集|抓取|提取|清洗|统计|计算|画|绘制|导出|汇总|梳理|拆解|重写|编写|改|查)/i;

/** 寒暄/确认：整句只有这些词才按闲聊处理 */
const SIMPLE_MARKERS =
  /^(你好|您好|hi|hello|谢谢|感谢|好的|可以|行|嗯|收到|明白|继续|暂停|取消|批准执行|同意|同意执行|确认|ok|yes|no)[。！？.!?]*$/i;

/** 讨论/提问开头 */
const DISCUSSION_MARKERS = /^(为什么|是什么|什么是|怎么理解|如何理解|解释一下|讲讲|说说|介绍一下|什么是|who|what|why|how)\b/i;

/** 审批短句 */
const APPROVAL_MARKERS = /^(批准|同意|确认|执行|开始|可以|行|好|ok|yes)[。！？.!?]*$/i;

/** 按句末标点/换行切句；只用于“是否多句”的粗判 */
function sentenceCount(text: string): number {
  return String(text ?? '')
    .split(/[。！？.!?\n]+/)
    .filter((item) => item.trim().length > 0).length;
}

/** 审批/寒暄/短确认：不建计划，避免把“同意”拆成一个大计划 */
export function isApprovalOrSmallTalk(text: string): boolean {
  const clean = String(text ?? '').trim();
  if (!clean) return true;
  if (SIMPLE_MARKERS.test(clean)) return true;
  if (APPROVAL_MARKERS.test(clean) && clean.length <= 20) return true;
  return false;
}

/**
 * 界面/插件反馈模式：描述现象 + 疑问语气，且没有强动作。
 * 典型：“界面显示不完整”“为什么又开始执行”“看板太丑了”。
 */
const UI_FEEDBACK =
  /(界面|看板|按钮|页面|显示|插件).{0,40}(不完整|不人性化|不好用|看不懂|丑陋|难看|错乱|白屏|卡住|慢|为什么|怎么|是不是|有没有)|(为什么|怎么|如何).{0,30}(界面|看板|按钮|显示|页面|插件|结果)/i;

/** 强动作：只有这些词才说明用户是在下任务，而不是在反馈问题 */
const STRONG_ACTION = /(设计|重写|实现|开发|修复|改造|重构|搭建|制作|生成|整理|分析|测试|部署|迁移|绘制|导出|编写|新增)/i;

/** 纯讨论/反馈：不建计划，避免把“吐槽”派成子任务 */
export function isDiscussionOnly(text: string): boolean {
  const clean = String(text ?? '').trim();
  if (!clean) return true;
  // 以问号收尾且去掉问号后没有动作词：视为提问
  if (/[?？]$/.test(clean) && !ACTION_MARKERS.test(clean.replace(/[?？]/g, ''))) return true;
  // 讨论式开头且没有动作词：视为解释/咨询
  if (DISCUSSION_MARKERS.test(clean) && !ACTION_MARKERS.test(clean)) return true;
  // 界面/插件反馈：短文本 + 反馈特征 + 无强动作
  if (clean.length <= 300 && UI_FEEDBACK.test(clean) && !STRONG_ACTION.test(clean)) return true;
  return false;
}

/**
 * 规则判定（顺序即优先级）：
 *   1) 空任务、寒暄/审批、纯讨论 → simple；
 *   2) 复杂标记 + 篇幅够 → complex；
 *   3) 多句且长 → complex；
 *   4) 动作词 + 篇幅够 → complex；
 *   5) 仅复杂标记但很短 → complex（低把握，交模型复核）；
 *   6) 其余 → simple。
 * confidence 表示规则把握度；0.4..0.75 之间才值得再问一次模型。
 */
export function triageTask(text: string): Triage {
  const clean = String(text ?? '').trim();
  if (!clean) return { kind: 'simple', confidence: 1, reason: '空任务', source: 'rule' };
  if (isApprovalOrSmallTalk(clean)) {
    return { kind: 'simple', confidence: 0.99, reason: '寒暄/审批/短确认，不建计划', source: 'rule' };
  }
  if (isDiscussionOnly(clean)) {
    return { kind: 'simple', confidence: 0.9, reason: '纯讨论/提问，不建计划', source: 'rule' };
  }
  const sentences = sentenceCount(clean);
  const complex = COMPLEX_MARKERS.test(clean);
  const action = ACTION_MARKERS.test(clean);
  if (complex && (clean.length >= 20 || sentences >= 2)) {
    return { kind: 'complex', confidence: 0.85, reason: '命中复杂任务标记', source: 'rule' };
  }
  if (sentences >= 3 && clean.length >= 80) {
    return { kind: 'complex', confidence: 0.8, reason: '多句且篇幅较长', source: 'rule' };
  }
  if (action && clean.length >= 30) {
    return { kind: 'complex', confidence: 0.7, reason: '有动作词且篇幅足够', source: 'rule' };
  }
  if (complex) {
    return { kind: 'complex', confidence: 0.55, reason: '有复杂标记但篇幅短，交模型复核', source: 'rule' };
  }
  return { kind: 'simple', confidence: 0.75, reason: '没有复杂任务特征', source: 'rule' };
}

/** 低把握时是否值得再问一次模型：只在 0.4..0.75 之间，避免多花钱 */
export function needsModelReview(triage: Triage): boolean {
  return triage.confidence >= 0.4 && triage.confidence < 0.75;
}

/** 模型复核用的调用契约（只认能出 JSON 文本的一次调用，失败返回 null） */
export type TriageModelCall = (prompt: string) => Promise<{ ok: boolean; text: string; error?: string }>;

const REVIEW_INSTRUCTION = [
  '你是任务会诊器。判断用户是否在“要求执行一个需要多步骤、读写文件或多个产物的任务”。',
  '只输出 JSON：{"complex":true|false,"reason":"不超过20字"}。',
  '一句话能答完、不读写文件、不产出文件，就是 complex=false；要写报告/代码/数据/多步分析就是 true。',
].join('\n');

/**
 * 低把握时模型复核一次难易结论。模型失败/非法返回 null（调用方保留规则结论），
 * 绝不把“没判出来”说成“简单”或“复杂”。
 */
export async function reviewTriage(text: string, call: TriageModelCall): Promise<Triage | null> {
  let answer: { ok: boolean; text: string; error?: string } | null;
  try {
    answer = await call(`${REVIEW_INSTRUCTION}\n\n用户消息：\n${String(text).slice(0, 1_200)}`);
  } catch {
    return null;
  }
  if (!answer || !answer.ok) return null;
  try {
    const raw = JSON.parse(answer.text) as { complex?: unknown; reason?: unknown };
    if (typeof raw.complex !== 'boolean') return null;
    return {
      kind: raw.complex ? 'complex' : 'simple',
      confidence: raw.complex ? 0.85 : 0.9,
      reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 60) : '模型复核',
      source: 'model',
    };
  } catch {
    return null;
  }
}
