# Changelog

## 11.5.0 — 2026-12-13

### 六大底层机制通用加固重写（彻底根治假完成、崩溃放行与双份叠装损坏）

1. **全链路 429 / 网络波动「原地热唤醒收尾」（`scheduler.ts`）**：
   - 普通叶节点（`runLeaf`）与归并补齐通道（`runMergeRepairPass`）遇到 `429` 或瞬时波动中断且子会话可续跑时，AIMD 降速退避后直接通过 `continueChild`（DSH `subagents.sendMessage`）**唤醒同一个子会话**复用 KV Cache 完成自检与交卷，既省 Token 又让 DSH 官方状态从 `⊖` 转为绿勾 `✓`。
   - 彻底封堵 `runMergeRepairPass` 无视子代理崩溃直接看盘判 `done` 的漏洞：遇到 `fatal`、未恢复异常或非 `completed` 收尾一律判为失败。
2. **DAG 终端车道装配 ＋ HTML 章节重叠去重护栏 ＋ 损坏自检（`assemble.ts` / `scheduler.ts`）**：
   - 自动识别包内已被下游车道消费（`dependsOn` / `inputs`）的中间切片，归并时**只装配终端车道**；同时对 HTML 片段注入进行 `<h1>–<h3>` 标题与正文重叠检测（`>= 60%` 跳过），彻底消除双份重复内容。
   - 新增 0-Token `detectDeliverableCorruption`，直接拦截多 `<html>` 外壳、多组重复主标题 HTML 与损坏 JSON。
3. **跨车道语义事实精化包容 ＋ 冲突可修补（`merge.ts` / `scheduler.ts`）**：
   - 支持跨车道词元前缀/子串精化等价（如 `"002555"` $\subset$ `"002555 三七互娱"`、`"2026-12-11"` $\subset$ `"2026-12-11 收盘"`），避免误报 `M4` 死锁；真实数值/日期/实体冲突则送入归并修补通道仲裁统一后进入终审。
4. **严格单调自动对账契约（`service.ts` / `types.ts`）**：
   - 区分主对话真实写/改文件与仅 `present` 展示：曾出现 `blocked` / `verify=false` 的计划，仅当主对话在失败后**真正覆写并产出健康无损文件**才允许自动结项，并同步刷新节点 `verify.passed` 与 `report.status`，彻底消灭状态精神分裂。
5. **车道改名防重名同步验收路径（`plan.ts`）**：
   - `materializeLanes` 对自动补名或 `dedupeLaneDeliverable` 改名后的车道，同步把对应 `acceptance[].check.path` 切换到真实新路径。
6. **版本统一升级至 `11.5.0`**（保留现有浏览器看板界面不动）。

## 11.4.0 — 2026-12-13

### 五大通用革新重写（彻底根治终稿遗漏、抢跑串联与旧文件串味）

1. **数据流自动拓扑编译器（`plan.ts` / `planner.ts`）**：
   - 自动解析工作包与车道之间的读写（RAW）路径依赖，补齐 `dependsOn` 与 `dependsOnLanes`，把孤立上游成果自动连线给最终汇节点；彻底根治大模型漏填 `dependsOn` 导致的终稿节点抢跑。
   - 自动汇总并行车道 `covers` 回父工作包，消除无意义纯文本空检查堆到终稿包上。
2. **物理隔离沙盒 ＋ DSH 原生 `tools.guard` 单调防偷看门禁（`plan.ts` / `service.ts` / `host.ts` / `verify.ts`）**：
   - 当用户要求“完全从零开始 / 不参考历史旧文件”时，自动开启 `freshStart` 隔离模式：中间过程产物原子迁入 `.workplan-runs/<planId>/`，保留最终对外交付物在原期望路径与用户显式点名的输入文件。
   - 通过 DSH `0.3.0-rc.1` `ctx.tools.guard` 注册单调门禁拦截子代理偷读、遍历或 shell 扫描历史旧文件；核验器同步校验目标交付物新鲜修改时间（`mtimeMs`）。
3. **全链路新鲜成果指纹账本（`manifest.ts` / `types.ts` / `scheduler.ts` / `service.ts`）**：
   - 节点完工时 0 Token 从磁盘产物提取结构化 `ArtifactManifest`（覆盖 HTML 章节与指标、JSON 顶层键/条数/日期、CSV 数据行、Markdown 章节、代码导出符号与导入依赖等，100% 领域无关）。
   - 自动将本轮上游新鲜成果清单精准注入下游子任务简报与最终审稿器，避免盲找、误读或遗漏。
4. **分层整篇抽样 ＋ 跨产物信息守恒终审 ＋ 原地热补齐（`manifest.ts` / `judge.ts` / `scheduler.ts`）**：
   - 废除“只读头尾 1,650 字”的盲区截取：通过归一化模板去重与信息熵加权按整篇结构分层抽取（6,000 字预算），确保长文档中后段、代码模块与最新日期事件全部可见。
   - 最终交付汇节点强制经跨产物信息守恒审稿器核对防遗漏与数值/契约一致性，至多 2 轮复用 KV Cache 原地热返修补齐。
5. **验收防误杀与 0-Token 智能合并完善（`verify.ts` / `assemble.ts` / `scheduler.ts`）**：
   - 自动用磁盘实测字节数修正子代理手填偏差，取消误杀；`writeAssembled` 在需要 `sources` / `as_of` 时自动确定性补全元数据；修复 `runMergeRepairPass` 成功提示残留失败前缀的问题。

## 11.3.0 — 2026-12-13

### 七大革新重构（全面根治真实执行缺陷与僵尸状态）

1. **DSH `0.3.0-rc.1` 原生生命周期闭环对账（`service.ts` / `host.ts` / `host-types.ts`）**：
   - 订阅 `tools/result`（识别主代理 `present` 及文件写入交付）、`agent/turn-stopping`（回合收尾自动与硬盘产物及验收核对结项）、`agent/disposed`（会话退出即时释放后台执行态）。
   - 加载与列表查询自动修正无活跃执行器的幽灵 `running` 状态，接口实时附带 `sessionOnline` / `runningLive` / `reconciledByHost`。
   - 新增 `archive` 与 `cleanup_stale` 动作，离线计划也可随时归档清理。
2. **睁眼实证审稿器（`judge.ts`）**：
   - 评审前安全读取 `deliverable` 与 `artifacts` 文件，针对 HTML / JSON / CSV / Markdown 提取高密度结构化骨架与首尾摘录（总量控在 4,500 字内），彻底根治“看不见成品内容导致误判”及后续连锁返修废损。
3. **通用跨格式 0-Token 装订机 & 归并返修缺口真清除（`assemble.ts` / `scheduler.ts`）**：
   - 当目标为 `.json` 而车道产出 `.csv`/`.tsv`/`.md` 时，内置 RFC-4180 级表格解析与结构化转码器确定性生成合法 `.json`，零 Token 消耗。
   - 修复 `runMergeRepairPass` 未将 `assembled.gaps` 纳入可清除列表的致命死锁，并增加 `.json` 终稿语法直检。
4. **单调增量水位记账 + 双轨弹性预算 + 0-Token 归并永久免检（`executor.ts` / `ledger.ts` / `plan.ts` / `scheduler.ts`）**：
   - 子会话热续跑 `continueChild` 通过 `billedWatermarkByChild` 严格仅扣新增增量，彻底消除 Token 重复累加。
   - `cacheReadTokens` 计费权重调整为 `0.02x`；计划预算按真实可执行节点规模自适应伸缩；`merge` 节点预估为 `0` 且在调度时永不被预算或 `maxRequests` 截停。
5. **起飞前同步安检 + 重拆记忆传承 + 工作区防闲逛罗盘（`service.ts` / `evidence.ts`）**：
   - `control(action="budget")` 校验安全下限并支持 `autoResume`；`control(action="resume")` 同步预检预算并返回准确建议额度；`control(action="replan")` 完整继承已确认口径，绝不二次弹窗重问。
   - 共享上下文与子任务简报注入轻量目录侦察与防闲逛纪律，抑制轻量/免费模型无效绕圈。
6. **全链路统一真实进度（`plan.ts` / `store.ts` / `service.ts` / `scheduler.ts` / `client.ts`）**：
   - 新增 `actionableNodes` 与 `planProgress` 统一口径（小任务 + 归并节点），消除“3/3（100%）却显示已暂停”。
7. **网页看板精准增强（`client.ts`）**：
   - 保留原有暖色可爱风与素雅双主题，新增「进行中」与「已停滞 / 历史未完成」离线折叠分组、组内「一键清理」、离线卡「归档收走」主按钮、对账结项提示及预算「调高额度并继续」一键操作。

## 11.2.0 — 2026-12-13

### 六大核心创新重写

1. **下属主动报到交卷 + 当场原地热返修（`dsh_workplan_report`）**：
   - 子任务完成后主动调用 `dsh_workplan_report(action="done", ...)` 向插件正式报到；
   - 插件在工具内当场执行机器核验，发现缺口直接原地退回，利用热上下文（KV Cache 命中）当场补齐再交卷，避免冷启动重跑，大幅省 token。
   - 保留 `dsh_workplan_subtask` 兼容别名（在支持工具裁剪的宿主中自动对子代理隐藏）。
2. **动态工具面瘦身（`restrictChildTools`）**：
   - 在 `agent/created` 与执行前通过 DSH 原生 `tools.restrict` 剥离 5 个主计划工具与 `send_message` / `wait_agent` / `subagent` / `workflow` / `goal` / `schedule` 等 30+ 无关工具；
   - 只读节点额外剥离 `write` / `edit` / `apply_patch`，单步减少约 70% 工具定义 token。
3. **零空转同步等待 + 成品总账单一次交付（`dsh_workplan_run`）**：
   - 主代理调用 `dsh_workplan_run(mode="wait")` 时，若先弹出问答卡，答完并在同一次工具调用内跑完全部节点再一次性返回结构化成品总账单（`deliverables` + 真实用量）；
   - 并发 `wait` 请求复用在途执行 Promise，彻底杜绝主代理循环空转与收尾限流断尾。
4. **自适应细化拆解与并行车道自愈（`planner.ts` / `plan.ts`）**：
   - 静态 `PLANNER_PROMPT` 置顶以命中 KV Cache；
   - 车道缺失 `deliverable` 或 `acceptance` 时自动推导补全，不再静默丢弃并行车道；修复超过 8 条车道时全盘丢弃的缺陷；自动清理无车道时的幽灵步骤。
5. **语义级精准定档 + AIMD 拥堵控制器（`effort.ts` / `scheduler.ts`）**：
   - 废除易误伤“交易日/股票分析”的关键词正则，只对真正不可逆破坏/核心改动抬升风险下限；
   - 将 `429` 限流/网络故障与内容质量缺口彻底分离：遇限流乘性降并发 + 指数退避，绝不误扣质量返修次数、绝不误升推理档。
6. **全链路真实 Token 账本与严格 TypeScript 架构（`executor.ts` / `ledger.ts` / `store.ts`）**：
   - 直接从 DSH 子会话事件流提取真实四口袋 token 与步数；`cacheReadTokens` 按 `0.1x` 计入计费预算；
   - 双兼容 DSH `0.2.3-alpha.4` 扁平 `startActivation` 与新版嵌套入参；无 `as never` 强制类型逃逸；原子写入带单调序号防并发竞态。

### 兼容性

- `SCHEMA_VERSION` 保持 `11`，`/dsh-workplan/v11/plans`、`/control`、`/artifact` 路由及前端看板完全兼容。
