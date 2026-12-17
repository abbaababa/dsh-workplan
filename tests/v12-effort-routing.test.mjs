import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assessUnitComplexity,
  formatEffortChineseLabel,
  pickUtilityCallEffort,
  resolveEffectiveEffort,
} from '../lib/economy/effort.js';
import { callLlmText, queryModelReasoningCapabilities } from '../lib/runtime/llm-adapter.js';

function makeUnit(overrides = {}) {
  return {
    id: 'U1',
    title: '默认步骤',
    role: 'analyze',
    objective: '分析多个要素并生成结构化底稿',
    dependsOn: [],
    capabilities: ['read', 'write'],
    computeToCode: false,
    deliverable: false,
    factorIds: ['F1'],
    clauseIds: ['C1'],
    outputs: ['workplan/out.md'],
    checks: [],
    effort: 'medium',
    ...overrides,
  };
}

test('v12.1.0 智能推理选档：精准对齐 DeepSeek / Qwen / 全五档 / 不支持调档的免费模型（绝不报错）', () => {
  const deepseekCaps = { supported: true, efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' };
  const qwenCaps = { supported: true, efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' };
  const fullCaps = { supported: true, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium' };
  const fixedCaps = { supported: false, efforts: [] };

  // 1) DeepSeek 官方只有 off/low/high/max（没有 medium！）：均衡中档请求自动平滑落到 high，不报 UNSUPPORTED_REASONING_EFFORT
  const computeSpec = makeUnit({ id: 'U2', role: 'compute', computeToCode: true, effort: 'medium' });
  const dsCompute = resolveEffectiveEffort({ spec: computeSpec, policy: 'balanced', capabilities: deepseekCaps });
  assert.equal(dsCompute.wireEffort, 'high');
  assert.ok(dsCompute.reason.length > 0);

  // 2) Qwen (low/medium/xhigh)：深度交付 steps (high) 自动落到 xhigh（同距离优选偏高一档保质量）
  const synthSpec = makeUnit({
    id: 'U4',
    role: 'synthesize',
    deliverable: true,
    effort: 'high',
    complexityScore: 80,
    factorIds: ['F1', 'F2', 'F3', 'F4'],
  });
  const qwenSynth = resolveEffectiveEffort({ spec: synthSpec, policy: 'balanced', capabilities: qwenCaps });
  assert.equal(qwenSynth.wireEffort, 'xhigh');

  // 3) 资料搜集 collect 在 balanced 下稳稳压到 low 省钱
  const collectSpec = makeUnit({ id: 'U1', role: 'collect', capabilities: ['read', 'write', 'web'], effort: 'high' });
  const balCollect = resolveEffectiveEffort({ spec: collectSpec, policy: 'balanced', capabilities: fullCaps });
  assert.equal(balCollect.wireEffort, 'low');

  // 4) DSH 没给出可调档位（supported: false）：绝不传 reasoningEffort，如实显示「档位未下发」
  const fixedDecision = resolveEffectiveEffort({ spec: synthSpec, policy: 'quality_first', capabilities: fixedCaps });
  assert.equal(fixedDecision.wireEffort, undefined);
  assert.equal(fixedDecision.displayEffort, 'fixed');
  assert.equal(formatEffortChineseLabel(fixedDecision.displayEffort), '档位未下发');
  assert.match(fixedDecision.reason, /未下发推理档位/);

  // 5) 三套用户偏好策略差异验证（ultra_saver vs quality_first）
  const analyzeSpec = makeUnit({ id: 'U3', role: 'analyze', effort: 'high', complexityScore: 76 });
  const ultra = resolveEffectiveEffort({ spec: analyzeSpec, policy: 'ultra_saver', capabilities: fullCaps });
  const qual = resolveEffectiveEffort({ spec: analyzeSpec, policy: 'quality_first', capabilities: fullCaps });
  assert.equal(ultra.wireEffort, 'medium');
  assert.equal(qual.wireEffort, 'high');
});


test('P0修复：返修升档候选不得越过用户上限；固定档位说明写实际下发值', () => {
  const qwenCaps = { supported: true, efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'medium' };
  const synthSpec = makeUnit({
    id: 'U4',
    role: 'synthesize',
    deliverable: true,
    effort: 'high',
    complexityScore: 80,
    factorIds: ['F1', 'F2', 'F3', 'F4'],
  });

  // 初始 high 在 low/medium/xhigh 阶梯上会映射到 medium（受 high 上限约束）。
  // 返修再升一档的候选是 xhigh，高于上限 high，必须停住而不是直接下发。
  const repaired = resolveEffectiveEffort({
    spec: synthSpec,
    policy: 'balanced',
    capabilities: qwenCaps,
    ceiling: 'high',
    mode: 'adaptive',
    repairRound: 1,
  });
  assert.equal(repaired.wireEffort, 'medium', '返修候选 xhigh 超过上限 high，必须保留 medium');
  assert.equal(repaired.withinCeiling, true);
  assert.equal(repaired.escalated, false, '没有在上限内成功升档时不能声称已加力');

  // 固定档位模式请求 high，但模型真实可用档位为 low/medium/xhigh；实际只能是 medium。
  const fixed = resolveEffectiveEffort({
    spec: synthSpec,
    policy: 'balanced',
    capabilities: qwenCaps,
    ceiling: 'high',
    mode: 'fixed',
  });
  assert.equal(fixed.wireEffort, 'medium');
  assert.equal(fixed.withinCeiling, true);
  assert.match(fixed.reason, /你选了「high」/);
  assert.match(fixed.reason, /实际下发「medium」/);
  assert.doesNotMatch(fixed.reason, /不降不升/, '不能把 high 说成未被调整');
});

test('v12.1.0 精准破坏性护栏不误杀“股票交易日/报告覆盖”，且只有质量返修才精准升档', () => {
  const fullCaps = { supported: true, efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'] };

  // 股票分析常见词“交易日”“报告覆盖”不能误抬成 max！
  const stockCollect = makeUnit({
    id: 'U1',
    title: '抓取股票交易日数据并校验报告覆盖率',
    role: 'collect',
    objective: '查证12月每个交易日收盘价、成交量，并检查报告覆盖度',
    capabilities: ['read', 'write', 'web'],
    effort: 'low',
  });
  const safeAssessed = assessUnitComplexity(stockCollect);
  assert.notEqual(safeAssessed.idealEffort, 'max');

  // 真正不可逆删库/强推命令触发 max 护栏
  const dangerStep = makeUnit({
    id: 'U9',
    title: '清理生产数据库并强制覆盖',
    role: 'compute',
    objective: '运行 rm -rf /prod && drop database 并 git push --force',
    capabilities: ['read', 'write', 'shell'],
    effort: 'low',
  });
  const dangerAssessed = assessUnitComplexity(dangerStep);
  assert.equal(dangerAssessed.idealEffort, 'max');

  // 质量返修（repairRound = 1）：仅加一档并记录 escalatedFrom
  const baseDec = resolveEffectiveEffort({
    spec: stockCollect,
    policy: 'balanced',
    capabilities: fullCaps,
    repairRound: 0,
  });
  const repairDec = resolveEffectiveEffort({
    spec: stockCollect,
    policy: 'balanced',
    capabilities: fullCaps,
    repairRound: 1,
  });
  assert.equal(baseDec.wireEffort, 'low');
  assert.equal(baseDec.escalated, false);
  assert.equal(repairDec.wireEffort, 'medium');
  assert.equal(repairDec.escalated, true);
  assert.equal(repairDec.escalatedFrom, 'low');
});

test('v12.1.0 callLlmText 结合 resolveModelInfo 绝不向 DeepSeek 或非推理模型传错推理档位', async () => {
  const seenOptions = [];
  const deepseekLlm = {
    async resolveModelInfo() {
      return {
        provider: 'deepseek',
        id: 'deepseek-reasoner',
        reasoning: {
          efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }],
          defaultEffort: 'high',
        },
      };
    },
    async *stream(opts) {
      seenOptions.push(opts);
      yield { type: 'text-delta', text: '{"ok":true}' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };

  await callLlmText(deepseekLlm, {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    prompt: 'hello',
    reasoningEffort: 'medium',
  });
  assert.equal(seenOptions[0].reasoningEffort, 'high');

  const noReasoningLlm = {
    async resolveModelInfo() {
      return { provider: 'openrouter', id: 'free-chat' };
    },
    async *stream(opts) {
      seenOptions.push(opts);
      yield { type: 'text-delta', text: 'ok' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const caps = await queryModelReasoningCapabilities(noReasoningLlm, 'openrouter', 'free-chat');
  assert.equal(caps.supported, false);
  assert.equal(pickUtilityCallEffort('high', caps), undefined);

  await callLlmText(noReasoningLlm, {
    provider: 'openrouter',
    model: 'free-chat',
    prompt: 'hello',
    reasoningEffort: 'high',
  });
  assert.equal('reasoningEffort' in seenOptions[1], false);
});
