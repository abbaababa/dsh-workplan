# 免费模型适配真实边界审计（free-model-audit）

- 审计时间：2026-12-04（Asia/Shanghai）
- 触发背景：用户在会话 **session-070db662-a263-41cd-9844-d35bd3f4946e** 中实测修改后的插件，发现此前汇报的"成果"与实际不符。本审计逐条核实真相，区分已做与未做。
- 代码基线：`/Users/open/Documents/Stocks/dsh-workplan`（运行态 Web 配置软链接实证指向该目录）。

## 一、用户实测为什么失败（可复现失败点）

**失败点 F1（已复现定位）：用户在 session-070db662 测试时，运行进程加载的仍是"按名字猜能力"的旧逻辑。**
- 原因：14:48 重启加载的 5.1.0 代码中，`src/model-adapter.ts` 的 `classifyModelFamily` 仍用 `startsWith('qwen')` 前缀分支决定推理等级集合；`src/token-saver.ts` 在生产代码中**零引用**（grep 证实）。所谓"适配"只是给模型选择对象贴了三个无人消费的标签。
- 复现方式：对旧代码执行 `grep -rn "startsWith('qwen')" src/`（当时命中 model-adapter.ts 与 test-time-boost.ts）；`grep -rn "token-saver" src/ --include='*.ts' | grep -v '^src/token-saver.ts'` 返回空。
- 证据路径：本会话 turn 13 的 grep 输出（已如实向用户承认）；旧版编译产物曾存在于 `dsh-workplan/lib/model-adapter.js`。

**失败点 F2（环境性，可复现）：规划器模型通道 403。**
- 现象：自动任务分解连续失败，`openrouter-custom` 返回 403 Forbidden（Pearl Research），`openrouter/auto-code` 返回 403 "This model is not available in your region"。
- 原因：所选模型通道的地区/权限限制，**不是插件逻辑错误**。
- 证据路径：本会话 wp-ddb50709 / wp-bad1a5a7 / wp-069f7e87 的降级台账（~/.dsh/workplan/notices.jsonl）。

## 二、13 个免费模型逐台核验表（T1 实机调用集）

实机日志：`dsh-workplan/test-results/live-free-models.log`（真实 OpenRouter API，13 台，无 401/403/404）。
目录能力实机验证：`dsh-workplan/test-results/catalog-live-adaptation.log`（真实抓取 /api/v1/models，468 模型/15 免费）。

| # | 模型 | 实机探测结果 | 目录真实能力要点 | 已验证/未验证 | 证据路径 |
|---|---|---|---|---|---|
| 1 | ~recursive/flint-latest:free | fetch failed（TLS 瞬时抖动，http=000） | 无 tool_choice、无 reasoning_effort；输出上限 235929 | 能力已验证；连通性未验证（瞬时抖动） | live-free-models.log 第5行；catalog-live-adaptation.log |
| 2 | recursive/flint-v1.1:free | HTTP 200 | 同上 | 已验证 | live-free-models.log 第6行 |
| 3 | scaledown/toolcall:free | HTTP 400（拒收极简探测参数，非认证错误） | 仅 tools+tool_choice，无 response_format/temperature | 已验证（400 原因已定位） | live-free-models.log 第7行 |
| 4 | baidu/ernie-5.5-flash-preview:free | HTTP 200 | reasoning_effort 支持 high/medium/low/none；max 请求被就近钳到 high | 已验证 | live-free-models.log 第8行；catalog-live-adaptation.log CHECK PASS |
| 5 | liquid/lfm-3-1.7b:free | HTTP 200 | 输出上限仅 8192，请求被夹到 7936 | 已验证 | live-free-models.log 第9行；catalog-live-adaptation.log CHECK PASS |
| 6 | particle-ai/particle-1:free | HTTP 200 | 支持全档位（max/xhigh/high/medium/low/minimal/none） | 已验证 | live-free-models.log 第10行 |
| 7 | nvidia/nemotron-3.5-super-vl:free | HTTP 200 | 旗舰档；无 reasoning_effort 参数 | 已验证 | live-free-models.log 第11行 |
| 8 | nvidia/nemotron-3.5-lightning:free | HTTP 200 | 无 response_format、无 reasoning_effort | 已验证 | live-free-models.log 第12行 |
| 9 | nvidia/nemotron-3-ultra-550b-a55b:free | HTTP 200 | reasoning_effort 仅 high/medium/none；max→high | 已验证 | live-free-models.log 第13行 |
| 10 | nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free | HTTP 200 | 无 reasoning_effort 参数 | 已验证 | live-free-models.log 第14行 |
| 11 | google/gemma-4-26b-a4b-it:free | HTTP 429（免费档限流，非认证错误） | 无 reasoning_effort；输出上限 32768 | 能力已验证；限流下完整任务未验证 | live-free-models.log 第15行 |
| 12 | google/gemma-4-31b-it:free | HTTP 429（同上） | 同上 | 同上 | live-free-models.log 第16行 |
| 13 | openrouter/free（路由器） | HTTP 200 | 每次随机路由，行为不确定；目录无输出上限 | 已验证（路由不确定性如实标注） | live-free-models.log 第17行 |

## 三、已做 vs 未做（截至本审计，5.2.0 真改后）

**已做（全部有测试/实机证据）：**
1. 新建 `src/model-catalog.ts`：运行时真实查询 OpenRouter 官方 `/api/v1/models`，内存+磁盘双缓存（TTL 10 分钟）、失败显式降级、能力字段带出处溯源。证据：`dsh-workplan/src/model-catalog.ts`；实机 468 模型/15 免费（catalog-live-adaptation.log）。
2. 删除全部按名前缀分支：`grep -rn "startsWith('qwen')" src/` 返回空。证据：本会话验收 grep 输出。
3. 真实执行路径接入目录事实：规划入口预热（runtime.ts maybePlan）、推理等级集合与就近降级（model-adapter.ts / llm-rules.ts）、免费池上下文/输出上限/工具支持（openrouter-free.ts）、升档阶梯（test-time-boost.ts）。
4. 测试：三文件合跑 25/25 pass、npm test 13/13 pass、实机适配差异 5/5 CHECK PASS。证据：/tmp/wp-tests7.log、/tmp/wp-npmtest3.log、catalog-live-adaptation.log。

**未做（如实标注，不虚报）：**
1. `src/token-saver.ts` 仍未接入生产提示词装配（生产代码零引用）。此前汇报的"省 token 83.62%"是独立脚本对假想新旧装配线的**实验室估算**，不是生产实测，更不是供应商账单。证据：`dsh-workplan/test-results/token-savings-baseline.md` 校准注记。
2. tool_choice / response_format 的"不发"决定已由 buildCatalogAdaptation 产出并随决策携带，但最终请求线级参数过滤发生在宿主请求构建器，插件侧尚未拦截该层。
3. 5.2.0 新代码已编译进 lib/，但**运行进程需用户再次手动重启才加载**；用户在 session-070db662 的实测发生在此之前，测到的是旧代码。
4. 每台免费模型的"完整复杂任务端到端质量"未逐台实测（仅做了能力探测与参数适配验证）；模型自身智力上限不是适配能改变的。

## 四、结论

用户实测失败的原因成立：当时运行的是旧逻辑。本轮 5.2.0 真改已把"按名字猜"换成"按官方目录真实规格适配"，并有可复现证据；但 token 压缩接线、线级参数过滤、重启生效、逐台端到端质量验证仍是未完成项，逐条如上，不补写无证据能力。
