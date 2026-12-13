// 11.2.0 难易判定（零浪费门卫）：规则优先，仅低把握区间才花一次低档小调用复核。
import type { Triage } from './types.js';

const COMPLEX_MARKERS =
  /(报告|方案|设计|实现|开发|重构|修复|研究|分析|预测|对比|评估|审查|复盘|迁移|部署|搭建|清洗|抓取|取证|统计|建模|图表|可视化|HTML|PDF|Excel|PPT|文档|代码|脚本|接口|数据库|测试|验收|多个|各|分别|每个|全部|完整|批量|系统|插件|工作流|自动化|来源|数据源|行情|公告|财务|行业|report|research|analy[sz]e|design|implement|build|develop|refactor|migrate|deploy|dashboard|pipeline|dataset|multiple|cross-|compare|forecast|predict|audit|rewrite|prototype)/i;

const ACTION_MARKERS =
  /(写|做|生成|制作|整理|分析|研究|实现|开发|修复|重构|设计|搭建|部署|测试|核对|验证|收集|抓取|提取|清洗|统计|计算|画|绘制|导出|汇总|梳理|拆解|重写|编写|改|查|write|create|build|make|generate|analy[sz]e|research|implement|develop|refactor|fix|design|deploy|test|verify|collect|extract|clean|calculate|export|summari[sz]e|rewrite)/i;

const SIMPLE_MARKERS =
  /^(你好|您好|hi|hello|谢谢|感谢|好的|可以|行|嗯|收到|明白|继续|暂停|取消|批准执行|同意|同意执行|确认|ok|yes|no|thanks|thank you|sure|got it|continue|cancel)[。！？.!?]*$/i;

const DISCUSSION_MARKERS =
  /^(为什么|是什么|什么是|怎么理解|如何理解|解释一下|讲讲|说说|介绍一下|who|what|why|how|explain|tell me about)\b/i;

const APPROVAL_MARKERS = /^(批准|同意|确认|执行|开始|可以|行|好|ok|yes|approve|approved|go ahead)[。！？.!?]*$/i;

const UI_FEEDBACK =
  /(界面|看板|按钮|页面|显示|插件|ui|dashboard|panel|button|page).{0,40}(不完整|不人性化|不好用|看不懂|丑陋|难看|错乱|白屏|卡住|慢|为什么|怎么|是不是|有没有|broken|bug|ugly|confusing|missing|lag|slow|why|how)|(为什么|怎么|如何|why|how).{0,30}(界面|看板|按钮|显示|页面|插件|结果|ui|dashboard|panel|button|page)/i;

const STRONG_ACTION =
  /(设计|重写|实现|开发|修复|改造|重构|搭建|制作|生成|整理|分析|测试|部署|迁移|绘制|导出|编写|新增|design|rewrite|implement|develop|fix|refactor|build|create|generate|analy[sz]e|test|deploy|migrate|export)/i;

function sentenceCount(text: string): number {
  return String(text ?? '')
    .split(/[。！？.!?\n]+/)
    .filter((item) => item.trim().length > 0).length;
}

export function isApprovalOrSmallTalk(text: string): boolean {
  const clean = String(text ?? '').trim();
  if (!clean) return true;
  if (SIMPLE_MARKERS.test(clean)) return true;
  if (APPROVAL_MARKERS.test(clean) && clean.length <= 20) return true;
  return false;
}

export function isDiscussionOnly(text: string): boolean {
  const clean = String(text ?? '').trim();
  if (!clean) return true;
  if (/[?？]$/.test(clean) && !ACTION_MARKERS.test(clean.replace(/[?？]/g, ''))) return true;
  if (DISCUSSION_MARKERS.test(clean) && !ACTION_MARKERS.test(clean)) return true;
  if (clean.length <= 300 && UI_FEEDBACK.test(clean) && !STRONG_ACTION.test(clean)) return true;
  return false;
}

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

export function needsModelReview(triage: Triage): boolean {
  return triage.confidence >= 0.45 && triage.confidence < 0.65;
}

export type TriageModelCall = (prompt: string) => Promise<{ ok: boolean; text: string; error?: string }>;

const REVIEW_INSTRUCTION = [
  '你是任务会诊器。判断用户是否在“要求执行一个需要多步骤、读写文件或多个产物的任务”。',
  '只输出 JSON：{"complex":true|false,"reason":"不超过20字"}。',
  '一句话能答完、不读写文件、不产出文件，就是 complex=false；要写报告/代码/数据/多步分析就是 true。',
].join('\n');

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
