# Changelog

## 12.2.0 — 2026-12-16

### 批次 6 智能经济与参谋制落码（按用户 2026-12-15 第四次修订方案的 ⑥⑦⑧ 项实施）

1. **⑥1 微小动作小额预留**：`usd-budget.ts` 预检预留按操作阶段分级——终审/热续跑等微小动作无实测画像时改用小额探针预留（不再按整箱预留吓退预算）；有真实用量画像时按历史峰值×1.25 收缩预留，且只收缩不放大（峰值超过整箱时封顶为整箱）。
2. **⑥2 档位映射可见**：`effort.ts` 请档高于模型实际支持档位、被就近降档映射时，写入 `EffectiveEffortDecision.mappedFrom`（原始请档）与 `mappedNote`（用户看得懂的映射说明），映射不再无声发生；模型直接支持时两字段留空。
3. **⑥3 免费副手默认关**：限流自动换用备用免费模型的授权开关 `allowFreeBackupSwitch` 默认值回落为 `false`（12.1.0 曾默认 `true`），须用户明确授权后才自动切换，切换仍写入 `modelSwitchLog`。
4. **⑦1 增量终审指纹复用**：断言终审为成品文件记录 sha256 指纹封条（`auditFileFingerprints`），恢复/重审路径先比对封条（`auditFingerprintsUnchanged`），封条未动且历史结论可用时不拆箱重验；两条终审返回路径均携带 `auditFingerprints`。
5. **⑦3 证据摘要确定性排序**：`evidence.ts` 主张摘要按 id 稳定排序（localeCompare 'en'）后截取，同一账本无论写入顺序摘要逐字节一致，提升提示词缓存命中。
6. **⑧2 双采样合议批循环**：交付单元终审 depth 0 自动做第二次独立采样，`reconcileDualSamples` 合议——结论分歧与单向缺口记入分歧清单、缺口按 issue 去重取并集；分歧计入统计并在摘要尾部向用户说明，分歧未消不放行。
7. **⑧3 证据锚定降级**：终审裁定为 unsupported/wrong 却给不出依据出处时，自动降级为存疑（unclear）并注明理由，硬门禁不因格式缺失被绕过；`parseAssertionAudit` 返回 stats（审了多少/通过多少/有出处的多少）供账单累计。
8. **⑧4 质量账单**：跨重试累计终审统计，`criticReport.qualityBill` 给出断言通过率、证据锚定率、评审团分歧数与复算一致率（复算可用时）；completed 事件向用户透出「质量账单」一句话摘要。
9. **⑧1 参谋建议书**：双采样分歧条目整理为 `CriticReport.reviewerAdvice`，注入定向修补指令（`buildHotRepairPrompt` 第二参），标注「仅供参考，最终如何修补由你决定」——只递条子不夺帅印；无分歧时不出现该段。
10. **测试**：新增 `tests/v12-batch6-smart-economy.test.mjs` 19 条全夹具测试（预留三态与画像收缩、映射可见两态、默认关、指纹不变性、摘要确定性、参谋建议书注入、合议三案、锚定降级、账单三率与事件透出、故障恢复指纹链路）；全量回归 `npm test` **114/114 通过、0 跳过**，未发起任何外部付费模型调用。

## 12.1.0 — 2026-12-15

### 批次 0～5 重写推进（按用户 2026-12-15 同意的第四次修订方案实施）

1. **地基（批次1）**：计划隔离开关+版本来源头、只追加事件与 sha256 哈希链（不再截断 40 条）、证据账本、用户模型/档位上限（主规划/终审用用户档位，子任务上限内自适应并记录理由/是否≤上限）、影子美元账；全部能力带开关可回退。
2. **默认策略按用户决定更新**：`planIsolation` 默认改为 `isolated`（计划专用目录工作，完成后经防覆盖发布回用户目录；已有不同内容文件则报冲突不覆盖）；`allowFreeBackupSwitch` 默认 `true`（免费模型限流自动切备用免费模型，写入 `modelSwitchLog` 含前后模型与授权来源）；修复返修/续跑/切模型后定档未带上限、防覆盖函数未接入真实交付、影子账舍入 1e-6 差、模型保留为自证常量等问题。
3. **验证层（批次2）**：新增 `src/verify/evidence.ts` 证据账本与跨源一致性层（未核数字/冲突/缺证据/引用不存在证据拦下，不采信自报已核）；新增 `src/verify/assertions.ts` 断言级语义终审（全文断言索引+原文抽样，不截断长文尾部；缺审断言记为缺口；三态 semantic_audited/structure_only/unverified）；终审三态写入 criticReport、事件、交付摘要与看板。
4. **成本与上下文（批次3）**：新增 `src/economy/pricing.ts` 价格函数（未命中输入/缓存读/缓存写/输出/长上下文阶梯/平台费/按请求/工具/媒体费；未知单价保守上界 estimated）；新增 `src/economy/usd-budget.ts` 美元硬上限（新计划默认 US$2.00/复杂任务，操作边界预检+最坏情况预留，80% 提醒，到限暂停；未知价不让上限失效）；超预算不再自动判完成（改为 paused_budget + 未验证）；新增 `src/runtime/catalog.ts` 模型目录/能力指纹捕获（不可用不编造）；新增 `src/verify/context.ts` 稳定前缀+长需求引用式上下文（`requirements.md`+指纹+索引，记录缓存影响）；`dsh_workplan_run` 输出 `budgetSummary`/`pausedReason`。
5. **理解与征询/迁移（批次4）**：新增 `src/cognitive/understanding.ts` 与规划前主动探询（先问再规划、清晰任务不打扰并留理由与默认假设、非法判定不冒充、zero_interrupt 跳过）；新增 `src/runtime/migrate.ts` 旧计划迁移器（兼容层、不丢字段、不编造、幂等）与备份-迁移-双读-回滚演练；看板显示终审三态、模型/档位/美元上限；清理“100%核验通过”“缓存省下”“0 额度终审”等误导文案。用户后续授权智能路由/角色模型切换，新增 `foundation.smartRoutingAuthorized`（默认 true，仍需 sidekick 配置有效目录模型才生效）。
6. **清理（批次5）**：删除引用已不存在的 v1.x～v9 旧源码路径、且无任何引用的历史一次性排查/回放脚本（19 个）与旧夹具；保留构建、检查、预览、发布校验脚本以及本重写新增的可复现证据脚本；补齐中英文 README 与设置默认值/已知限制说明。
7. **验证**：本机 DSH `0.3.0-rc.2` 与隔离安装的 `0.3.0-rc.1` 下 `npm run check` 退出码 0、`npm test` **87/87 通过、0 跳过**（含并发隔离、智能路由授权门、美元主预算与运行中实时预算监控、分批断言终审测试）；旧计划迁移/回滚演练 3 个真实历史计划复制件全部通过。测试均未发起外部付费模型调用。
8. **诚实限制**：真实会话重放只执行了会话一：四步完成并产出 HTML/MD，终审前曾因旧 token 预算暂停（随后已把 token 改为美元主预算下的提醒并续跑）；续跑后分批断言终审真实发现了 4 条无可靠来源的断言缺口，计划按规则停在 blocked，**未通过**（真实模型费用为估算、不是账单）；会话二/三未执行；§9.6 部分回归项仍为部分或未实现（RT-04/06/08 部分、RT-09 按用户确认为本地证据、RT-10 真实对照未做）；主会话（根代理）用量不计入插件美元上限；跨家族独立审计未实现。
9. **真实重放后的预算与终审修复（2026-12-15 追加）**：① 有美元上限时，旧 token 预算仅提醒、不再单独暂停（token 不计缓存读取，和真实花费口径不一致）；无美元上限的旧计划保持 token 硬闸门（CE-04 兼容测试同步更新）。② 子步骤运行中每约 15 秒实时轮询已用花费，超美元上限即中断并将子步骤回退 pending（新增测试）。⑬ 子步骤静态提示与终审缺口修补指令新增“证据纪律”：claims 只能引用真实存在且已列出的 evidence id，无证据的推测/假设/传闻写入 gaps，严禁编造或引用不存在的证据编号（真实重放中修补后多次因此被自身验收拦下）。③ 断言级终审改为每批 15 条、`max_tokens=6144` 分批审阅并合并结果，修复真实重放中 413 条断言单次输出被截断导致“终审返回无法解析”的问题；新增分批测试。④ 修复终审期间调用用量被旧计划快照覆盖丢失的问题（终审用量现在能正确入账）。⑤ 终审未通过时交付单元保持 done，重试只重跑终审，不重复花费重做整个交付步骤；终审返回无法解析时不再把交付单元打回 blocked。⑥ 子步骤提示新增自动验收清单与反空转纪律（写完后立即交卷、不要重复自检/润色超过 3 次、优先复用上游证据）；根代理在计划暂停/受阻时的工具结果新增 `stopInstruction`，提醒其停止并等待用户，不要绕过插件自行继续。⑦ 断言抽取不再把纯日期/编号当作关键数字断言（真实成品断言索引从 413 条降到 278 条）。⑧ 终审未通过后按“继续/恢复”时，只把交付步骤重新派发并附带终审缺口做定向修补（不重做 U1～U3）；若交付步骤自身验收失败，其失败原因也会加入下次修补指令。真实重放实测：第一轮修补后终审首审 15/363 条发现 3 个新问题；第二轮修补因报告引用不存在的证据编号未过自身验收，计划停在 blocked。⑨ 真实三场重放又发现：HTML 成品的 CSS/脚本被当断言抽出（1285 条、82 批）；已改为先清洗 HTML 为读者可见文本再抽断言（1285→638 条），并对单个返回非 JSON 的批次自动拆半重试一次，避免整次终审被一个坏返回卡死；相关测试通过（87/87）。⑩ 规划提示新增：任务涉及事实核查/来源核验/验收/独立复核时必须安排 role="verify" 的独立核对步骤（不作为最终成品；启用副手时自动用核对模型）；已用同一小任务做 RT-10 同任务 A/B（副手关 vs 开）：A/B 均 blocked，B 实际将 collect 与 verify 路由到 muse 免费模型，但成本略高、质量无提升证据。⑪ 真实重放发现终审裁判不知道系统当前日期（会话二把 2026-12-15 当成“未来 2026-05-07 尚未到”而报假缺口）；断言终审提示已注入系统当前日期（Asia/Shanghai）并明确“不要用训练截止日期判断是否已发生”，新增测试（87/87）。

## 12.0.0 — 2026-12-14

### 全量架构重写（Cognitive Exoskeleton · 全面对齐 DeepSeek Harness 0.3.0-rc.1）

1. **完整适配 DSH `0.3.0-rc.1` 原生工具与流式接口契约**：
   - 修复所有注册工具声明 `output: { schema, render }` 与标准 JSON Schema 参数结构；
   - 新增 `llm-adapter.ts` 对接官方 `ctx.llm.stream()` 与用量计数；
   - 修复 `tools.guard`（放行返回 `undefined`、拒绝返回 `{ reason }`）、`tools.getAll()` 与安全的子代理 `tools.restrict`；
   - 统一通过 `ctx.get(...)` 解析可选服务，`startActivation` 规范传入 `ContentBlock[]` 与有效 `AbortSignal`；
   - `dsh_workplan_report` 接卷后原生触发 `exec.concludeTurn()`，且在热续跑前释放保存的 `concludeDisposer`。
2. **全新 6 层严格架构（`core` → `economy` → `verify` → `cognitive` → `runtime` → `service`）**：
   - 彻底根治首轮鉴权失败留存坏草稿、澄清回答丢失、正则误剥工具权限、`chars` 将 `min=6000` 错编为 `max=6000`、HTML 槽位硬编码错配以及终审跳过真实交付物的全部历史缺陷。
3. **全新 v12 存储、接口与 100% 大白话看板**：
   - 独立落盘 `~/.dsh/workplan/v12/` 与 `/dsh-workplan/v12/*` 路由，保留 `v11/` 历史记录不动；
   - 默认 80 万额度安全刹车闸门 ＋ 可选「副手模型」开关 ＋ 零技术黑话前端体验。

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
