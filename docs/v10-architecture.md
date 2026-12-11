# dsh-workplan 10.0 架构与源码地图

- 版本：10.0.0
- 入口：`lib/host.js`（由 `src/host.ts` 重新导出 `src/v10/host.ts`）
- 源码根：`/Users/open/Documents/Stocks/dsh-workplan/src/`
- 数据目录：`~/.dsh/workplan/v11/`（旧 `v10/` 在首次启动时只读导入，不覆盖）

## 1. 源码在哪里（给不懂计算机的读者）

把插件想成一台机器：

| 位置 | 是什么 | 你可以怎么理解 |
|---|---|---|
| `src/v10/` | **10.0 新引擎的全部源码**（36 个模块里的核心 20 个） | 机器的发动机、变速箱、仪表盘 |
| `src/host.ts` | 插件入口，只有几行 | 机器的“点火钥匙”，把新引擎接到 DSH |
| `src/client.ts` | 10.0 人话看板（首屏结论、现在做什么、唯一主按钮、结果、技术折叠） | 机器的显示屏 |
| `lib/` | 编译后的 JS（DSH 真正加载的是这里） | 机器的成品 |
| `client.js` | 编译后的浏览器脚本 | 显示屏的成品 |
| `tests/v10-*.test.mjs` | 10.0 新引擎的单测/端到端 mock | 质检报告 |
| `tests/v91-*.test.mjs` | 9.1.0 兼容回归 | 旧机器的质检报告（仍全绿） |
| `docs/v10-contract.md` | 类型/状态机/预算/归并/适配契约 | 设计图纸 |
| `docs/v10-architecture.md` | 本文件 | 说明书 |

**DSH 实际加载的插件目录**是：
`~/.dsh/profiles/web/node_modules/dsh-workplan` → 软链接到 `/Users/open/Documents/Stocks/dsh-workplan`。
所以改源码后必须重新构建（`npm run build`），再**手动重启 DSH**，新代码才生效。

## 1.1 看板怎么读（给不懂计算机的读者）

看板只回答四个问题，顺序固定：

1. **这是什么计划**：首屏最大的那行字。
2. **现在什么状态**：中文状态 + 一句话解释；不会出现 running/done 之类的英文。
3. **现在在做什么 / 我需要做什么**：两个小卡片，永远有内容；不需要你做事时会明确说“不需要”。
4. **结果在哪里**：完成态首屏下面有“结果”区，列出产出文件路径，可一键复制。

主按钮按状态出现：准备好→开始执行；执行中→暂停；暂停/卡住→继续或重试；需要确认→复制问题；完成→查看结果。取消必须二次确认。
技术编号、原始状态、token 数、决策日志全部收进最后的“技术详情”，正常阅读不用管。

## 2. 请求流程（10.0）

```
用户消息
  │
  ├─ agent/pre-step
  │    ├─ 审批/寒暄/讨论 → 不建计划
  │    ├─ 已有活计划 → 只吸收补充，不重复拆
  │    └─ 规则判难易 → 复杂才建计划
  │
  ├─ dsh_workplan_plan
  │    ├─ 模型一次粗排：3-6 个 package（不是最细步骤）
  │    ├─ 写 Context Pack（共享上下文）
  │    └─ 存 v11 计划 + 索引 + 会话当前计划
  │
  ├─ dsh_workplan_run
  │    ├─ 对每个 ready package：扇出判定器算账
  │    │    ├─ 不划算 → 当叶子跑
  │    │    └─ 划算 → JIT 模型展开 2-6 条 lane + 1 个 merge
  │    ├─ DAG 调度：容量自适应、关键路径优先、并发派活
  │    ├─ 子代理交 JSON（nonce 绑定）→ 机器核验 → 可选独立评审
  │    ├─ 失败：只重试/升档该节点；成功节点冻结
  │    └─ 全部 lane 完成 → 确定性归并（覆盖矩阵/产物/一致性）
  │
  └─ 终检：全部节点 done 才算 done
```

## 3. 新引擎模块

| 模块 | 职责 |
|---|---|
| `src/v10/types.ts` | v11 类型、默认预算、扇出配置 |
| `src/v10/graph.ts` | 拓扑、就绪、关键路径、展开校验 |
| `src/v10/plan.ts` | 建计划、状态机、展开、恢复 |
| `src/v10/ledger.ts` | 三层预算、预留/结算、估算 |
| `src/v10/fanout.ts` | 扇出判定（加速比/失败隔离/预算） |
| `src/v10/planner.ts` | 规划提示词、JSON 解析、JIT 车道解析 |
| `src/v10/expansion.ts` | 判定 + 模型展开 + 失败回退 |
| `src/v10/merge.ts` | 覆盖矩阵、产物、跨车道一致性 |
| `src/v10/scheduler.ts` | DAG 调度、并发、重试、归并 |
| `src/v10/evidence.ts` | nonce 交卷协议、任务书 |
| `src/v10/verify.ts` | 文件/字节/指纹/验收/只读核验 |
| `src/v10/executor.ts` | 子代理派活、超时/取消、outputSchema 回退 |
| `src/v10/judge.ts` | 独立评审 |
| `src/v10/model.ts` | 档位映射、流式模型调用 |
| `src/v10/capabilities.ts` | 宿主能力探测与回退 |
| `src/v10/config.ts` | 配置归一 |
| `src/v10/store.ts` | v11 持久化、旧档导入 |
| `src/v10/migration.ts` | 9.1.0 → 10.0 迁移 |
| `src/v10/service.ts` | 服务编排、自动触发、控制 |
| `src/v10/tools.ts` | 6 个工具 |
| `src/v10/host.ts` | 插件入口 |
| `src/v10/legacy-ui.ts` | 旧看板兼容数据形状（v9 路由仍保留） |

## 4. 质量门

1. 交卷必须是 JSON，必须带 nonce；
2. 每条验收必须 pass + 非空证据；
3. 每个产物必须存在/非空/字节/指纹一致；
4. 只读节点不许声明文件产物，宿主支持时做未声明写入审计；
5. 归并必须有覆盖矩阵；有缺口就 blocked；
6. 只有全部节点 done 才 done；`skipped/waiting/blocked` 都不算。

## 5. 验证

```bash
cd /Users/open/Documents/Stocks/dsh-workplan
npm run check        # 类型 + 分层
npm test             # 构建 + 305 个兼容回归 + 62 个 v10 测试
npm run test:v10     # 只跑 10.0 新引擎测试
```

## 6. 生效步骤

```bash
cd /Users/open/Documents/Stocks/dsh-workplan
npm run build
```

然后在 DSH 里**手动重启**（关闭并重新打开 DSH / 重新加载插件），重启完成后告诉代理“重启完成”，代理会做运行态冒烟。

## 7. 回滚

- 旧版本归档在 `~/.dsh/workplan/archived-versions/`；
- 如需回滚：把 `src/host.ts` 恢复为 9.1.0 入口、`npm run build`、重启；
- 10.0 的计划在 `~/.dsh/workplan/v11/`，不会覆盖 9.1.0 的 `v10/` 数据。
