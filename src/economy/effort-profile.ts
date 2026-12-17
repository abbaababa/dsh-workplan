/**
 * 已核实的模型档位档案（只收录有官方来源、来源日期明确的族）。
 *
 * 关键区别：
 * - acceptedEfforts：API 愿意接收的名字；
 * - effectiveEfforts：真正产生不同效果的档位；
 * - fold：接受值 -> 生效档位；
 * - defaultEffort：不指定时的官方默认档；
 * - canDisable：是否能真正关闭思考。
 *
 * 不把某一个模型的结论外推到整个品牌；未核实时返回 undefined，由调用方保持“未知/不猜”。
 */
export interface VerifiedEffortProfile {
  readonly acceptedEfforts: readonly string[];
  readonly effectiveEfforts: readonly string[];
  readonly fold: Readonly<Record<string, string>>;
  readonly defaultEffort?: string;
  readonly canDisable?: boolean;
  readonly source: string;
  readonly capturedAt: string;
  readonly scope: string;
}

const QWEN_38_PROFILE: VerifiedEffortProfile = {
  acceptedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none'],
  effectiveEfforts: ['low', 'medium', 'xhigh'],
  fold: {
    minimal: 'low',
    low: 'low',
    medium: 'medium',
    high: 'xhigh',
    xhigh: 'xhigh',
    max: 'xhigh',
    none: 'off',
  },
  defaultEffort: 'xhigh',
  canDisable: true,
  source:
    'Alibaba Cloud Model Studio — Deep thinking / OpenAI-compatible Chat（页面标注 2026-12-15 更新，2026-12-17 读取）',
  capturedAt: '2026-12-17',
  scope: 'Qwen3.8 系（max/flash/27b 等）、qwen3.8-omni-flash 与 qwen3.6-flash；不外推到其它 Qwen 代次',
};

const DEEPSEEK_DIRECT_PROFILE: VerifiedEffortProfile = {
  acceptedEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  effectiveEfforts: ['low', 'high', 'max'],
  fold: {
    minimal: 'low',
    low: 'low',
    medium: 'high',
    high: 'high',
    xhigh: 'high',
    max: 'max',
  },
  defaultEffort: 'high',
  source: 'DeepSeek API Docs — Thinking Mode（2026-12-17 读取）',
  capturedAt: '2026-12-17',
  scope: 'DeepSeek 官方直连接口；OpenRouter 等网关路由可能按自己的模型说明折叠，不能直接套用',
};

function hostOf(baseURL: string | undefined): string | undefined {
  if (!baseURL) return undefined;
  try {
    return new URL(baseURL).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** 只在能确定“模型 + 路由”来源时返回档案；未核实的一律未知。 */
export function findKnownEffortProfile(params: {
  readonly provider?: string;
  readonly model: string;
  readonly baseURL?: string;
}): VerifiedEffortProfile | undefined {
  const host = hostOf(params.baseURL);
  if (!host) return undefined;
  const model = params.model.trim().toLowerCase();
  if (!model) return undefined;

  if (host.endsWith('dashscope.aliyuncs.com') || host.endsWith('dashscope-intl.aliyuncs.com')) {
    if (/qwen3\.8(?:-|$)/.test(model) || /qwen3\.6-flash/.test(model)) return QWEN_38_PROFILE;
    return undefined;
  }
  if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) {
    if (model.includes('deepseek')) return DEEPSEEK_DIRECT_PROFILE;
    return undefined;
  }
  return undefined;
}
