#!/usr/bin/env node
/**
 * 批次3 交付报告生成器（目录/能力快照 + 成本报告）：
 * - 目录快照来自本机 ~/.dsh/storages/model_meta_fill.json 的本地缓存（只摘录实际存在的字段与统计，不编造端点/量化/价格）；
 * - 价格与成本示例由 src/economy/pricing.ts 的真实函数计算；
 * - 同时说明运行时插件会通过 ctx.llm.listModels/resolveModelInfo 捕获目录与能力（由测试验证）。
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  computeUsdCost,
  DEEPSEEK_PEAK_PRICE,
  UNKNOWN_PRICE_UPPER_BOUND,
  OPENROUTER_PLATFORM_FEE_RATE,
  DEFAULT_USD_RESERVE_TOKENS,
  resolvePriceSpec,
} from '../lib/economy/pricing.js';
import { USD_DEFAULT_TASK_LIMIT } from '../lib/economy/usd-budget.js';

const OUT = '/Users/open/Documents/Stocks/workplan/execution_outputs';
const now = new Date().toISOString();
const dshVersion = execSync('dsh --version', { encoding: 'utf8' }).trim();

// ---------- 1) 目录/能力快照 ----------
const cachePath = join(homedir(), '.dsh', 'storages', 'model_meta_fill.json');
let catalogSource = { available: false, path: cachePath, note: '本机未找到模型元数据缓存；未编造目录' };
let models = {};
if (existsSync(cachePath)) {
  try {
    const raw = readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    models = parsed?.global?.cache?.models ?? {};
    const ids = Object.keys(models);
    const fieldHits = {
      reasoning: 0,
      tool_call: 0,
      attachment: 0,
      modalities: 0,
      open_weights: 0,
      limit: 0,
      description: 0,
      family: 0,
    };
    for (const id of ids) {
      const m = models[id] ?? {};
      for (const k of Object.keys(fieldHits)) if (m[k] !== undefined) fieldHits[k] += 1;
    }
    const deepseekEntries = ids
      .filter((id) => /deepseek/i.test(id))
      .slice(0, 12)
      .map((id) => {
        const m = models[id] ?? {};
        return { id, name: m.name, reasoning: m.reasoning, tool_call: m.tool_call, limit: m.limit };
      });
    catalogSource = {
      available: true,
      path: cachePath,
      bytes: statSync(cachePath).size,
      sha256: createHash('sha256').update(raw).digest('hex'),
      cacheUpdatedAt: parsed?.global?.cache?.updatedAt ?? null,
      cacheVersion: parsed?.global?.cache?.version ?? null,
      count: ids.length,
      fieldHits,
      fieldsNote: '缓存条目只包含上列字段；端点/提供方路由/量化/服务档/上下文阶梯价格/隐私等级等未在缓存中，按未知处理，不推测。',
      deepseekSample: deepseekEntries,
      deepseekEntryCount: ids.filter((id) => /deepseek/i.test(id)).length,
    };
  } catch (error) {
    catalogSource = { available: false, path: cachePath, note: `读取失败：${String(error)}（未编造目录）` };
  }
}

const catalogReport = {
  batch: '批次3',
  title: '模型目录/能力指纹与价格快照',
  generatedAt: now,
  dshVersion,
  runtimeCapture: {
    implemented: true,
    how: 'src/runtime/catalog.ts 的 captureCatalogSnapshot 在规划时调用 ctx.llm.listModels(provider) 与 resolveModelInfo 记录目录/能力指纹；接口不可用或失败时 available=false 并写明原因，不编造。',
    whereRecorded: 'plan.foundation.catalogSnapshot',
    tests: ['tests/v12-batch3-context.test.mjs::批次3·模型目录/能力指纹'],
  },
  localMetadataCache: catalogSource,
  capabilityPolicy: {
    reasoningFingerprint: '主模型支持的真实推理档位由 resolveModelInfo 探测后记录到 userModelPolicy.supportedEfforts 与 catalogSnapshot.primaryCapabilities；不推测未返回字段。',
    roleRoutingAuthorization: '仅当用户开启 sidekick（副手路由）配置时才按角色选模型；默认关闭，不静默换模型。',
    freeBackupSwitch: '用户 2026-12-15 已授权 allowFreeBackupSwitch=true；切换写入 foundation.modelSwitchLog（前后模型+授权来源）。',
    crossFamilyAudit: '跨家族/独立审计模型未实现且未经授权，不使用。',
  },
  priceBook: {
    deepseekPeak: DEEPSEEK_PEAK_PRICE,
    unknownConservativeUpperBound: UNKNOWN_PRICE_UPPER_BOUND,
    openrouterPlatformFeeRate: OPENROUTER_PLATFORM_FEE_RATE,
    usdBudgetPerTaskDefault: USD_DEFAULT_TASK_LIMIT,
    reserveTokensPerOperation: DEFAULT_USD_RESERVE_TOKENS,
    note: 'DeepSeek 峰值价来自官方价格页 2026-12-15 实查；未知模型用策略保守上界（estimated=true，不是报价）；长上下文阶梯/媒体/工具/按请求费在价格函数中支持，宿主未提供的数据按未知处理。',
  },
  knownLimits: [
    '本地 model_meta_fill.json 为 DSH 元数据缓存快照（缓存更新时间见 cacheUpdatedAt），不是实时目录；运行时以 ctx.llm.listModels 为准。',
    '缓存不含端点/量化/服务档/上下文阶梯价等字段，因此这些维度仍为未知，价格函数对未知模型用保守上界。',
    '未进行真实模型调用的目录对照或费用实测。',
  ],
};
writeFileSync(join(OUT, 'batch3_catalog_snapshot.json'), JSON.stringify(catalogReport, null, 2) + '\n', 'utf8');

// ---------- 2) 成本报告 ----------
const usageReal = {
  requests: 250,
  inputTokens: 541472,
  outputTokens: 334918,
  cacheReadTokens: 35442816,
  cacheWriteTokens: 0,
  billedTokens: 541472 + 334918,
};
const dsReal = computeUsdCost(usageReal, resolvePriceSpec({ provider: 'deepseek-account', model: 'deepseek-flash' }));
const unknownExampleUsage = {
  requests: 1,
  inputTokens: 100000,
  outputTokens: 10000,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  billedTokens: 110000,
};
const unknownExample = computeUsdCost(unknownExampleUsage, UNKNOWN_PRICE_UPPER_BOUND);
const reserveDeepseek = computeUsdCost(
  {
    requests: 1,
    inputTokens: DEFAULT_USD_RESERVE_TOKENS.inputTokens,
    outputTokens: DEFAULT_USD_RESERVE_TOKENS.outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    billedTokens: DEFAULT_USD_RESERVE_TOKENS.inputTokens + DEFAULT_USD_RESERVE_TOKENS.outputTokens,
  },
  DEEPSEEK_PEAK_PRICE,
);
const reserveUnknown = computeUsdCost(
  {
    requests: 1,
    inputTokens: DEFAULT_USD_RESERVE_TOKENS.inputTokens,
    outputTokens: DEFAULT_USD_RESERVE_TOKENS.outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    billedTokens: DEFAULT_USD_RESERVE_TOKENS.inputTokens + DEFAULT_USD_RESERVE_TOKENS.outputTokens,
  },
  UNKNOWN_PRICE_UPPER_BOUND,
);

const costReport = {
  batch: '批次3',
  title: '美元预算、价格函数与成本口径报告',
  generatedAt: now,
  dshVersion,
  policy: {
    usdBudgetPerTaskDefault: USD_DEFAULT_TASK_LIMIT,
    noteDefault: '用户 2026-12-15 认可的建议默认：每个复杂任务 US$2.00；80% 提醒、到限暂停等用户决定；token 预算与美元预算同时生效，任一不过即暂停。',
    unknownPricePolicy: '未知单价模型用保守上界（estimated=true），不让硬上限失效；影子旧账仍显示 unknown=null，两者口径在报告中分开标注。',
    mainSessionPolicy: '插件只统计自己发起的调用；主会话用量由 DSH 记账单列，报告/看板合计展示，不直接混入插件美元上限。',
    perRequestPrecheck: '在派发子步骤、返修续跑、热续跑、终审调用前做“已花 + 本次最坏情况预留 ≤ 上限”的预检；响应后按实际聚合用量结算。子代理单次内部请求由宿主执行，插件在操作边界预检并在响应后结算。',
  },
  priceFunctionCoverage: {
    supportedNow: ['未命中输入', '缓存读取', '缓存写入', '输出', '长上下文阶梯（按提示词总 token 阈值）', '平台费（比例）', '按请求固定费', '工具调用附加费', '媒体单位附加费', '未知单价保守上界'],
    notes: [
      '内部推理：若提供方计入 outputTokens 则已按输出价；未独立验证，报告中标注假设。',
      '缓存读取/写入价未知时按未命中输入价保守估算。',
      'DeepSeek 官方价：2026-12-15 峰值保守价（0.3 / 0.006 / 1.2 USD 每百万）；平台费按 OpenRouter 约 5.5%（未逐请求核对）。',
    ],
  },
  workedExamples: {
    historicalPlanUsage: {
      usage: usageReal,
      priceSpec: 'deepseek-official-2026-12-15-peak',
      estimate: dsReal,
      note: '仅为按公开峰值价的估算，不是实际账单；按未舍入分项合计 0.777000096，6 位小数为 0.777（若按已舍入分项相加为 0.777001，属舍入口径差异；两处口径均已标注）。',
    },
    unknownModelExample: {
      usage: unknownExampleUsage,
      priceSpec: UNKNOWN_PRICE_UPPER_BOUND.specId,
      estimate: unknownExample,
      note: '未知单价按保守上界：0.5 + 0.15 + 5.5% 平台费 = 0.68575 USD；标 estimated=true，仅用于硬上限/预留。',
    },
    reservationPerOperation: {
      deepseekPeak: reserveDeepseek,
      unknownUpperBound: reserveUnknown,
      reserveTokens: DEFAULT_USD_RESERVE_TOKENS,
    },
    USD2LimitIllustration: {
      deepseek: `若已花估算约 $1.8（例如 1.5M 输出 token），距上限 $2.00 的 80% 已触发提醒，再加预留约 $${reserveDeepseek.usd.toFixed(4)} 仍在限内；继续花钱后预检不通过将暂停。`,
      unknown: `未知模型按保守上界，预留约 $${reserveUnknown.usd.toFixed(4)}/次；若上限 US$2.00，最多约 ${(2 / reserveUnknown.usd).toFixed(1)} 次未结算预留的余量，到 80% 同样提醒。`,
    },
  },
  qualityVsCostComparison: {
    measured: false,
    reason: '“同质量下费用下降或持平（统一旗舰 vs 角色化混合）”需要真实模型对照调用，当前未授权/未执行真实模型费用；本次仅完成价格函数与本地校验。',
    plannedMethod: '批次4真实重放时用相同任务/检查/记录口径跑两套策略，比较质量（语义验收通过率/返工次数）与总费用（含缓存/阶梯/平台费/固定费），结果如实记录，不达标不宣称通过。',
  },
  limitations: [
    '本轮未发起外部付费模型调用；所有金额为公式计算或估算，不是实际账单。',
    '主会话用量与真实账单未接入；OpenRouter 实际端点/缓存命中/平台费未逐请求核对。',
    '子代理内部每一次模型请求无法被插件逐个拦截；插件在操作边界（派发/返修/续跑/终审）预检并在响应后结算，此边界在报告中如实标注。',
  ],
};
writeFileSync(join(OUT, 'batch3_cost_report.json'), JSON.stringify(costReport, null, 2) + '\n', 'utf8');

console.log('wrote batch3_catalog_snapshot.json, batch3_cost_report.json');
console.log('catalog cached models:', catalogSource.available ? catalogSource.count : 'unavailable');
console.log('ds real usd:', dsReal.usd, '| unknown example usd:', unknownExample.usd);
console.log('reserve deepseek:', reserveDeepseek.usd, '| reserve unknown:', reserveUnknown.usd);
