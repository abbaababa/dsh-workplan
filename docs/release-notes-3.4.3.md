# dsh-workplan v3.4.3

发布日期：2026-11-29  
Git Tag：`v3.4.3`  
npm：`dsh-workplan@3.4.3`

## 插件简介（原简介 + 最新能力汇总）

**DSH Workplan** 是一款面向复杂多步骤任务的**工作流编排与可视化执行面板**插件：在开始动手前自动生成清晰的分步计划，按步推进并在每一步完成后自动验收、防漏项；**3.4.x 起进一步升级为默认极简省 Token 的头部/工作器协同架构，并在 3.4.3 全面重构任务进度界面的折叠交互与手机 / MacBook 自适应排版**：每一步内的具体工作项默认折叠，点触大热区即可展开/收起，手机端与 MacBook 大屏都能一眼看清进度、结果与待处理事项。

- **English Summary**: Workflow planning and step-by-step execution board for DSH with built-in stage verification, default token-saving Head + Worker delegation, collapsible concrete work items (collapsed by default), and responsive layouts tailored for both mobile phones and MacBook screens.

## v3.4.3 核心改进

1. **每步具体工作项默认折叠 + 一键展开/收起**
   - 每个阶段卡片（`StageCard`）内的每条具体工作均采用独立可折叠行（`SubtaskRow` + `Collapse`），**默认全部折叠**，只保留序号、工作摘要与状态，避免长列表刷屏。
   - 保留 `44px+` 触控安全热区，手机端单手好点、MacBook 鼠标/触控板点击精准；当某一步包含 `>= 2` 项具体工作时，支持「展开本步全部工作 / 收起本步全部工作」一键切换。
2. **手机与 MacBook 双端自适应排版升级**
   - 引入容器查询（`@container dsh-wp`）与最高 `1080px` 居中阅读栏，会话列表切换为清晰的单列布局（`.dsh-wp-sessions`）。
   - 优化 `SessionCard` 双行头部与 `PlanViz` 全宽进度条、窄屏双行步骤条（`PlanStepRow`）、阶段摘要提示块（`.dsh-wp-stage-brief`）及子任务详情卡片（`.dsh-wp-subtask-callout`），无论手机竖屏还是 MacBook 分屏都能顺畅阅读。
3. **高质量交付与极简省 Token 执行机制（延续并巩固 3.4.x 架构）**
   - **高质量**：阶段验收、失败重试与防早退看门狗闭环保障每一步可追溯、不跳步、不遗漏。
   - **更省 Token**：默认折叠详单减少界面与上下文噪音，配合只传关键摘要的精简回报契约，显著降低多轮交互与长任务的上下文开销。

## 发布前验证摘要

- 类型检查与构建：`npm run check && npm run build` 全部通过（0 错误）。
- 完整测试套件：`npm test` 运行 1619 项测试（1616 通过，0 失败，0 取消，3 todo）。
- 打包制品：`dsh-workplan-3.4.3.tgz`（由 GitHub Actions `release.yml` 自动打包上传并与 npm Provenance 一并发布）。
