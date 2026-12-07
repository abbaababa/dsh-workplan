# dsh-workplan 7.3.1

> **本机唯一可信源码**：`/Users/open/Documents/Stocks/dsh-workplan`（本地标签 `v7.3.1-auditfix1`）。
> DSH 的 `web` 与 `headless` 档案都以软链接指向这一份源码；其它位置的同名目录都是历史拷贝，旧的 3.3.2 已移入 `~/.dsh/workplan/archived-versions/`（只移动、未删除）。

给 DeepSeek Harness（DSH）增加领域感知任务规划、单层证据核验子代理执行与「任务进度」实时看板。

## 一句话说明

把复杂与多步任务拆解为单层、有预算、逐项核验的工作项，自动识别软件工程 / 研究分析 / 产物生成及只读保护，并在 DSH 左侧「任务进度」实时展示状态与真实工具证据。

## 7.2.0 全量重写亮点

- **自然中文提问与先问后干闭环**：不仅识别动作动词，也准确触发逐日行情分析、财报对比等复杂提问；自动过滤 `<system-reminder>`、`[model changed: ...]` 与纯情绪抱怨。若用户明确要求「有不清楚的地方先询问用户再开始」，先由主代理调用 `ask_user_question`，拿到答复后自动合并原要求并建计划执行。
- **领域感知规划与只读保护**：先剥离「股票代码 / 证券代码」等词组再识别工程关键词，精准区分 `engineering` / `deliverable` / `research`；当用户要求「不要修改任何文件」时开启 `readOnly: true`，不要求 `npm test` 且在质量门禁拦截任何写文件行为。
- **零浪费融合规划 & 分层推理档位**：已批准 `/plan` 多步 Markdown 方案零模型调用直接拆解；支持 `collect(low)` / `execute(max/high/low)` / `format(high)` / `review(high)` / `repair(max)` / `recheck(low)` 合理配档。
- **修复 DSH `dsh-agent-loop` 校验冲突与主代理收尾**：当宿主支持 `agent.model.select()` 时在 `onPreStep` 合法切档，`onRequest` 不违规篡改 `reasoningEffort`；主代理收尾响应不受子代理剩余预算误拦截。
- **进度感知防失控与真实进度条**：取消硬编码 `12/3/4` 步截断，改为连续 3 次重复报错止损（`WORKPLAN_CHILD_STALL`）与 36 步安全熔断；平滑更新进行中百分比，`blocked` 永不伪显 `100%`。
- **免费模型真能力选路与多模态透传**：按上下文/输出/工具/视觉/推理能力打分选路，隔离提供商 Key，`cancelled` / `max-tokens` 不拉黑模型；透传用户图片块并按 1,200 Token/图精确估算。
- **长会话向后扫描 & 看板全覆盖**：`SessionStore` 从尾部向后扫描最近 20,000 事件并带 `(id, seq)` 缓存；`/dsh-workplan/plans` 始终优先包含内存活跃会话；`TurnCard` 修复多回合重复渲染及完成后瞬时消失问题。

## 安装与验证

要求 Node.js 22+，DSH 0.2.3-alpha.3。

```bash
npm ci
npm run verify
```

从本地目录安装：

```bash
dsh plugin --profile web add "$(pwd)"
```

## 日常使用

1. 直接提出需要多步研究、分析或工程修改的任务；简单寒暄与纯抱怨不会建计划。
2. 如需先对齐需求，在消息中注明「有任何不清楚的地方先询问用户再开始」，确认后自动开工。
3. 复杂任务自动生成单层工作计划并派发；运行期间主代理通过 `dsh_workplan_dispatch(mode:"wait")` 等待结果。
4. 在左侧「任务进度」面板与对话内嵌卡片查看每步进度、推理档位、逐项验收证据与真实产物。
5. 如遇阻塞，可在面板查看人话失败原因；仅在必要诊断时使用 `dsh_workplan_adaptive_probe`。

## 配置

`cordis.patch.yml` 的 `config` 支持：

```json
{
  "autoDispatch": true,
  "minRequestIntervalMs": 5000,
  "dispatchWaitCapMs": 240000,
  "maxRequests": 96,
  "maxTotalTokens": 500000,
  "catalogCacheFile": "/自定义/可选/model-catalog.json"
}
```

许可证：MIT。
