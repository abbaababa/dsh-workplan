# 遗留测试隔离清单（MANIFEST）

- 生成日期：2026-12-07（对应 dsh-workplan 7.3.1）
- 扫描方式：`node --import <tests/setup-event-loop-anchor.ts> --test --test-reporter=tap <单个文件>`，逐文件判定；修复前后各跑一次并逐文件比对
- 判定口径：`missing-module` = import 的模块已不存在；`load-error` = 模块存在但导出名已不存在；`assert-fail` = 能加载但断言的是旧契约；`pass` = 原样可运行

## 结论

- 遗留测试共 **214** 个文件（`tests/*.test.ts` 与非 v7 的 `tests/*.test.mjs`）。
- **保留在 `tests/` 且原样可运行：2 个**（§1）。
- **隔离到本目录：212 个**（§2 引用已删除模块 116 个；§3 引用已不存在的导出 64 个；§4 断言旧契约 32 个）。
- 修复前后逐文件比对：**没有任何一个遗留测试从「通过」变成「失败」**；`t13-gap-cases.test.ts` 由 0 通过 / 5 失败变为 3 通过 / 2 失败（本轮修复的附带收益）。
- 唯一一处因备份不完整造成的差异：`release-sha256.test.ts` 在备份副本里因缺少 `scripts/` 目录而报缺失模块，在当前仓库中原样通过。

## 1. 保留在 `tests/` 且可运行

| 文件 | 说明 |
|---|---|
| `event-loop-anchor-global.test.ts` | 断言事件循环锚被注入；必须带 `--import ./tests/setup-event-loop-anchor.ts` 运行（`npm run test:legacy` 已带）。 |
| `release-sha256.test.ts` | 校验 `scripts/compute-release-sha256.mjs` 的确定性、失败退出码与独立重算一致性。 |

运行方式：`npm run test:legacy`（不并入 `npm test`，`npm test` 仍然只跑 v7 套件）。

## 2. 引用已删除模块（无法在不复原旧架构的前提下恢复）

这些用例 import 的模块在 7.x 重写中已被删除。按既定决定**不恢复已删除的 28 个旧模块**，因此只能隔离。

其中 32 个用例的缺失模块只有 `tests/helpers/*.js`：这是旧 tsc 流水线留下的扩展名错配（磁盘上是 `.ts`，用例按编译产物写 `.js`）。即使把扩展名改对，这些用例驱动的仍是旧架构脚手架（`MAIN_START_PHASES_FIXTURE`、`selfEffortStatuses`、`memberDoneOutcome`、`scv2-runtime` 等已删除概念的夹具），不属于「能改指向新模块」的范围，因此同样隔离。

| 文件 | 缺失模块 |
|---|---|
| `antecedent-inline.test.ts` | src/understanding.js |
| `approval-gate-context.test.ts` | src/approval-gate.js |
| `approval-gate.test.ts` | src/approval-gate.js |
| `attention-red-line.test.ts` | src/llm-rules.js |
| `audit-fixes-and-token-economy.test.ts` | src/caps.js |
| `auto-resume-policy.test.ts` | src/auto-resume.js |
| `cache-meter.test.ts` | src/cache-meter.js |
| `causal-order-macot-350.test.ts` | src/caps.js |
| `clarify-gate-rounds.test.ts` | src/understanding.js |
| `clarify-gate.test.ts` | src/understanding.js |
| `context-brief.test.ts` | src/context-brief.js |
| `context-router.test.ts` | src/context-router.js |
| `context-strategy.test.ts` | src/context-strategy.js |
| `delegate-tool.test.ts` | tests/helpers/main-deep-think.js |
| `department-coverage.test.ts` | src/understanding.js |
| `department-fit.test.ts` | src/departments.js |
| `dept-estimate-contract.test.ts` | src/dept-journal.js |
| `dept-journal.test.ts` | src/dept-journal.js |
| `dept-message-contract.test.ts` | src/dept-journal.js |
| `effort-rules-llm-family.test.ts` | src/llm-rules.js |
| `effort-rules.test.ts` | src/llm-rules.js |
| `expert-time-mechanism-2-3-0.test.ts` | tests/helpers/main-deep-think.js |
| `identity-race-316.test.ts` | src/llm-rules.js |
| `interrupt-announce.test.ts` | tests/helpers/self-effort-contract.js |
| `journal-ledger-batch4.test.ts` | src/dept-journal.js |
| `journal-retention.test.ts` | src/dept-journal.js |
| `lessons-write-guard.test.ts` | src/lessons.js |
| `model-adapter-token-saver.test.mjs` | lib/model-adapter.js |
| `model-catalog.test.mjs` | lib/model-catalog.js |
| `no-fixed-deadline-semantics.test.ts` | src/watchdog.js |
| `notice-channel.test.ts` | tests/helpers/self-effort-contract.js |
| `notice-ledger.test.ts` | src/notice-ledger.js |
| `openrouter-free-and-economy.test.ts` | src/openrouter-free.js |
| `plan-anchor.test.ts` | src/understanding.js |
| `plan-policy.test.ts` | src/plan-policy.js |
| `plan.test.ts` | tests/helpers/self-effort-contract.js |
| `planner-effort-clamp.test.ts` | tests/helpers/self-effort-contract.js |
| `qa-time-mechanism-scenarios-t3.test.ts` | tests/helpers/self-effort-contract.js |
| `reasoning-effort.test.ts` | src/replan.js |
| `reference-false-positive.test.ts` | src/understanding.js |
| `request-policy.test.mjs` | lib/model-catalog.js |
| `self-learning.test.ts` | src/five-step.js |
| `simple-criterion-q1-exception.test.ts` | src/criterion.js |
| `simple-criterion-q1-text.test.ts` | src/llm-rules.js |
| `simple-criterion-q2.test.ts` | tests/helpers/scv2-render.js |
| `simple-criterion-q3-split.test.ts` | src/replan.js |
| `simple-criterion-q3.test.ts` | tests/helpers/scv2-runtime.js |
| `simple-criterion-q4.test.ts` | tests/helpers/scv2-render.js |
| `simple-criterion-q5.test.ts` | src/criterion.js |
| `simple-criterion-q6.test.ts` | src/criterion.js |
| `simple-criterion-q7.test.ts` | src/criterion.js |
| `simple-criterion-v2-t4-mechanism.test.ts` | src/criterion.js |
| `step-budget.test.ts` | src/step-budget.js |
| `supersede-digest.test.ts` | src/supersede-digest.js |
| `t11-lowrisk-patches.test.ts` | src/replan.js |
| `t9-hunk-contract.test.ts` | src/replan.js |
| `taskbook-static-first.test.ts` | src/llm-rules.js |
| `test-time-boost.test.ts` | src/caps.js |
| `three-phase.test.ts` | src/five-step.js |
| `time-estimate-negotiation.test.ts` | tests/helpers/main-deep-think.js |
| `time-extension-transaction.test.ts` | tests/helpers/main-deep-think.js |
| `time-notice-immediate.test.ts` | tests/helpers/self-effort-contract.js |
| `token-economy-319.test.ts` | src/llm-rules.js |
| `token-economy-320.test.ts` | src/lessons.js |
| `token-economy-323.test.ts` | tests/helpers/main-deep-think.js |
| `token-economy-324.test.ts` | src/llm-rules.js |
| `v3-atomic-english-blindspots.test.ts` | src/v3-contract.js |
| `v5-suite.test.mjs` | lib/openrouter-free.js |
| `watchdog-approach-warning.test.ts` | src/watchdog.js |
| `workplan-1815-guards.test.ts` | tests/helpers/main-deep-think.js |
| `workplan-250-delegate-retry.test.ts` | src/llm-rules.js |
| `workplan-250-head-delegation.test.ts` | src/llm-rules.js |
| `workplan-250-self-effort.test.ts` | src/llm-rules.js |
| `workplan-251-deep-think.test.ts` | src/llm-rules.js |
| `workplan-251-main-deep-think.test.ts` | src/five-step.js |
| `workplan-252-leaf-deep-think.test.ts` | src/five-step.js |
| `workplan-252-stall-fix.test.ts` | tests/helpers/main-deep-think.js |
| `workplan-253-continuation-settlement.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-254-delegate-quality-gate.test.ts` | src/llm-rules.js |
| `workplan-254-min-headcount.test.ts` | src/llm-rules.js |
| `workplan-254-t3-deep-gate.test.ts` | src/llm-rules.js |
| `workplan-255-cancel-replay.test.ts` | src/supersede-digest.js |
| `workplan-30-dispatch-quality-gate.test.ts` | src/v3-contract.js |
| `workplan-305-escalation-owner-continuity.test.ts` | src/llm-rules.js |
| `workplan-317-fix-guards.test.ts` | src/notice-ledger.js |
| `workplan-323-chain-and-shared-state.test.ts` | src/v3-contract.js |
| `workplan-332-backup-quality.test.ts` | tests/helpers/main-deep-think.js |
| `workplan-340-deep-overhaul.test.ts` | src/lessons.js |
| `workplan-341-live-run-forensics.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-342-quality-token-economy.test.ts` | src/caps.js |
| `workplan-auto-retry.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-budget-pause.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-closure-n1-n5.test.ts` | src/replan.js |
| `workplan-comm-format-e2e.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-comm-format.test.ts` | src/comm-format.js |
| `workplan-context-329.test.ts` | src/llm-rules.js |
| `workplan-crossdept-hardening.test.ts` | src/replan.js |
| `workplan-dept-channel.test.ts` | src/dept-journal.js |
| `workplan-dispatch-modes.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-evidence-incomplete-retry.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-evidence-missing-retry.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-low-delegation-gate.test.ts` | src/llm-rules.js |
| `workplan-monotonicity.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-start-evidence-merge.test.ts` | src/five-step.js |
| `workplan-status-lock.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-stuck-recovery.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-supersede.test.ts` | src/supersede-digest.js |
| `workplan-t11-runtime-defects.test.ts` | tests/helpers/member-done-outcome.js |
| `workplan-t6-estimate-gate.test.ts` | src/dept-journal.js |
| `workplan-t7-duration-sum.test.ts` | src/replan.js |
| `workplan-t8-delegate-done-notice.test.ts` | src/dept-journal.js |
| `workplan-t8-leaf-completion.test.ts` | tests/helpers/member-done-outcome.js |
| `workplan-t9-head-completion.test.ts` | src/dept-journal.js |
| `workplan-unparsable-retry.test.ts` | tests/helpers/self-effort-contract.js |
| `workplan-v3-contract.test.ts` | src/v3-contract.js |
| `workplan-w5-cancel-e2e.test.ts` | src/supersede-digest.js |

## 3. 引用已不存在的导出（恢复等于重写用例）

模块本身存在（已是 7.x 新模块），但用例 import 的导出名在重写中已取消。恢复它们需要重写用例断言，超出「只改指向」的范围。

| 文件 | 模块 | 缺失的导出 |
|---|---|---|
| `acceptance-wording-normalisation.test.ts` | `../src/plan.js` | `acceptanceCoverage` |
| `clarify-audit-gate.test.ts` | `../src/runtime.js` | `runPlanner` |
| `completion-semantics.test.ts` | `../src/plan.js` | `aggregateInvariantViolations` |
| `delegate-completion-projection.test.ts` | `../src/plan.js` | `derivePlanSnapshot` |
| `delegate-ended-session-reconcile.test.ts` | `../src/runtime.js` | `collectSettledSnapshots` |
| `delivery-gate.test.ts` | `../src/plan.js` | `buildCancelMessage` |
| `derived-counts.test.ts` | `../src/plan.js` | `aggregateInvariantViolations` |
| `dsh-023-compat.test.ts` | `../src/runtime.js` | `isPlanModeActive` |
| `ended-live-dispatch.test.ts` | `../src/plan.js` | `aggregateInvariantViolations` |
| `goal-round-planning.test.ts` | `../src/runtime.js` | `goalObjectiveFromText` |
| `handoff-need-serialization.test.ts` | `../src/plan.js` | `adjudicateResult` |
| `interrupted-artifacts.test.ts` | `../src/runtime.js` | `dispatchPlan` |
| `key-progress-trimming-u3.test.ts` | `../src/plan.js` | `KEY_PROGRESS_ROUND_LIMIT` |
| `p03-m1-guard-gating-gaps.test.ts` | `../src/plan.js` | `buildPlanMessage` |
| `p03-m1-write-guard-gaps.test.ts` | `../src/plan.js` | `buildPlanMessage` |
| `phase-percent-invariant.test.ts` | `../src/plan.js` | `aggregateInvariantViolations` |
| `plan-id-symmetry.test.ts` | `../src/plan.js` | `PLAN_MARKER_BEGIN` |
| `plan-mode.test.ts` | `../src/runtime.js` | `isPlanModeActive` |
| `planner-adaptive-effort-3tier.test.ts` | `../src/runtime.js` | `classifyPlanningComplexity` |
| `planner-progress-visibility.test.ts` | `../src/plan.js` | `createPlannerProgressReporter` |
| `planner-salvage.test.ts` | `../src/runtime.js` | `plannerTelemetryLine` |
| `planner-timeout.test.ts` | `../src/runtime.js` | `PLANNER_IDLE_TIMEOUT_MS` |
| `planning-heartbeat-2-5-2.test.ts` | `../src/plan.js` | `buildPlanningHeartbeat` |
| `preannounce-2-3-10.test.ts` | `../src/plan.js` | `DEFAULT_REASONING_EFFORT` |
| `present-deny-code.test.ts` | `../src/plan.js` | `PRESENT_DENY_CODES` |
| `present-gate-evidence.test.ts` | `../src/plan.js` | `buildCancelMessage` |
| `resume-prehead-regression.test.ts` | `../src/plan.js` | `appendUserMessage` |
| `runtime-replay.test.ts` | `../src/plan.js` | `buildCancelMessage` |
| `security-headers.test.ts` | `../src/runtime.js` | `HARDENING_HEADERS` |
| `session-end-convergence.test.ts` | `../src/plan.js` | `buildPlanMessage` |
| `session-reference-safety.test.ts` | `../src/plan.js` | `defuseSessionReferenceText` |
| `sibling-visibility.test.ts` | `../src/plan.js` | `buildSiblingDoneNotice` |
| `status-truth.test.ts` | `../src/plan.js` | `aggregateInvariantViolations` |
| `t4-gap-regression.test.ts` | `../src/plan.js` | `applyStatus` |
| `t6-handoffs-replay-regression.test.ts` | `../src/plan.js` | `buildPlanMessage` |
| `timeout-artifact-evidence.test.ts` | `../src/runtime.js` | `budgetResetError` |
| `token-economy-321.test.ts` | `../src/plan.js` | `MAX_ORIGINAL_REQUEST_CHARS` |
| `workplan-254-closure-gate.test.ts` | `../src/plan.js` | `CLOSURE_TRANSITIONS` |
| `workplan-255-injection-merge.test.ts` | `../src/plan.js` | `appendUserMessage` |
| `workplan-255-rootfix.test.ts` | `../src/plan.js` | `appendUserMessage` |
| `workplan-301-subagent-api-compat.test.ts` | `../src/plan.js` | `PlanError` |
| `workplan-318-t2-defects.test.ts` | `../src/plan.js` | `applyStatus` |
| `workplan-324-artifact-root.test.ts` | `../src/runtime.js` | `checkArtifacts` |
| `workplan-bash-write-guard.test.ts` | `../src/plan.js` | `buildPlanMessage` |
| `workplan-budget-preserve.test.ts` | `../src/plan.js` | `applyStatus` |
| `workplan-closure-ack-escalation.test.ts` | `../src/plan.js` | `CLOSURES` |
| `workplan-confirmation-natural-phrases-3-1-4.test.ts` | `../src/plan.js` | `isUserConfirmation` |
| `workplan-dependency-artifacts.test.ts` | `../src/plan.js` | `applyStatus` |
| `workplan-evidence-contract.test.ts` | `../src/plan.js` | `adjudicateResult` |
| `workplan-host-schema.test.ts` | `../src/runtime.js` | `cancelToolOutputSchema` |
| `workplan-host.test.ts` | `../src/runtime.js` | `plannerOutputSchema` |
| `workplan-pending-diagnosis.test.ts` | `../src/runtime.js` | `dispatchPlan` |
| `workplan-presented-write-guard.test.ts` | `../src/plan.js` | `buildPlanMessage` |
| `workplan-prune-active-plans.test.ts` | `../src/host.js` | `activePlanIdSet` |
| `workplan-replan-progress.test.ts` | `../src/plan.js` | `applyStatus` |
| `workplan-replay-errors.test.ts` | `../src/runtime.js` | `dispatchPlan` |
| `workplan-replay-zombie-inflight.test.ts` | `../src/plan.js` | `buildPlanMessage` |
| `workplan-retry-feedback.test.ts` | `../src/runtime.js` | `shouldRetryAttempt` |
| `workplan-t3-flush-failure-throttle.test.ts` | `../src/plan.js` | `appendUserMessage` |
| `workplan-team-brief.test.ts` | `../src/plan.js` | `applyStatus` |
| `workplan-turn-stop-gate.test.ts` | `../src/plan.js` | `buildCancelMessage` |
| `workplan-user-confirmation.test.ts` | `../src/plan.js` | `isUserConfirmation` |
| `workplan-user-logic-204.test.ts` | `../src/plan.js` | `acceptanceCoverage` |
| `workplan-user-message-shape.test.ts` | `../src/plan.js` | `appendUserMessage` |

## 4. 能加载但断言旧契约

这些用例能加载并运行，但断言的是旧架构的契约（旧看板 DOM 结构、旧工具面、旧提示词、旧运行器入口等）。

| 文件 | 通过/失败 | 首个失败断言 |
|---|---|---|
| `build-artifacts.test.ts` | 0/2 | lib/ 缺少构建产物：adaptive-router.js, approval-gate.js, auto-resume.js, cache-meter.js, caps.js, causal-order-macot.js, comm-f |
| `client-backtop.test.ts` | 0/10 | client.js 必须包含 .dsh-wp-backtop 样式规则 |
| `client-done-error-render.test.ts` | 1/4 | lastError 必须以明确的「仅留档」文案出现 |
| `client-locale.test.ts` | 0/1 | missing zh.stats.done |
| `client-plan-poll.test.ts` | 2/5 | truncated=true 必须渲染 dsh-wp-trim-notice 提示条 |
| `client-render.test.ts` | 0/1 | The expression evaluated to a falsy value: |
| `client-resume-hint.test.ts` | 2/3 | the remaining resume budget must be shown |
| `client-time-negotiation-render.test.ts` | 0/2 | 看板必须出现「执行时间（无时限）」；实际片段：<div><div><div><div><div>任务进度：一眼看懂</div><div>实时展示拆解步骤、模型档位与真实核验依据</div></div><div><button>刷新</but |
| `client-worker-label.test.ts` | 0/3 | 卡片必须存在 |
| `collapse.test.ts` | 4/3 | Expected values to be strictly equal: |
| `ended-group.test.ts` | 1/4 | 结束不等于问题消失：受阻项必须继续提示用户 |
| `group-summary.test.ts` | 0/6 | in-progress group must show its own counts and rate |
| `handle-policy.test.ts` | 0/2 | src/ 布局变化，本守卫需同步更新 |
| `npm-test-scope.test.ts` | 1/1 | npm test 入口必须以 node scripts/run-tests.mjs 结尾，实际：npm run build && node --test --test-reporter=spec tests/v7-*.test.mjs |
| `planning-turn-convergence.test.ts` | 0/7 | "Cannot read properties of undefined (reading 'set')" |
| `planrow-collapse.test.ts` | 0/11 | session card s1 must render |
| `progress-visual.test.ts` | 0/8 | session card zeroplan must be rendered |
| `session-collapse.test.ts` | 0/3 | each collapse root must render its summary button |
| `status-colors.test.ts` | 0/1 | test failed |
| `status-groups.test.ts` | 0/6 | completed group must render when a completed session exists |
| `subtask-collapse.test.ts` | 0/4 | collapse must render a native toggle button |
| `t13-gap-cases.test.ts` | 3/2 | 必须给出环信息，实际：依赖成环 |
| `tool-output-contract.test.ts` | 0/3 | 注册工具集与 tests/fixtures/tool-surface.json 不一致：接口变更必须同步清单 |
| `tool-role-trimming.test.ts` | 4/1 | Expected values to be strictly equal: |
| `tool-surface-inventory.test.ts` | 0/4 | "ENOENT: no such file or directory, open '/Users/open/Documents/Stocks/dsh-workplan/src/host.ts'" |
| `turn-stopping-wait-cap.test.ts` | 0/5 | "Cannot read properties of undefined (reading 'set')" |
| `version-sync.test.ts` | 0/2 | CHANGELOG must have a "## <version> — <date>" heading for the shipped version |
| `workplan-324-reuse-unsent-plan.test.ts` | 0/5 | 第一轮应只规划一次 |
| `workplan-confirmation-single-message-3-1-2.test.ts` | 2/3 | runtime.onInboxInserted is not a function |
| `workplan-followup-tool.test.ts` | 0/3 | runtime.followupTool is not a function |
| `workplan-lessons-root-guard.test.ts` | 0/5 | runtime.lessonsTool is not a function |
| `workplan-salvaged-no-auto-dispatch.test.ts` | 0/2 | 派发时间戳必须保持为空 |

## 5. 隔离后的路径影响（恢复时需要改的地方）

- 本目录下的用例原位于 `tests/`，移动后 `../src/...` 变成 `../../src/...`。
- `tests/helpers/` 已随同移动到 `tests/legacy-quarantine/helpers/`，因此 `./helpers/*` 仍可直接解析；但 helpers 内部的 `../../src/...` 需要改成 `../../../src/...`。
- `tests/fixtures/` 保留原位（`release.sh` 与 `scripts/publish-release.sh` 把它当作版本同步点），因此本目录里引用 `./fixtures/...` 的用例需要改成 `../fixtures/...`。
- 恢复任一用例前，请先确认它断言的契约在 7.3.1 里仍然成立；**不要为了让测试变绿而削弱或删除断言**。

## 6. 未纳入本次分流的目录

- `tests/r3-session-search/`：独立诊断套件（自带 `run.mjs` / `lib` / `vendor` / `README.md`），不参与 `npm test`，本次未改动。
- `tests/fixtures/`：发布脚本的版本同步点，保留原位。
- `tests/setup-event-loop-anchor.ts`：仍被 `npm run test:legacy` 以 `--import` 加载，保留原位。
- `scripts/run-tests.mjs` 与 `dist-tests/`：本轮不复活（它们指向已过期的编译产物目录）。
