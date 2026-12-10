# 9.0.0 旧测试（归档，不再运行）

这里的 11 个测试文件是 9.0.0 的测试套件，原样保留用于追溯，**不参与 `npm test`**（脚本只跑 `tests/v91-*.test.mjs`）。

为什么不直接复用：

- 它们导入的模块已被 9.1.0 收敛或替换：`adapt/{capability,catalog,complete,protocol,registry,resolve,runner}.js` 合并为 `adapt/{llm,json}.js`。
- 它们断言的协议已被有意替换：JSON 证据块 → 带暗号的逐行证据块；`skipped` 算完成 → 只有 `done` 算完成；`setPlanState` 直接赋值 → 显式状态迁移表。
- 它们固化的是 9.0.0 内部形状（例如 `EVIDENCE_START = '<!-- WORKPLAN_EVIDENCE:START -->'`），继续让它们"通过"会等于把旧缺陷锁回去。

9.1.0 的新套件与覆盖关系：

| 旧文件（项数） | 新套件 |
|---|---|
| v9-core（10） | v91-core |
| v9-plan（21） | v91-plan |
| v9-exec（13） | v91-exec |
| v9-auto（16） | v91-service |
| v9-host（11） | v91-host |
| v9-intent（6） | v91-core / v91-service |
| v9-subagent（6） | v91-exec |
| v9-adapt（16） | v91-llm |
| v9-client / v9-client-render（13） | v91-client |
| v9-store（含在 v9-exec） | v91-store |

新套件共 113 项，全部通过；并且新增了旧套件没有的：状态机穷举、来源过滤（goal/agent-message/runtime-context）、`message.id` 去重、暗号防伪、并发预算预留、取消贯穿、重启恢复、先问再做（模型生成问题）。