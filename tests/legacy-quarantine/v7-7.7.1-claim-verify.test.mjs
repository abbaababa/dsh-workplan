import assert from 'node:assert/strict'
import test from 'node:test'
import { inferClaimType, summarizeClaimTypes, verifyClaim } from '../src/claim-verify.js'

const tools = [
  { command: 'curl -s https://qt.gtimg.cn/q=sz002555', summary: '收盘 14.23 元', test: false, ok: true, exitCode: 0 },
  { command: 'npm test', summary: 'tests 253 pass 253', test: true, ok: true, exitCode: 0 },
]
const artifacts = [{ ref: '/tmp/report.html', valid: true }]

test('引用类：来源站点必须真的出现在工具记录里', () => {
  const ok = verifyClaim({ evidence: '腾讯行情 https://qt.gtimg.cn/q=sz002555 收盘 14.23', tools, artifacts })
  assert.equal(ok.ok, true, ok.reason)
  const fake = verifyClaim({ evidence: '见 https://finance.sina.com.cn/k/002555 数据', tools, artifacts })
  assert.equal(fake.ok, false)
  assert.match(fake.reason, /没有出现在本子任务的真实工具记录/)
  const noTools = verifyClaim({ evidence: '见 https://a.com/x', tools: [], artifacts: [] })
  assert.equal(noTools.ok, null, '没有工具记录时保持原判定，不误杀')
})

test('测试类：声称跑过测试必须有「真测试 + 退出码 0」记录', () => {
  const ok = verifyClaim({ evidence: '已运行 npm test，退出码 0', tools, artifacts })
  assert.equal(ok.ok, true, ok.reason)
  const fake = verifyClaim({ evidence: '测试全部通过，退出码 0', tools: [tools[0]], artifacts })
  assert.equal(fake.ok, false)
  assert.match(fake.reason, /真实测试命令/)
})

test('文件类：证据点名的文件必须出现在已提交产物里且通过核验', () => {
  const ok = verifyClaim({ evidence: '产物 /tmp/report.html 已写盘', tools, artifacts })
  assert.equal(ok.ok, true, ok.reason)
  const missing = verifyClaim({ evidence: '产物 /tmp/other.html 已写盘', tools, artifacts })
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /没有出现在已提交产物/)
  const invalid = verifyClaim({ evidence: '产物 /tmp/report.html', tools, artifacts: [{ ref: '/tmp/report.html', valid: false, reason: '渲染验收未通过' }] })
  assert.equal(invalid.ok, false)
  assert.match(invalid.reason, /未通过产物核验/)
})

test('数字类只在显式声明时核对：工具输出里找不到就判失败', () => {
  const explicit = verifyClaim({ evidence: '收盘 14.23 元', claimType: 'number', tools, artifacts })
  assert.equal(explicit.ok, true, explicit.reason)
  const absent = verifyClaim({ evidence: '收盘 99.99 元', claimType: 'number', tools, artifacts })
  assert.equal(absent.ok, false)
  assert.match(absent.reason, /工具输出里找不到/)
  const inferred = verifyClaim({ evidence: '收盘 99.99 元', tools, artifacts })
  assert.equal(inferred.type, 'statement', '数字不自动推断，避免误杀')
  assert.equal(inferred.ok, null)
})

test('类型推断与分布统计', () => {
  assert.equal(inferClaimType('见 https://x.com/a'), 'citation')
  assert.equal(inferClaimType('npm test 退出码 0'), 'test')
  assert.equal(inferClaimType('已写出 /tmp/r.html'), 'file')
  assert.equal(inferClaimType('收盘 14.23 元'), 'statement')
  assert.equal(inferClaimType('随便写点', 'number'), 'number')
  const summary = summarizeClaimTypes([
    { evidence: '见 https://x.com/a' },
    { evidence: 'npm test 退出码 0' },
    { evidence: '已写出 /tmp/r.html' },
    { evidence: '收盘 14.23 元' },
  ])
  assert.deepEqual(summary, { citation: 1, test: 1, file: 1, number: 0, statement: 1 })
})
