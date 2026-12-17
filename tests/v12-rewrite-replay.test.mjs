import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { evaluateQualityCard } from '../lib/verify/quality.js';

const plansDir = join(homedir(), '.dsh', 'workplan', 'v12', 'plans');
const b52PlanPath = join(plansDir, 'wp12-pm6m3e.json');
const d6cPlanPath = join(plansDir, 'wp12-pr5g52.json');
const b52ReportPath = join(
  homedir(),
  '.dsh', 'workplan', 'v12', 'workspaces', 'wp12-pm6m3e', 'output',
  '002517_凯英网络_12月16日至31日走势报告.html',
);
const d6cReportPath = join('/Users/open/Documents/Stocks', '恺英网络002517_趋势研判报告.html');
const available =
  existsSync(b52PlanPath) &&
  existsSync(d6cPlanPath) &&
  existsSync(b52ReportPath) &&
  existsSync(d6cReportPath);

test(
  '真实回放：d6c 已有 70 日 K 线却称没有历史波动数据会被拦；b52 重复说明只降为建议',
  { skip: available ? false : '本机没有两场真实回放文件，跳过与环境绑定的回放检查' },
  () => {
    const d6cPlan = JSON.parse(readFileSync(d6cPlanPath, 'utf8'));
    const d6cReport = readFileSync(d6cReportPath, 'utf8');
    const d6cCard = evaluateQualityCard({
      plan: d6cPlan,
      files: [{ path: d6cReportPath, content: d6cReport }],
      independentReview: 'not_enabled',
    });
    assert.equal(d6cCard.dataUse, 'contradiction');
    assert.ok(
      d6cCard.blockers.some((x) => x.includes('历史价格/波动资料') && x.includes('S3')),
      '必须点出证据账本里已有的 70 日数据（S3）',
    );
    assert.ok(
      d6cCard.blockers.some((x) => x.includes('内部编号')),
      '面向读者的 F1–F5 内部编号必须被拦',
    );

    const b52Plan = JSON.parse(readFileSync(b52PlanPath, 'utf8'));
    const b52Report = readFileSync(b52ReportPath, 'utf8');
    const b52Card = evaluateQualityCard({
      plan: b52Plan,
      files: [{ path: b52ReportPath, content: b52Report }],
      independentReview: 'same_model',
    });
    assert.ok(b52Card.repetitionWarnings > 0, '12 次重复的同一段说明必须被检出');
    assert.ok(b52Card.advisories.some((x) => x.includes('重复')), '重复只做建议，不冒充内容错误');
    assert.equal(b52Card.independentReview, 'same_model', '同模型复检不能冒充独立复核');
  },
);
