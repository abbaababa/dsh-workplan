# dsh-workplan

> **两个卖点，一句话：ISO/IEC 15408:2026 全套安全证据，5 条命令自己验；安装一条命令、零第三方运行时依赖。**

[![verify](https://github.com/abbaababa/dsh-workplan/actions/workflows/verify.yml/badge.svg)](https://github.com/abbaababa/dsh-workplan/actions/workflows/verify.yml)
[![version](https://img.shields.io/badge/version-3.5.5-blue.svg)](https://github.com/abbaababa/dsh-workplan/releases/tag/v3.5.5)

给 **DeepSeek Harness（DSH）** 加一段「先拆计划 → 真派部门子 Agent 去做 → 左侧栏实时看进度」的能力。不装 App、不改 DSH 源码、不换页面。

- 对话里先出【任务分解】：阶段、子任务、部门、验收标准，一样不缺
- 每轮最多 5 个部门负责人并行启动；负责人还会再派专家，整棵会话树同时活跃的子 Agent 受宿主 `maxActiveSubagents` 约束（默认 8）
- 左侧栏「任务进度」：谁在做、做到哪、哪件卡住了
- **最新核心能力（既稳又极省 Token）**：
  - **OpenRouter 全量免费模型适配与直执极省瘦身（3.5.5）**：全链路进程级 `llm/stream` 节流与 429 冷却自学习、Gemma-4 系统指令兼容合并、无工具免费模型自动直通、平衡 JSON 提取根治尾随字符报错、复杂度 × 输出窗自适应规划不降档；直执单会话紧凑子任务书实测再省 **~55% 输入** 且保持跨兄弟 100% 静态 KV 前缀一致
  - **弱模型测试时增智与推理缩放引擎（3.5.4）**：基于 Inference Scaling Laws、Best-of-N、RAT 读验交替、On-Policy 原地纠偏与会话内自适配实现插件级增智——平时首过 **0 额外消耗**，仅在校验器真实打回后 +1 升档，弱模型自动 KV 缓存 Best-of-2 单调择优，盘上损坏产物/空草稿先 1 轮定向自修并同计划实时防踩坑
  - **三阶智能规划档位（3.5.3）**：简单小活走 0 Token 快路径或 `low` 档，常规复杂任务封顶 `medium/high` 防烧钱卡死，**超难全链路/跨多部门/深度研报自动放行 `xhigh/max`**（同时尊重你更低的手选上限）
  - **Causal Order / Triplet + MACoT 协作引擎（3.5.0）**：零开销因果拓扑序自动归位消除返工重试，高风险三元组才发微补丁消歧；上游提炼 ≤240 字 MACoT 思维链胶囊替代 800 字长文并按需下调下游推理档位，兼顾极高交付质量与极限省钱
  - **极致省钱**：跨子任务共享前缀（KV 缓存命中率 90%+），默认免除多余建会话与无效预告回合、裁剪 71% 无用工具说明；简单只读提问直接回答不建子会话；三段预算与实花权重控预算，绝不误杀高缓存长任务
  - **防跑偏与默认折叠大白话面板**：关键要求写入系统底层锚点，触发自动压缩也不失忆；任务进度面板适配手机与 MacBook，每步具体工作默认折叠、支持一键全展/全收
  - **绝不白干、不傻等**：1 步优雅交卷宽限窗 + 事后成果自动打捞（干完 99% 绝不前功尽弃）；子任务一完成立刻主动唤醒主 Agent，告别盲目死等

**English (US) — plain-language guide:** [README.en.md](README.en.md)

## 实机执行效果预览

> 下图为 `dsh-workplan` 在 DSH Web 左侧「任务进度」面板中的实际运行效果：顶部一目了然汇总任务数、已做好/正在做/卡住数量与状态环，下方分组卡片清晰标出停在哪、卡在哪与完成率。

![任务进度概览面板](https://raw.githubusercontent.com/abbaababa/dsh-workplan/main/docs/screenshots/task-progress-overview.png)

![进行中与已结束分组进度卡片](https://raw.githubusercontent.com/abbaababa/dsh-workplan/main/docs/screenshots/task-progress-cards.png)

---

## 为什么敢拿 ISO/IEC 15408 当卖点，又不算吹牛

**CC（Common Criteria，ISO/IEC 15408）的规矩是三方分工：开发者交材料 → 独立实验室评测 → 国家机构发证。软件不能给自己发证。** 所以「本插件已通过 CC 认证」这句话，没有证书编号就是假的——这种话我们不说。

我们做的是能自己做的那一半：**按 2026 版（不是 2022 版）标准的结构，把材料真做出来、公开出来，任何人都能自己核对。**

| 我们公开的 | 对应标准 | 在哪儿 |
|---|---|---|
| 保护什么、防谁、边界在哪 | 安全目标（ST） | [docs/cc/SECURITY-TARGET.md](docs/cc/SECURITY-TARGET.md) |
| 攻击面、7 条威胁、对策、残留风险 | 脆弱性评定（AVA） | [docs/cc/AVA-VULNERABILITY-ANALYSIS.md](docs/cc/AVA-VULNERABILITY-ANALYSIS.md) |
| 逐类对照 + EAL1 就绪度 + 还缺什么 | 自评估 | [docs/cc/CC-2026-ASSESSMENT.md](docs/cc/CC-2026-ASSESSMENT.md) |
| 第三方组件、许可证、哈希 | 生命周期（ALC） | [docs/SBOM.md](docs/SBOM.md) |
| 漏洞怎么报、多久回、部署怎么配 | 安全策略 | [SECURITY.md](SECURITY.md) |
| 470 项自动化测试（2026-11-03 独立复检实测 470/470 全绿），一条命令复跑 | 测试（ATE） | `npm run verify` |

现状（2026-11-03 独立复检报告结论，33 条差距逐条复核）：**26 条已关闭（通过）；4 条经判定为「不适用或固有残留」且判定本身成立；1 条（发布包 sha256 数值）属发布期执行件，脚本已就绪、随发布公布**。无新发现的代码类缺口。**必须如实披露的固有残留**：`ATE_IND.1`（测试执行需认可实验室见证）与 `AVA_VAN.2+`（独立渗透评测）——按 CC 规则只能由认可实验室完成，本项目以「公开自评估」口径如实标注，任何宣传材料都不省略这条。

版本口径（两个头都有官方来源佐证）：证据包按 **ISO/IEC 15408:2026**（已列入 ISO 官方目录）的结构编写；现行国家认证体系（如德国 BSI）受理的版本仍为 **CC:2022**。所以我们说「**对齐 2026 结构、认证体系现行受理 CC:2022，公开全套自评证据 + 完整安装使用方法**」，不说「已通过 CC 认证」。

自己验，3 行，复制即用：

```bash
git clone https://github.com/abbaababa/dsh-workplan.git && cd dsh-workplan
npm ci && npm run verify                                  # 期望：tests 470 / pass 470 / fail 0
grep -RInE "child_process|execSync|eval\(|writeFileSync" src || echo "0 命中（预期）"
```

> 一句话记住：**有证书是第三方给的，有证据是自己挣的。**
>
> **自我更正记录**：v1.8.1 公开更正了 v1.8.0 里三处「文档写得比代码多」的地方（图表路由其实不鉴权、自测并未覆盖鉴权与截断分支、EAL1 矩阵把一个自相矛盾的组件判成就绪），详情见 [CHANGELOG](CHANGELOG.md) 与 [自评估 §6.1](docs/cc/CC-2026-ASSESSMENT.md)。

## 它到底做了什么（用大白话讲）

平时你给 AI 一个复杂任务，它经常「一边想一边做」，做到一半你才发现方向不对。

这个插件把节奏改成三拍：

1. **先排计划**：你发出任务后、AI 真正动手前，它先写一份计划——分几个阶段、每个阶段几件具体工作、每件工作交给哪个部门、怎么做、什么算做完、可能卡在哪。
2. **计划先给你看**：这份计划以「任务分解」的形式出现在对话里，包含每一步的依据与验收标准，而不是一句话糊过去。
3. **真的派人去做**：确认后，每一件具体工作交给一个**真实的 DSH 子 Agent** 去执行（每轮最多 5 个负责人同时启动；负责人再派专家，整棵树受宿主上限约束，默认 8），结果写回会话；你在左侧栏「任务进度」里随时能看到谁在做、做到哪、哪件卡住了。

计划不是装饰品：主 Agent 必须先派发、等到部门结果回来，才能继续往下答。

## 装之前你需要什么

| 要求 | 说明 |
|---|---|
| DeepSeek Harness | 官方 Web 版（`dsh web` / `--profile web` 跑的这套） |
| Node.js | **22 或更高**（`node -v` 自查） |
| 网络 | 安装时需要能访问 npm registry |

## 一键安装

```bash
dsh plugin --profile web add dsh-workplan@3.5.5
```

装完**重启一次 DSH Web**（或重新载入当前页面）让插件生效。

没有 `dsh` 命令的话，先确认它在 PATH 里；用 `npx` 起的 DSH 可以直接用完整路径调用同一个 `dsh`。

### 从源码安装（可选，想改代码时用）

```bash
git clone https://github.com/abbaababa/dsh-workplan.git
cd dsh-workplan
npm ci && npm run build
dsh plugin --profile web add "$(pwd)"
```

## 装好以后怎么用（小白版）

1. 打开 DSH Web，随便发一个**有实际目标**的任务，例如「帮我把这个目录的测试补到 80% 覆盖」。
2. 等一两秒，对话里会出现一块【任务分解】：阶段、子任务、部门、验收标准齐全。
3. 你只需要正常对话；主 Agent 会按规则派发计划，遇到要拍板的地方会问你。
4. 点左侧栏的**「任务进度」**，就能看到：

   - 顶部五个数字：**几个任务 / 分配了多少件工作 / 做好了 / 正在做 / 卡住了**；
   - 计划卡：分「进行中」「已结束」「已完成」三组，右上角是完成率。「已结束」= 这一轮已经停了（没有东西在跑）但计划还没做完，卡片会写清停在哪儿（旧版预算/超时历史、真实异常 / 还没开始），说一句「继续」即可接着推进；
   - 展开任意计划：每个阶段的进度、每件具体工作由哪个部门负责、当前状态。

5. 进度数字背后的每一行，都来自同一份任务状态——**不会再出现「显示 0 个正在做、但下面明明写着正在做」这种自相矛盾**（1.4.3 专门修的就是这个，见下文）。

纯打招呼、道谢、问「做到哪了」不会触发拆解，不会平白多出一堆子 Agent。

## 3.2.9 的五项上下文优化（先看边界，再看能力）

3.2.9 按“该拆子代理才拆、该在主上下文想清楚就别乱拆”的原则，给插件加了五层能力：

1. **执行通道判定**：顺序链、跨源矛盾裁决、单一最终决策、共享可变状态这类强耦合任务，负责人任务书会明确“不得拆给多名独立专家”；硬要拆会被 `DELEGATE_COUPLED_SPLIT` 拒收，并给出“1 名专家一次做完 / 负责人 direct”两条出路。
2. **子代理上下文隔离**：探索重的任务先派只读侦察，回传 ≤800 字且带精确引用/产物路径的简报，其他专家复用简报，不重复采集。
3. **RCR（角色条件上下文路由）**：专家不再只拿到一句任务描述，而是按 `expert/execution` 获得用户锚点、验收标准、约束、依赖产物、历史教训、跨部门答复；“必须”条目不会因预算被丢弃。phase-0 只做复杂度评估，不注入执行期包。
4. **Latent Brief + KV 前缀缓存计量**：把父轨迹/兄弟结论压成“硬事实 + 软摘要 + 引用”的结构化简报，同一输入复用编译缓存；只读观察 `llm/stream` 的 `cacheRead/cacheWrite`，在 `dsh_workplan_status` 里显示真实命中，不编造。
5. **ASTC 式软/硬压缩**：数字、路径、哈希、编号、命令、验收编号等硬事实优先逐字保留（单句≤600、总量≤预算；超出退精确值清单+ref）；叙述性内容压成软摘要；省略项保留 ref，原文仍可检索。

**边界必须说清楚**：第 4、5 项是**插件级等价实现**，不是模型内 KV 张量共享或真正的 soft token——插件只能发文本请求，拿不到模型内部。字面实现需要改 DSH 内核并自建本地推理，设计见 [docs/literal-kv-astc-kernel-design.md](docs/literal-kv-astc-kernel-design.md)；3.2.9 的架构与预算见 [docs/context-optimization-3.2.9.md](docs/context-optimization-3.2.9.md)，发布说明见 [docs/release-notes-3.2.9.md](docs/release-notes-3.2.9.md)。

想关掉缓存计量：`DSH_WORKPLAN_CACHE_METER=0`；人数下限/上限与负责人预登记仍有原有的 `DSH_WORKPLAN_*` 开关。

## 十四个模型工具（你不用直接调用）

插件一共注册 **14 个**工具：根会话 11 个、部门负责人 4 个、第三层专家 3 个；每个角色只看到自己用得上的那一份。


| 工具 | 作用 |
|---|---|
| `dsh_workplan_dispatch` | 派发当前计划，把结果写回会话。默认 `mode:"wait"` 等结束；`mode:"async"` 立刻返回、后台继续。重复调用是幂等的。 |
| `dsh_workplan_status` | 只读：问到哪了。重启或刷新后也能从会话记录重建。 |
| `dsh_workplan_update` | 主 Agent 核对结果、修正某个子任务状态与证据。带 `expectedRevision` 防覆盖，运行中默认拒绝（`force:true` 才覆盖）。子 Agent 不能调用。 |
| `dsh_workplan_cancel` | 取消还没派发的计划，不会伪造任何「已完成」。 |
| `dsh_workplan_replan` | 需求变更时就地修订：`cancel` / `replace` / `add`，旧行标为「已取代」保留可追溯，计划版本号递增。主 Agent 专用。 |
| `dsh_workplan_escalate` | 子 Agent 执行中遇阻上报：问题、选项、建议进状态机，等主 Agent 指示；不再是「只能憋到结尾写 BLOCKED」。 |
| `dsh_workplan_instruct` | 主 Agent 回答请示并下达指示；失败则挂起，子任务下次激活时注入。带 60s/180s 回执检查。 |
| `dsh_workplan_handoff` | 处置跨部门需求：`list` / `assign` / `resolve` / `close`。未处置会拦住交付；对「待指示」的行 `resolve` 会直接把答复投递给子会话。 |
| `dsh_workplan_followup` | 给因真实异常或用户取消而中断、但产物已落盘的直接子会话补一条收尾说明。 |

| `dsh_workplan_hold` | 显式按住计划，不让它自动派发（认可闸）；与 `release` 互斥，不会双派。 |
| `dsh_workplan_release` | 解除按住并放行派发；没有按住时返回 `NOT_HELD`。 |
| `dsh_workplan_delegate` | 负责人提交开工证据与分工表、把任务分配给专家；专家用它登记自己的推理等级（`self_effort`）。根会话不可用。 |
| `dsh_workplan_verify` | 子 Agent 在第四步提交五步证据做核验；前三步证据不齐调用会返回 `PHASE_GATE`。根会话不可用。 |
| `dsh_workplan_lessons` | 只读查看永久教训记忆：`list` / `search` / `stats`；仅限根会话。 |

在 **plan 模式**下只会给你看计划，`dispatch` 会被明确拦下并说明原因，不会偷偷开跑。

## 部门怎么协作（1.11.0 的真实能力）

计划里的每件工作都带一个部门标签（工程研发、研究分析、设计、产品、数据、质量验证、安全、运维、文档写作、运营、法务合规、财务）。**标签决定提示词与统计口径，不是组织架构**：

- 部门之间**不能直接对话**（这是刻意的权限边界）；跨部门信息由主 Agent 转达，或落到双方都能读的工作区文件。但每个子 Agent 的提示词里会带上**兄弟部门的只读一览**（谁、做什么、产出什么、已完成摘要），需要协作就写进 `needs`；每条 needs 会自动登记成带编号的跨部门需求（`open → routed → answered/closed`），结果消息与 `status` 都能看到，**未处置就拦住交付**。主 Agent 用 `dsh_workplan_handoff` 逐条处置；提出需求的行若正在等指示，`resolve` 会把答复直接投递给该子会话。
- 下游只看到 `dependsOn` 里上游的**摘要**与完整体检结果，看不到上游的完整对话。所以上游必须把「产物绝对路径 + 怎么验收」写进摘要；声明为 `file` 的产物会被逐个核实，**缺失就不给下游解锁**。
- 子 Agent 在输出末尾回传结构化证据块（`status` / `acceptance` / `artifacts` / `needs`）。**非空输出不再等于完成**：`partial`、任一条验收失败、坏块都判受阻，只有全 `pass` 才可直接采信，其余在结果消息里标「未验证」等主 Agent 核对。
- 阶段（stage）只是展示分组，**不是执行门槛**；真正决定先后的是 `dependsOn`。

完整的角色、数据契约、状态机、失败恢复与「改代码时必须同步的三处」，见 **[协作契约](https://github.com/abbaababa/dsh-workplan/blob/main/docs/collaboration.md)**；12 个部门的职责与交接清单见 **[部门职责与交接约定](https://github.com/abbaababa/dsh-workplan/blob/main/docs/departments.md)**。

## 执行时限、健康保护与续跑（知道这些就不会误以为卡死）

**部门负责人和部门相关领域全球顶尖专家执行任务没有时限**：没有总时长、单次时长、空闲无进展、未回执或 10 分钟验收门槛。平台不会仅因执行较久、暂时没有新事件或未立即回执而中止、判 blocked、换人接手或拒绝 done。旧版 `totalTimeoutMs`、`childTimeoutMs`、`idleTimeoutMs`、`extendMs`、`timeoutMs` 及由此写入的旧 `deadlineAt` 都不会再生成计时器，只作为历史信息展示；派发工具也不再声明任何 `timeoutMs`。

| 项 | 当前行为 | 怎么改 |
|---|---|---|
| 负责人/专家执行时限 | **无**（预估和时间告知仅作协调信息，不影响验收） | 无需配置 |
| 用户显式取消/真实错误 | 仍立即收束并保留盘上产物 | 用户直接取消任务 |
| 规划器无进展上限 | 5 分钟（**自上一个输出块起算**，一直在输出就一直顺延） | `DSH_WORKPLAN_PLANNER_TIMEOUT_MS` |
| 规划器静默判定 | 90 秒（输出开始后连一个字都不再来才算卡死） | `DSH_WORKPLAN_PLANNER_IDLE_TIMEOUT_MS` |
| 规划器绝对上限 | 15 分钟（= 无进展上限 × 3，有无产出都到此为止） | 随 `…_PLANNER_TIMEOUT_MS` 等比变化 |
| 自动续跑次数 | 2 次（处理可续跑的非时间暂停） | `DSH_WORKPLAN_AUTO_RESUME_MAX`（配置 `autoResumeMaxAttempts`） |
| 手动续跑额度 | 默认 4 次（`dsh_workplan_dispatch` 从受阻处续跑；只统计 blocked） | `DSH_WORKPLAN_MAX_RESUMES`（配置 `maxResumes`，上限 5） |
| 并发子 Agent | **每轮最多 5 个负责人**；整棵树受宿主 `maxActiveSubagents` 约束（默认 8） | — |

这些规划器时限只保护“生成计划”这一步，不会作用到负责人或专家执行。执行阶段只由真实完成、真实错误、证据/质量门禁或用户取消改变；重试可由真实失败触发，不会因计时器到点触发。

旧版本写进 shell 或 `cordis.patch.yml` 的 `{ "totalTimeoutMs": 1800000 }` 可以继续被读取用于历史回放，但**不会生效**；不需要为了“无限执行”把它改成 0 或填极大值。

## 安全与隐私（可以自己复核）

- **没有第三方运行时依赖**：`dependencies` 是空的；装出来的只有这个插件自己的 JS、配置、图标和说明。
- **只写两类本地文件，不写你的项目目录**：① `~/.dsh/workplan/journal/<planId>.jsonl`（计划留痕）；② `~/.dsh/workplan/lessons.jsonl`（永久教训记忆）。两者都可用环境变量改到别处；`appendFileSync` / `writeFileSync` 只出现在 `dept-journal.ts` 与 `lessons.ts`。
- **不向外发数据**：源码里没有 `child_process`、没有对外 `fetch`/`http.request`；唯一的一次 `fetch` 是浏览器端请求**同源**的 `/dsh-workplan/plans`。
- **面板数据要登录**：该路由走 DSH 自己的鉴权，未登录直接返回 401。
- **图表库是本地自带**：`vendor/chart.umd.js`（Chart.js 4.6.1，MIT）随包分发，不加载任何 CDN 脚本。

自己复核：

```bash
npm view dsh-workplan@latest dependencies     # 应为空
grep -RInE "child_process|eval\(" src   # 应无命中
grep -RIn "appendFileSync\|writeFileSync" src  # 只应出现在 dept-journal.ts 与 lessons.ts
npm audit --omit=dev
```

<details>
<summary><b>1.5.0 改了什么（进度一眼可见）</b>（点开看）</summary>

1.5.0 只改展示层：把计划卡折叠态那行「本计划 0/8 做好了 + 一根 54×5px 的小条」换成图表组合。

| 位置 | 改前 | 改后 |
|---|---|---|
| 折叠中的计划卡 | 12px 灰字 + 迷你条 + 「0 卡住了」；百分比只在鼠标悬停的 `title` 里 | 44px 环形图 + 24px 百分比 + `本计划 X/Y 做好了` + 一行「现在在做什么」（卡住优先，带任务名）+ 8px 四段构成条 + 状态图例 + 阶段步进条 |
| 展开后的面板 | 一根计划级进度条 | 「分步进度」：每个阶段一行（名称、`完成/总数`、细条、状态），外加加权总体进度 |
| 0% 的计划 | 迷你条填充宽度为 0，轨道又与卡片底色用同一个 token，等于没有图 | 四层信号：加粗的环轨、24px「0%」、整条灰色的「还没开始」构成条、虚线阶段槽 + 当前阶段描边 |
| 0 个工作项的组头 | `未完成 0 / 已完成 0（完成率暂无数据）` | 整句删除，只留环上的 `—`；组内空态仍在（展开可见） |

「卡住了」这类数字一个都没少，只是换了呈现：图例始终是 `做好了 / 正在做 / 卡住了 / 还没开始` 四项带数字。

**怎么看到效果**：插件的前端在 `client.js` 里，DSH Web 进程启动时加载它，所以先重启 DSH Web，再刷新 <http://127.0.0.1:3080>。不想改环境也能离线看对比：打开 [docs/preview/progress-visual-1.5.0.html](docs/preview/progress-visual-1.5.0.html)（`npm run preview` 可重新生成，它用同一份 CSS 渲染 1.4.3 与 1.5.0 的卡头）。

没有新增依赖，`plan.ts` / `runtime.ts` 无改动；回滚方式见 [CHANGELOG.md](CHANGELOG.md)。

</details>

<details>
<summary><b>1.4.3 修了什么（为什么值得升级）</b>（点开看）</summary>

1.4.3 是一次**计数一致性**修复：插件曾同时维护「实时任务状态」和「缓存的统计快照」两份真相，导致面板数字和实际状态对不上（截图里「0 个正在做」但下面有任务正在做，就是它）。

| 缺陷 | 表现 | 根因 |
|---|---|---|
| D1 | 面板数字长时间不更新 | 统计只在整批子 Agent 跑完后才重算，运行期间冻结 |
| D2 | 同一份数据里两个数字互相矛盾 | 计数来自缓存，部门聚合来自实时状态 |
| D3 | 「还没开始」的任务却显示 100%、带着上一次的执行者 | 预算重置绕过了状态机，旧字段没清 |
| D4 | 同一类失败，进度有时 100 有时 0 | 两处代码对「卡住」的进度语义不一致 |

修法是**删掉缓存快照，只保留一份状态源**：所有数字在序列化时由同一函数现场派生，并配了 7 条不变量 + 变异测试防止回退。完整报告：[docs/fix-report-derived-counts-1.4.3.md](docs/fix-report-derived-counts-1.4.3.md)。

</details>

## 常见问题

**装完没反应？**
先重启 DSH Web；再确认 `~/.dsh/profiles/web/package.json` 的依赖里有 `dsh-workplan`。

**面板一直是空的？**
面板只显示**当前会话**的计划。换一个会话、或这个会话还没产生计划时是空的，这是正常的。

**数字和以前不一样了？**
1.4.3 之后数字来自真实状态而不是缓存，所以会比旧版本「更小、但更准」（旧版本的完成率经常虚高）。

**子 Agent 很久没有新消息，是卡住了吗？**
不会因为 5 分钟没有新事件就自动判卡住、blocked 或换人。负责人和专家可以持续执行；你可以随时询问进度，或明确取消任务。只有真实完成、真实错误、证据/质量门禁不通过或你显式取消才会改变状态。若之前因旧版本自动中断，对主 Agent 说「续跑这个计划」即可从受阻处继续，已完成的产物不会重做。

## 卸载

```bash
dsh plugin --profile web remove dsh-workplan
```

## 开发与验证

```bash
npm ci
npm run check     # tsc --noEmit
npm test          # 全部测试（数量随版本变化，以命令输出与 CI 为准），含计数不变量与进度图表用例
npm run build     # 编译 src/*.ts → lib/*.js、client.js
npm run preview   # 重新生成 docs/preview 里的 1.4.3 / 1.5.0 卡头对比页
```

`lib/` 与 `client.js` 是**提交进仓库的构建产物**，CI 会重建并校验二者无差异。

## 许可证

MIT，见 [LICENSE](LICENSE)。Chart.js 亦为 MIT。

---

**English (US) — plain-language guide:** [README.en.md](README.en.md)
