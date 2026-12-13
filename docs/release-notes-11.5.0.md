# dsh-workplan v11.5.0 (Cumulative 11.1.0 → 11.5.0)

> **中文简介（61字）**：自动把复杂任务拆成小步骤并行干，按难易省钱省Token；遇限流原地续跑不重来，自动验真防遗漏重复，小白也能稳拿高质量成品。
>
> **English Summary (77 chars)**: Splits big tasks in parallel, saves tokens, resumes limits, verifies outputs.

---

## 核心升级亮点（通俗版 · v11.1.0 → v11.5.0）

- **11.5.0 — 不丢工、不假装完成、不双份叠装**：
  - 遇到 `429` 限流或短暂网络波动时，通过 `continueChild` **原地热唤醒同一个子会话**继续收尾（并从子会话 `turn/end` 还原真实报错码 `readChildLastTurnError`），复用已有上下文既省 Token，又让子代理以正常完结收尾，彻底消灭 `⊖` 假完成孤儿；
  - 新增 **DAG 终端车道自动识别**与 **HTML 标题/正文重叠去重护栏**、0-Token `detectDeliverableCorruption` 验损器，严防多套页面结构重复叠装；
  - 跨车道支持**语义精化等价**（如 `"002555"` 与 `"002555 三七互娱"` 不误报死锁），真实冲突可进归并修补通道统一后过终审；
  - **严格单调自动对账契约**：阻断后只有真正重新覆写并通过健康验损与全部验收的交付物才允许结项。
- **11.4.0 — 数据流防抢跑与从零隔离防串味**：
  - 自动编译读写路径依赖关系，防止终稿抢跑；支持“从零开始”物理隔离沙盒与 `tools.guard` 防偷看历史旧文件；全链路新鲜成果指纹账本 + 整篇分层抽样守恒终审，确保长报告不遗漏中后段细节。
- **11.3.0 — 睁眼实证审稿、0-Token 跨格式装订与 DSH 0.3.0-rc.1 闭环**：
  - 审稿前实读硬盘 HTML/JSON/CSV/Markdown 内容；`.csv`/`.tsv`/`.md` 零 Token 自动转码合并 `.json`；单调增量水位记账与真实子会话账本对齐。
- **11.2.0 — 主动交卷核验、工具面瘦身与按难易精准选档**：
  - 子任务主动调用 `dsh_workplan_report` 当场核验、热上下文补齐；按任务画像最小白名单裁剪无关工具；按每道子任务实际难度独立挑选推理档位，并用 AIMD 退避替代盲目升档。
- **11.1.0 — 先理解再自适应拆解**：
  - 放弃死板分段，先充分理解需求再按真实结构拆分为 `1–16` 个自适应工作包与并行车道，一次规划完成并由插件直接读盘机审。

## What's Improved (v11.1.0 → v11.5.0)

- **429 Hot-Resume & No False Done (11.5.0)**: Resumes interrupted child sessions in place via `continueChild` (recovering `turn/end` diagnostics via `readChildLastTurnError`), preserving KV cache and preventing orphan error completions from being marked done.
- **DAG Terminal-Sink Assembly & Corruption Guard (11.5.0)**: Skips consumed intermediate lanes, deduplicates overlapping HTML headings/sections, and validates outputs with `detectDeliverableCorruption`.
- **Subsumption Fact Check & Strict Reconciliation (11.5.0)**: Recognizes refinement equivalence (with token-boundary safety), routes real conflicts to repair + judge, and rejects host auto-reconciliation without verified post-failure rewrites.
- **Dataflow Compiler, Fresh-Start Sandbox & ArtifactManifest (11.4.0)**: Auto-wires RAW dependencies, isolates fresh-start runs via DSH `tools.guard`, and tracks structured manifests into stratified final review.
- **0-Token Cross-Format Assembly & DSH Lifecycle Sync (11.3.0 / 11.2.0 / 11.1.0)**: Adaptive 1–16 package planning, per-subtask reasoning effort selection, active `dsh_workplan_report` verification, dynamic tool slimming, and monotonic incremental token accounting.

## Verification

- `npm run check`: 27 files layer-checked (0 cycles/violations), `tsc --noEmit` 0 errors.
- `npm test`: **95 / 95** automated tests passing (including `I1`–`I8`).
