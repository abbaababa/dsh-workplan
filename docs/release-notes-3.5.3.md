# dsh-workplan v3.5.3

> 说一句话，它自动拆成清晰步骤、派给多个部门 AI 分头做完，逐项验真并留证据；侧栏实时看谁在做、做到哪、卡在哪里，简单活极致省钱，超难任务自动放行最强档。
>
> Say one sentence: it splits work into clear steps, dispatches real department AIs, verifies every result with evidence, and tracks live progress — ultra-lean on simple work, auto-unlocking Max planning on ultra-hard tasks.

## 这一版带来了什么（3.5.3）

1. **三阶智能规划档位（省钱不降智）**：
   - **简单小活**：直接走 0 Token 确定性快路径或 `low` 档；
   - **普通复杂任务**：规划器封顶家族中等高质档（非 `qwen` 为 `high`、`qwen` 为 `medium`），不再因为界面选了 Max 就空烧十几分钟；
   - **超难架构 / 跨多部门 / 深度研报**：自动放行规划器最高档（非 `qwen` `max` / `qwen` `xhigh`，尊重用户更低的选档上限），确保顶层拆解够深够准；并修复显式环境变量 `DSH_WORKPLAN_PLANNER_REASONING_EFFORT` 在 `balanced` 模式下的优先级。
2. **实质验收与省 Token 闭环加固**：
   - 拦截空洞验收（如只写“ok/通过”）、标的跑题（6 位代码或明确路径未覆盖）与 0 字节/占位/坏 JSON 假产物，同时豁免历史旧夹具；
   - `Triplet` 消歧微补丁强制压到 `low` 档、历史教训跨项目严格隔离、已自动开跑时跳过多余的中间空转唤醒，省下大量重复 Token。
3. **实机面板执行效果图上线**：
   - 新增「任务进度」概览与分组卡片实机截图，直观呈现总体计数、状态环、进行中/已结束卡点位置与默认折叠交互。

## 实机执行效果图

![任务进度概览面板](https://raw.githubusercontent.com/abbaababa/dsh-workplan/main/docs/screenshots/task-progress-overview.png)

![进行中与已结束分组进度卡片](https://raw.githubusercontent.com/abbaababa/dsh-workplan/main/docs/screenshots/task-progress-cards.png)

## 一分钟安装

```bash
dsh plugin --profile web add dsh-workplan@3.5.3
```

## 三个官方入口

- GitHub 发行版：<https://github.com/abbaababa/dsh-workplan/releases/tag/v3.5.3>
- npm 包主页：<https://www.npmjs.com/package/dsh-workplan/v/3.5.3>
- 官方索引源仓库：<https://github.com/awesome-dsh-plugin/awesome-dsh-plugin>
