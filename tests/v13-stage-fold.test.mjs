import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const clientCode = readFileSync(new URL('../client.js', import.meta.url), 'utf8');

function load(storage) {
  let registered;
  const fakeWindow = {
    __ModuleLoader__: { load(reg) { registered = reg; } },
    localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = v; } },
  };
  const fakeDoc = { getElementById: () => null, createElement: () => ({ id: '', textContent: '', remove() {} }), head: { appendChild() {} } };
  registered = undefined;
  new Function('window', 'document', 'fetch', clientCode)(
    fakeWindow, fakeDoc, async () => ({ ok: true, json: async () => ({}) }),
  );
  const fakeReact = { createElement: (...args) => ({ args }), Component: class {}, useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useEffect: () => {}, useCallback: (fn) => fn };
  return registered.factory((id) => (id === 'react' ? fakeReact : null)).internals;
}

test('阶段折叠：没有记忆时一律折叠，只有 true 才展开', () => {
  const m = load({});
  assert.equal(m.STAGE_FOLD_KEY, 'dsh-workplan:stage-fold:v12');
  assert.equal(m.resolveStageExpanded({}, 'p1', 0), false);
  assert.equal(m.resolveStageExpanded({ 'p1:0': false }, 'p1', 0), false);
  assert.equal(m.resolveStageExpanded({ 'p1:0': true }, 'p1', 0), true);
  assert.equal(m.resolveStageExpanded({ 'p1:0': true }, 'p2', 0), false, '记忆按计划隔离');
});

test('阶段折叠：损坏的存储内容被丢弃而不是报错', () => {
  const m = load({});
  assert.deepEqual(m.parseStageFoldMemory(null), {});
  assert.deepEqual(m.parseStageFoldMemory('not json'), {});
  assert.deepEqual(m.parseStageFoldMemory('[1,2]'), {});
  assert.deepEqual(m.parseStageFoldMemory('{"a":"x","b":true}'), { b: true });
});

test('阶段折叠：记忆最多保留最近 30 个计划', () => {
  const m = load({});
  const mem = {};
  for (let i = 0; i < 35; i++) mem[`plan${i}:0`] = true;
  const pruned = m.pruneStageFoldMemory(mem);
  assert.equal(Object.keys(pruned).length, 30);
  assert.equal(pruned['plan0:0'], undefined, '最旧的计划被移除');
  assert.equal(pruned['plan34:0'], true);
});

test('阶段折叠：摘要行文字与迷你进度', () => {
  const m = load({});
  const unit = (id, state) => ({ spec: { id, title: `步骤${id}` }, state });
  const stage = (units, doneCount) => ({ stageIndex: 0, label: 'x', units, doneCount, totalCount: units.length, activeCount: 0 });
  const idle = stage([unit(1, 'pending'), unit(2, 'pending'), unit(3, 'pending')], 0);
  assert.equal(m.buildStageSummary(idle).text, '待开始 · 共 3 步');
  assert.equal(m.buildStageSummary(idle).pct, 0);
  assert.equal(m.buildStageSummary(idle).current, false);
  const done = stage([unit(1, 'done'), unit(2, 'done')], 2);
  assert.equal(m.buildStageSummary(done).text, '已完成 · 共 2 步');
  assert.equal(m.buildStageSummary(done).pct, 100);
  const running = stage([unit(1, 'running'), unit(2, 'repairing'), unit(3, 'running')], 0);
  assert.equal(m.buildStageSummary(running).text, '进行中 · 正在执行：步骤1、步骤2 等 3 步');
  assert.equal(m.buildStageSummary(running).current, true);
  const partial = stage([unit(1, 'done'), unit(2, 'pending'), unit(3, 'pending')], 1);
  assert.equal(m.buildStageSummary(partial).text, '进行到 1/3 步 · 暂无步骤在跑');
  assert.equal(m.buildStageSummary(partial).pct, 33);
});

test('阶段折叠：样式包含折叠、当前阶段高亮与减少动态效果', () => {
  const m = load({});
  const css = m.STYLE_TEXT;
  for (const needle of ['.wp12-stage-body[data-state="expanded"]', '.wp12-stage-head:focus-visible', '.wp12-stage-block[data-current="true"]::before', '@media (prefers-reduced-motion: reduce)']) {
    assert.ok(css.includes(needle), `样式缺少 ${needle}`);
  }
});
