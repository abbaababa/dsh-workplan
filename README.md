# dsh-workplan 9.1.0

复杂任务的工作计划引擎：**先判断难易，复杂才拆解；每个子任务都必须通过机器核验与独立评审；没做完的绝不算完成。**

- 运行环境：DeepSeek Harness 0.2.3-alpha.4+（`engines.dsh` 已声明）
- 宿主入口：`lib/host.js`（`src/**.ts` 编译产物）
- 浏览器面板：`client.js`（`src/client.ts` 编译产物）
- 数据目录：`~/.dsh/workplan/v10/`（计划、事件、索引、会话状态、判定缓存）；9.0 的 `v9/` 只读展示，不执行
- 通道：`dsh_workplan_plan` / `run` / `status` / `control` / `subtask` / `learn`

## 五条承诺（都有测试锁住）

| # | 承诺 | 9.1.0 怎么落地 |
|---|---|---|
| 1 | 任何复杂任务都能智能拆解 | ①用户给的编号清单/大纲（零模型调用）→ ②**你指定的大模型 + 你指定的推理等级**做语义拆解（主路径）→ ③模型不可用才用领域模板，并把降级原因写进计划。拆完过"原子性 + 工作量"检查，模型拆解不合格会先自纠一次，绝不静默换模板 |
| 2 | 简单任务不参与 | 本地规则先筛（问候、单点问答 → 零计划、零注入、零子代理、零模型调用）；拿不准才用会话模型判一次（合并"难易+是否先问"，结果缓存） |
| 3 | 每个子任务高质量完成 | 任务书五件套 + **随机暗号**（抄模板无效）+ 证据必须绑定真实产物 + 机器核验（文件存在/大小/指纹、命令真跑或如实标"自报"）+ 独立评审（只看机器事实）+ 一次定向返修；仍不行如实标"卡住" |
| 4 | 整体高质量 | 依赖图调度、并发、上游只传摘要、预算先预留再派活、终检逐条对账；只有每个子任务都 `done` 且核验/评审都通过，计划才 `done` |
| 5 | 非常省 token | 提示段 131 字符、6 个工具，参数 schema 1,743 字符（旧 1,920）、规划默认 0 次调用、任务书 ≤900 tokens、共享摘要替代整段原文、评审只在核验通过后调用 |

## 自动触发：只认"真人消息"

宿主在每一步前触发 `agent/pre-step`。插件按四道闸门决定要不要参与：

1. **来源**：只处理 `source.kind === 'user'`（真人）。目标续跑、子代理回话、系统提醒、会话引用一律不建计划。
2. **同一条消息**：按宿主 `message.id` 持久记账，重启后也不会重复处理。
3. **同一件事**：按清洗后的任务指纹查重，同一会话同一任务只允许一份活计划。
4. **难易**：零成本规则先筛，判简单就什么都不做。

四道全过才进入"判难易 → 要不要先问 → 拆解 → 建计划 → 自动执行"。你写了"不清楚先问"就是硬闸门：**问题由你的模型读任务后生成**，模型只能补充、不能否决；不回答就不执行，只留"待确认"。

## 状态机（非法迁移直接拒绝）

- 计划：`draft → awaiting-confirm / ready → running → paused / blocked / done / cancelled`
- 子任务：`pending → ready → running → judging → done / repairing / blocked / skipped`，另有 `waiting`（上游失败在等，不是自身失败）
- 只有 `done` 算完成；`skipped/waiting/blocked` 都不算；`resume` 先重放旧证据核验，再把剩余 `blocked/waiting/skipped` 复位重试。

## 证据协议（防"抄模板"）

子代理必须在**最终答复正文**末尾输出（暗号由任务书给出）：

```
<<<WP-EVIDENCE nonce=XXXXXXXXXX>>>
status: done | partial | blocked
summary: 一句话结论
acceptance:
A1: pass | 具体证据（文件路径/关键数字/命令输出摘要）
artifacts:
- path: 产物路径 | bytes: 1234 | sha256: <64位hex，可留空>
commands:
- cmd: 实际命令 | exit: 0 | output: 末 200 字
<<<END-WP-EVIDENCE>>>
```

暗号不符、证据是空话（"已核对"/"见上文"）、或抄任务书示例 → 直接判不合规。

## 安全边界

- 命令只在白名单内真实执行（`npm test`、`node --test`、`npx tsc`、`pytest`、`git status/diff/log`、`ls/wc/head/tail/cat/shasum`…），禁止 shell 元字符；其余一律标"自报"，不冒充实测。
- 子代理用量宿主不提供，账本分开记"实测"与"估算"，界面可见。
- 预算先预留再派活，并发也不会超支。

## 开发

```bash
npm run check   # 分层检查 + tsc 严格模式
npm run build   # src → lib，src/client.ts → client.js
npm test        # 构建 + 271 项测试
```

架构与接口契约见 `docs/9.1.0-architecture.md`；9.0.0 的旧测试归档在 `tests/v9-legacy/`（保留追溯，不再运行）。