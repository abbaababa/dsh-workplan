// 11.1 CSV 归并：多个车道的 CSV 只保留一行表头，数据行合并。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { analyzeAssemble, planAssemble, writeAssembled } from '../lib/engine/assemble.js'

function node(overrides = {}) {
  return {
    id: 'M1',
    kind: 'merge',
    parentId: 'P1',
    title: '归并',
    goal: '合并 CSV',
    inputs: ['L1.1', 'L1.2'],
    deliverable: 'out/all.csv',
    acceptance: [],
    quality: [],
    dependsOn: ['L1.1', 'L1.2'],
    readOnly: false,
    workload: 'small',
    taskKind: 'data',
    steps: [],
    effort: 'low',
    effortReason: '',
    effortSource: 'model',
    budget: { maxTokens: 1000, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 },
    state: 'merging',
    attempts: 0,
    repairs: 0,
    startedAt: null,
    finishedAt: null,
    report: null,
    verify: null,
    failure: null,
    nonce: 'N',
    assemble: { mode: 'csv' },
    ...overrides,
  }
}

function lane(id, path) {
  return { id, kind: 'lane', parentId: 'P1', title: id, goal: '', inputs: [], deliverable: path, acceptance: [], quality: [], dependsOn: [], readOnly: false, workload: 'small', taskKind: 'data', steps: [], effort: 'low', effortReason: '', effortSource: 'model', budget: { maxTokens: 1000, reserveTokens: 0, reserved: 0, used: 0, estimated: 0, requests: 0, cacheRead: 0, cacheWrite: 0 }, state: 'done', attempts: 1, repairs: 0, startedAt: null, finishedAt: null, report: null, verify: null, failure: null, nonce: 'N' }
}

function report(path, bytes) {
  return { status: 'done', summary: '', checks: [], artifacts: [{ path, bytes, sha256: null }], commands: [], openQuestions: [], question: null, options: [] }
}

test('CSV 归并：只保留一行表头，数据行按车道顺序合并', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp11-csv-'))
  mkdirSync(join(cwd, 'out'), { recursive: true })
  writeFileSync(join(cwd, 'out/a.csv'), 'date,city\n2026-12-01,北京\n')
  writeFileSync(join(cwd, 'out/b.csv'), 'date,city\n2026-12-01,上海\n')
  const lanes = [lane('L1.1', 'out/a.csv'), lane('L1.2', 'out/b.csv')]
  const reports = [
    report('out/a.csv', statSync(join(cwd, 'out/a.csv')).size),
    report('out/b.csv', statSync(join(cwd, 'out/b.csv')).size),
  ]
  const mergeNode = node()
  const analysis = analyzeAssemble(mergeNode, lanes, reports, cwd)
  const decision = planAssemble(analysis, 'csv')
  assert.equal(decision.mode, 'csv')
  const written = writeAssembled(analysis, mergeNode, cwd, decision.mode, decision.reason)
  assert.equal(written.ok, true)
  const body = readFileSync(join(cwd, 'out/all.csv'), 'utf8')
  assert.equal(body.match(/date,city/g)?.length, 1)
  assert.match(body, /北京/)
  assert.match(body, /上海/)
})

test('CSV 归并：列头不一致时报缺口，不硬拼坏表', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'wp11-csv2-'))
  mkdirSync(join(cwd, 'out'), { recursive: true })
  writeFileSync(join(cwd, 'out/a.csv'), 'date,city\n2026-12-01,北京\n')
  writeFileSync(join(cwd, 'out/b.csv'), 'date,region\n2026-12-01,上海\n')
  const lanes = [lane('L1.1', 'out/a.csv'), lane('L1.2', 'out/b.csv')]
  const reports = [
    report('out/a.csv', statSync(join(cwd, 'out/a.csv')).size),
    report('out/b.csv', statSync(join(cwd, 'out/b.csv')).size),
  ]
  const mergeNode = node()
  const analysis = analyzeAssemble(mergeNode, lanes, reports, cwd)
  const decision = planAssemble(analysis, 'csv')
  const written = writeAssembled(analysis, mergeNode, cwd, decision.mode, decision.reason)
  assert.equal(written.ok, false)
  assert.match(written.gaps.join('；'), /列头/)
})
