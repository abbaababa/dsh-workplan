import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  auditReportRender,
  auditDualSourceNumbers,
  auditReportFile,
  numbersSidecarPath,
  reportTextOf,
} from '../src/render-audit.js'

const GOOD = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>走势报告</title>
<style>td{padding:2px}</style></head><body><main><h1>隆平高科 000998</h1>
<table><tbody><tr><td>12-08 收盘</td><td>7.95</td><td>+1.92%</td></tr></tbody></table>
<p>近五个交易日的收盘价与成交量，均已用腾讯行情与新浪财经两个互相独立的来源逐日核对，</p>
<p>两源偏差为零；本段文字同时用来满足「报告正文必须有实质内容」的长度门槛。</p>
<svg viewBox="0 0 10 10"><path d="M0 0 L10 10"></path></svg>
<img src="data:image/png;base64,AAAA" alt=""></main></body></html>`

test('渲染验收：结构完整的报告通过，外链只记警告', () => {
  const ok = auditReportRender(GOOD)
  assert.equal(ok.ok, true, ok.errors.join('；'))
  assert.equal(ok.stats.tables, 1)
  assert.equal(ok.stats.svg, 1)
  const withExternal = GOOD.replace('</main>', '<script src="https://cdn.example.com/x.js"></script></main>')
  const external = auditReportRender(withExternal)
  assert.equal(external.ok, true, '外链属于警告，不得判失败')
  assert.ok(external.warnings.some((item) => item.includes('外部资源')))
})

test('渲染验收：标签错配、占位符残留、空报告都必须拦下', () => {
  const badTags = auditReportRender('<html><body><div><p>文字足够长的一段正文内容用来通过长度门槛测试的文本内容</div></p></body></html>')
  assert.equal(badTags.ok, false)
  assert.ok(badTags.errors.some((item) => item.includes('标签')))
  const placeholder = auditReportRender(GOOD.replace('<h1>', '<h1>{{title}}'))
  assert.equal(placeholder.ok, false)
  assert.ok(placeholder.errors.some((item) => item.includes('占位符')))
  const empty = auditReportRender('<html><body></body></html>')
  assert.equal(empty.ok, false)
  assert.ok(empty.errors.some((item) => item.includes('内容过少')))
})

test('数字双源核对：两源一致通过，单源、跨站不一致、报告里查不到都拦下', () => {
  const claims = [
    { label: '12-08 收盘', values: [{ source: 'https://qt.gtimg.cn/q=sz000998', value: 7.95 }, { source: 'https://money.finance.sina.com.cn/k', value: 7.95 }] },
  ]
  const pass = auditDualSourceNumbers(claims, reportTextOf(GOOD))
  assert.equal(pass.ok, true, pass.errors.join('；'))
  assert.equal(pass.checked, 1)

  const single = auditDualSourceNumbers([{ label: '12-08 收盘', values: [{ source: 'qt.gtimg.cn', value: 7.95 }] }], GOOD)
  assert.equal(single.ok, false)
  assert.ok(single.errors.some((item) => item.includes('至少需要 2 个独立来源')))

  const sameHost = auditDualSourceNumbers([{ label: '12-08 收盘', values: [{ source: 'qt.gtimg.cn/a', value: 7.95 }, { source: 'qt.gtimg.cn/b', value: 7.95 }] }], GOOD)
  assert.equal(sameHost.ok, false)
  assert.ok(sameHost.errors.some((item) => item.includes('独立站点')))

  const mismatch = auditDualSourceNumbers([{ label: '12-08 收盘', values: [{ source: 'qt.gtimg.cn', value: 7.95 }, { source: 'money.finance.sina.com.cn', value: 8.1 }] }], GOOD)
  assert.equal(mismatch.ok, false)
  assert.ok(mismatch.errors.some((item) => item.includes('两源不一致')))

  const absent = auditDualSourceNumbers([{ label: '不存在的指标', values: [{ source: 'a.com', value: 123.45 }, { source: 'b.com', value: 123.45 }] }], GOOD)
  assert.equal(absent.ok, false)
  assert.ok(absent.errors.some((item) => item.includes('找不到')))
})

test('报告文件级验收：有核对表才算双源通过，缺表可被强制要求', () => {
  const dir = mkdtempSync(join(tmpdir(), 'render-audit-'))
  const report = join(dir, 'r.html')
  writeFileSync(report, GOOD, 'utf8')
  assert.equal(numbersSidecarPath(report), join(dir, 'r.numbers.json'))
  const noSidecar = auditReportFile(report, { requireNumbers: true })
  assert.equal(noSidecar.ok, false)
  assert.ok(noSidecar.errors.some((item) => item.includes('缺少数字双源核对表')))
  writeFileSync(join(dir, 'r.numbers.json'), JSON.stringify({ claims: [
    { label: '12-08 收盘', values: [{ source: 'qt.gtimg.cn', value: 7.95 }, { source: 'money.finance.sina.com.cn', value: 7.95 }] },
  ] }), 'utf8')
  const full = auditReportFile(report, { requireNumbers: true })
  assert.equal(full.ok, true, full.errors.join('；'))
  assert.equal(full.numbers.checked, 1)
  const missing = auditReportFile(join(dir, 'nope.html'))
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some((item) => item.includes('不存在')))
})
