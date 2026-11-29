"use strict";
/**
 * Client half of dsh-workplan.
 *
 * Plain React only: no imports from DeepSeek Harness client packages. The
 * sidebar page, the inline turn card, and the two tool rows all read the same
 * same-origin host route and render defensively behind an error boundary.
 */
window.__ModuleLoader__.load({
    id: 'dsh-workplan',
    factory(require) {
        const React = require('react');
        const h = React.createElement;
        const PANEL_ID = 'workplan';
        const NS = 'dsh-workplan';
        const { useState, useEffect, useCallback, useMemo } = React;
        // [D-11] 面板统一称「执行角色」：role 仍是自由文本字段，只消除「负责人」与「角色」的口径冲突。
        const LOCALE = {
            "zh": {
                "panel": "任务进度",
                "groupLive": "进行中",
                "groupDone": "已完成",
                "groupEnded": "已结束",
                "groupLiveHint": "还没结束，正在或即将推进",
                "groupDoneHint": "已全部完成并收尾",
                "groupCollapse": "收起",
                "groupExpand": "展开",
                "groupNeeds": "需处理",
                "groupLiveEmpty": "没有进行中的任务",
                "groupDoneEmpty": "还没有完成的任务",
                "groupEndedEmpty": "没有已结束但未完成的任务",
                "groupSummary": "未完成 {open} / 已完成 {done}（完成率 {pct}%）",
                "groupSummaryNoRate": "未完成 {open} / 已完成 {done}（完成率暂无数据）",
                "groupAria": "{title}组，{plans} 个计划，共 {total} 件具体工作，已完成 {done} 件，完成率 {pct}%。其中正在做 {active} 件、卡住 {blocked} 件、还没开始 {pending} 件。",
                "groupAriaEmpty": "{title}组，{plans} 个计划，暂无具体工作项。",
                "groupPlansLabel": "个计划",
                "chartGroups": "计划数量与完成情况",
                "chartOpen": "未结束",
                "chartDone": "已完成",
                "chartLive": "未完成计划的完成度（按工作项）",
                "chartMore": "另有 {n} 个未完成计划未画入图表",
                "title": "任务进度：一眼看懂",
                "subtitle": "用大白话说明：现在要做什么、谁在做、做到哪一步、接下来做什么。",
                "helpTitle": "先看这三句",
                "helpWhat": "这件事",
                "helpWho": "现在谁在做",
                /* [1.8.5] 「已结束」的计划下面不许再写「现在谁在做」。 */
                "helpWhere": "停在哪一步",
                "helpNext": "接下来做什么",
                "helpNobody": "还没开始",
                "helpDone": "都做完了",
                "helpNextDone": "没有下一步，这件事已完成",
                "helpWaitActive": "等这一步做完，再继续下一项",
                "helpNoPlan": "还没有安排任何工作",
                "nowRemaining": "还剩 {n} 项",
                "helpHint": "负责团队 = 谁来做；具体工作 = 要完成的一件事；卡住了 = 需要人处理。",
                "handleBlocked": "先处理",
                "resumeReady": "对主 Agent 说「续跑这个计划」，会从受阻处继续（已完成的不重跑）",
                "resumeLeft": "还可续跑",
                "resumeTimes": "次",
                "resumeExhausted": "自动续跑额度已用尽，需要主 Agent 直接接手完成",
                "refresh": "刷新",
                "updatedAt": "更新于",
                "loading": "正在读取任务进度…",
                "empty": "还没有任务进度",
                "emptyHint": "先发一句话说明你要做什么，系统会自动安排步骤和执行角色。",
                "error": "读取失败",
                "retry": "重试",
                "phase": {
                    "pending": "还没开始",
                    "planning": "正在安排",
                    "clarify": "等信息中",
                    "executing": "正在做",
                    "integrating": "正在收尾",
                    "done": "已完成",
                    "blocked": "卡住了",
                    "paused": "预算用完，可续跑",
                    "degraded": "安排失败",
                    "cancelled": "已取消",
                    "superseded": "已由他计划承接",
                    "ended": "已结束，可续跑"
                },
                "status": {
                    "pending": "还没开始",
                    "in_progress": "正在做",
                    "done": "做好了",
                    "blocked": "卡住了"
                },
                "handoff": {
                    "open": "待处置",
                    "routed": "已指派",
                    "answered": "已答复",
                    "closed": "无需动作"
                },
                "handoffs": "跨部门需求",
                "delegates": "第三层（全球顶尖专家）",
                "delegateExpert": "专家",
                "delegateMember": "专家",
                "delegateStatus": {
                    "running": "执行中",
                    "done": "已完成",
                    "failed": "失败",
                    "timeout": "超时",
                    "rejected": "派发被拒",
                    "blocked": "受阻"
                },
                "delegateCompletionSummary": "下级完成情况：{done}/{total} 已完成",
                "delegateAwaitingSummary": "下级专家已全部完成，正在等本行负责人核验并汇总；本行显示“未完成”只表示汇总未收尾，不表示专家没做完。",
                "dept": {
                    "engineering": "工程研发",
                    "research": "研究分析",
                    "design": "设计",
                    "product": "产品",
                    "data": "数据",
                    "qa": "质量验证",
                    "security": "安全",
                    "devops": "运维",
                    "writing": "文档写作",
                    "operations": "运营",
                    "legal": "法务合规",
                    "finance": "财务",
                    "unknown": "未知部门"
                },
                "stats": {
                    "done": "做好了",
                    "blocked": "卡住了",
                    "inProgress": "正在做",
                    "pending": "还没开始",
                    "progress": "总体进度"
                },
                "steps": "分几步做",
                "stepPrefix": "第",
                "stepSuffix": "步",
                "workPrefix": "具体工作",
                "who": "负责团队",
                "person": "执行角色",
                "what": "要做出什么",
                "how": "怎么做",
                "doneWhen": "怎样算做好",
                "willDeliver": "做完交付",
                "waitFor": "要等",
                "blockedReason": "卡住原因",
                "pendingReason": "还没做完的原因",
                "lastErrorNote": "上一轮的失败记录（已完成，仅留档）",
                "notDeliverable": "还不能交付",
                "notDeliverableHint": "「全部做完」不等于「可以交付」：交付还需要每一行都有可核对的证据。下面是没有通过的部分。",
                "progressLabel": "进度",
                "closureReported": "已回报",
                "closureDone": "完成 · 待回报",
                "closureAssigned": "已下发 · 待回应",
                "closureAcknowledged": "已回应 · 执行中",
                "closureInstructed": "已给指示 · 待执行",
                "closureEscalated": "待你决定",
                "closureRunning": "执行中",
                "closureNoAck": "指示还没被执行",
                "changePending": "需求变更待落实",
                "changePendingHint": "你在执行中提出的变更已记录，本轮不会中途改写正在跑的任务；本轮结束后会按新需求重规划，已发出的变更不会丢失。",
                "closureReplanned": "已重规划",
                "closureReplannedTo": "已重规划 → 修订 {ids}",
                "more": "更多细节（不看也不影响理解）",
                "why": "为什么这样安排",
                "whyHint": "先找出最关键的问题，再按顺序解决；每一步做完先检查，再决定下一步。",
                "advanced": "专业说明",
                "advancedHint": "下面是给研发人员看的字段，小白可以跳过。",
                "noBlocked": "没有卡住的工作",
                "analysis": "为什么这样安排",
                "taskUnderstanding": "任务说明",
                "deliverable": "最终要交的东西",
                "successCriteria": "做好后应该达到",
                "constraints": "不能违反的限制",
                "knownFacts": "已经确认的事",
                "unknowns": "还不确定的事",
                "assumptions": "暂时这样认为",
                "contradictions": "难点分析",
                "primaryContradiction": "最关键的问题",
                "evidence": "依据",
                "whyPrimary": "为什么它最关键",
                "secondary": "其他问题",
                "transformation": "什么情况下会变化",
                "checkpoint": "这一步做完先检查",
                "subtasks": "具体工作",
                "expandAllWork": "展开本步全部工作",
                "collapseAllWork": "收起本步全部工作",
                "role": "执行角色",
                "objective": "要做出什么",
                "method": "怎么做",
                "inputs": "开始前需要",
                "outputs": "做完交付",
                "dependsOn": "要等",
                "acceptance": "怎样算做好",
                "risk": "可能的问题",
                "summary": "结果",
                "risks": "需要注意的问题",
                "likelihood": "可能性",
                "level": { "low": "可能性较小", "medium": "有可能", "high": "可能性较大" },
                "impact": "影响",
                "mitigation": "怎么避免",
                "trigger": "什么情况下会发生",
                "verification": "怎么证明做对了",
                "item": "检查项",
                "practiceLoop": "做事四步",
                "plan": "先计划",
                "do": "动手做",
                "check": "看结果",
                "act": "再调整",
                "planId": "内部编号",
                "degraded": "自动安排失败",
                "degradedHint": "这次没有启动部门 Agent。请先说明原因，确认后再重试。",
                "viewHint": "看左侧「任务进度」了解谁在做。",
                "toolUpdateTitle": "更新工作状态",
                "toolDispatchTitle": "重新安排工作",
                "toolFailed": "失败了",
                "toolPreparing": "准备中",
                "toolRunning": "正在做",
                "toolDone": "做好了",
                "toolArgs": "参数",
                "noResult": "暂无结果",
                "sessionCount": "个任务",
                "taskBreakdown": "拆成",
                "subtaskCount": "件具体工作",
                "workItems": "分配工作",
                "overview": "进度总览",
                "statusChart": "状态分布",
                "taskChart": "每个任务的进度",
                "backToTop": "回到顶部",
                "jumpToTask": "跳转到任务明细",
                "scopeAll": "当前各会话最新计划汇总",
                "scopeThis": "本计划",
                "vizStageTitle": "分步进度",
                "vizOverall": "总体进度",
                "allPlansHint": "上面是当前各会话最新计划的合计；历史计划不在此汇总，下面每张卡片只统计本计划。",
                "trimNotice": "计划数据过大，部分会话或明细已在服务端省略，当前仅展示子集；缩小范围或会话后再看完整数据。",
                "openHint": "打开左侧「任务进度」看完整安排。",
                "timeNegotiation": "执行时间（无时限）",
                "noTimeLimit": "部门负责人和全球顶尖专家执行无时限；预估仅供参考，不影响完成验收",
                "reasoningEffort": "推理等级",
                "estimateMinutes": "预估时长（仅信息）",
                "negotiatedCeiling": "历史上限（已失效）",
                "derived": "历史派生",
                "negotiatedDeadline": "历史截止（已失效）",
                "startedAtLabel": "开始时间",
                "remaining": "剩余",
                "minutes": "分钟",
                "seconds": "秒",
                "timeExtensions": "历史延期记录（不再生效）",
                "startNotice": "开工预估（仅信息）",
                "timeWarning": "历史时间提示",
                "pendingAdjudication": "历史待裁决标记",
                "pendingAdjudicationHint": "这是旧记录；当前没有执行截止，以真实结果、验收证据或用户取消为准。",
                "noticeChannel": "预告通道",
                "noticeChannelObserved": "已观测到送达",
                "noticeChannelAwaiting": "等待观测",
                "noticeChannelNotObserved": "未观测到送达",
                "reason": "原因",
                "leaderEstimateFull": "全部下属开工预估之和：{minutes} 分钟（{reported}/{expected} 已上报）｜仅用于协调，不构成时间判据",
                "leaderEstimatePartial": "下属开工预估部分和：{minutes} 分钟（{reported}/{expected} 已上报{gaps}）｜未报齐时如实显示部分和，不影响完成验收",
                "leaderEstimateOver": "预估合计 {minutes} 分钟（仅信息，无超时或完成限制）",
                "leaderEstimateMissing": "，缺：{names}",
                "leaderEstimateFailed": "，报送失败：{names}",
            },
            "en": {
                "groupLive": "In progress",
                "groupDone": "Completed",
                "groupEnded": "Ended",
                "groupLiveHint": "Not finished yet — running or about to run",
                "groupDoneHint": "All work finished and wrapped up",
                "groupCollapse": "Collapse",
                "groupExpand": "Expand",
                "groupNeeds": "needs attention",
                "groupLiveEmpty": "No work in progress",
                "groupDoneEmpty": "Nothing completed yet",
                "groupEndedEmpty": "No ended-but-unfinished plans",
                "groupSummary": "Open {open} / done {done} ({pct}% complete)",
                "groupSummaryNoRate": "Open {open} / done {done} (completion rate unavailable)",
                "groupAria": "{title} group: {plans} plan(s), {total} work item(s), {done} done, {pct}% complete. Right now {active} in progress, {blocked} blocked, {pending} not started.",
                "groupAriaEmpty": "{title} group: {plans} plan(s), no work items yet.",
                "groupPlansLabel": "plan(s)",
                "chartGroups": "Plan count and completion",
                "chartOpen": "Open",
                "chartDone": "Completed",
                "chartLive": "Open plans by work item",
                "chartMore": "{n} more open plans not drawn",
                "panel": "Task progress",
                "title": "Task progress at a glance",
                "subtitle": "Plain language: what this is, who is doing it, how far along it is, and what happens next.",
                "helpTitle": "Start with these three",
                "helpWhat": "This task",
                "helpWho": "Who is doing it now",
                "helpWhere": "Where it stopped",
                "helpNext": "What happens next",
                "helpNobody": "Not started yet",
                "helpDone": "Everything is done",
                "helpNextDone": "Nothing next; this task is complete",
                "helpWaitActive": "Wait for this step to finish, then continue",
                "helpNoPlan": "No work has been scheduled yet",
                "nowRemaining": "{n} item(s) left",
                "helpHint": "Team = who does it; work item = one thing to finish; stuck = a person needs to help.",
                "handleBlocked": "Fix first",
                "resumeReady": "Tell the main agent to resume this plan; it continues from the blocked step without re-running finished work",
                "resumeLeft": "resumable",
                "resumeTimes": "times",
                "resumeExhausted": "The automatic resume budget is used up; the main agent has to finish this directly",
                "refresh": "Refresh",
                "updatedAt": "Updated",
                "loading": "Loading task progress…",
                "empty": "No task progress yet",
                "emptyHint": "Send one sentence about what you need; the system will lay out the steps and owners.",
                "error": "Could not load",
                "retry": "Retry",
                "phase": {
                    "pending": "Not started",
                    "planning": "Planning",
                    "clarify": "Waiting for info",
                    "executing": "In progress",
                    "integrating": "Wrapping up",
                    "done": "Done",
                    "blocked": "Stuck",
                    "paused": "Paused (budget spent)",
                    "degraded": "Planning failed",
                    "cancelled": "Cancelled",
                    "superseded": "Taken over by another plan",
                    "ended": "Ended (resumable)"
                },
                "status": {
                    "pending": "Not started",
                    "in_progress": "In progress",
                    "done": "Done",
                    "blocked": "Stuck"
                },
                "handoff": {
                    "open": "Open",
                    "routed": "Assigned",
                    "answered": "Answered",
                    "closed": "No action"
                },
                "handoffs": "Cross-team needs",
                "delegates": "Third tier (experts/members)",
                "delegateExpert": "expert",
                "delegateMember": "member",
                "delegateStatus": {
                    "running": "running",
                    "done": "done",
                    "failed": "failed",
                    "timeout": "timeout",
                    "rejected": "rejected",
                    "blocked": "blocked"
                },
                "delegateCompletionSummary": "Delegate completion: {done}/{total} done",
                "delegateAwaitingSummary": "All delegated experts are done; this row is waiting for the team lead to verify and summarize. “Not finished” here means the summary is not closed, not that the experts failed.",
                "dept": {
                    "engineering": "Engineering",
                    "research": "Research",
                    "design": "Design",
                    "product": "Product",
                    "data": "Data",
                    "qa": "QA",
                    "security": "Security",
                    "devops": "DevOps",
                    "writing": "Writing",
                    "operations": "Operations",
                    "legal": "Legal",
                    "finance": "Finance",
                    "unknown": "Unknown department"
                },
                "stats": {
                    "done": "Done",
                    "blocked": "Stuck",
                    "inProgress": "In progress",
                    "pending": "Not started",
                    "progress": "Overall"
                },
                "steps": "Steps",
                "stepPrefix": "Step",
                "stepSuffix": "",
                "workPrefix": "Work item",
                "who": "Team",
                "person": "Execution role",
                "what": "What to make",
                "how": "How",
                "doneWhen": "How we know it is good",
                "willDeliver": "What it delivers",
                "waitFor": "Waits for",
                "blockedReason": "Why it is stuck",
                "pendingReason": "Why it is not finished yet",
                "lastErrorNote": "Previous attempt's failure (done, kept for the record)",
                "notDeliverable": "Not deliverable yet",
                "notDeliverableHint": "All rows done does not mean deliverable: every row needs checkable evidence. The gaps are listed below.",
                "progressLabel": "Progress",
                "closureReported": "Reported back",
                "closureDone": "Done · not reported",
                "closureAssigned": "Sent · no reply yet",
                "closureAcknowledged": "Acknowledged",
                "closureInstructed": "Instruction sent",
                "closureEscalated": "Needs your call",
                "closureRunning": "Running",
                "closureNoAck": "Instruction not started yet",
                "changePending": "Change request pending",
                "changePendingHint": "Your mid-run change is recorded. This round will not rewrite running work; the plan is replanned from your new requirements as soon as this round ends, so nothing is lost.",
                "closureReplanned": "Replanned",
                "closureReplannedTo": "Replanned → revised {ids}",
                "more": "More detail (optional)",
                "why": "Why it is arranged this way",
                "whyHint": "Find the most important problem first, solve in order, and check after each step before deciding the next one.",
                "advanced": "Technical notes",
                "advancedHint": "These fields are for engineers; a non-technical reader can skip them.",
                "noBlocked": "Nothing is stuck",
                "analysis": "Why it is arranged this way",
                "taskUnderstanding": "What this task means",
                "deliverable": "What you will get",
                "successCriteria": "What good looks like",
                "constraints": "Rules we cannot break",
                "knownFacts": "Confirmed facts",
                "unknowns": "Still unknown",
                "assumptions": "Temporary assumptions",
                "contradictions": "Key difficulty",
                "primaryContradiction": "The most important problem",
                "evidence": "Evidence",
                "whyPrimary": "Why it matters most",
                "secondary": "Other problems",
                "transformation": "What could change it",
                "checkpoint": "Check before moving on",
                "subtasks": "Work items",
                "expandAllWork": "Expand all items",
                "collapseAllWork": "Collapse all items",
                "role": "Execution role",
                "objective": "What to make",
                "method": "How",
                "inputs": "Needed first",
                "outputs": "What it delivers",
                "dependsOn": "Waits for",
                "acceptance": "How we know it is good",
                "risk": "Possible problem",
                "summary": "Result",
                "risks": "Things to watch",
                "likelihood": "Likelihood",
                "level": { "low": "Unlikely", "medium": "Possible", "high": "Likely" },
                "impact": "Impact",
                "mitigation": "How to avoid",
                "trigger": "What triggers it",
                "verification": "How we prove it is right",
                "item": "Check",
                "practiceLoop": "Four working steps",
                "plan": "Plan",
                "do": "Do",
                "check": "Check",
                "act": "Adjust",
                "planId": "Internal ID",
                "degraded": "Planning failed",
                "degradedHint": "No department agents were started. Explain why, confirm, then retry.",
                "viewHint": "Open “Task progress” on the left to see who is doing what.",
                "toolUpdateTitle": "Update work status",
                "toolDispatchTitle": "Arrange the work again",
                "toolFailed": "Failed",
                "toolPreparing": "Preparing",
                "toolRunning": "Running",
                "toolDone": "Done",
                "toolArgs": "Arguments",
                "noResult": "No result yet",
                "sessionCount": "tasks",
                "taskBreakdown": "split into",
                "subtaskCount": "work items",
                "workItems": "Work items",
                "overview": "Progress overview",
                "statusChart": "Status mix",
                "taskChart": "Progress by task",
                "backToTop": "Back to top",
                "jumpToTask": "Jump to task details",
                "scopeAll": "Latest plan per live session",
                "scopeThis": "This plan",
                "vizStageTitle": "Step progress",
                "vizOverall": "Overall progress",
                "allPlansHint": "These totals cover the latest plan in each live session; older plans are not included. Each card below counts only its own plan.",
                "trimNotice": "The plan data was too large, so some sessions or details were omitted on the server; only a subset is shown. Narrow the scope to see the full data.",
                "openHint": "Open “Task progress” on the left for the full plan.",
                "timeNegotiation": "Execution time (no limit)",
                "noTimeLimit": "Department leads and domain experts have no execution time limit; estimates are informational and do not affect acceptance",
                "reasoningEffort": "Reasoning effort",
                "estimateMinutes": "Estimate (informational)",
                "negotiatedCeiling": "Historical ceiling (inactive)",
                "derived": "historical derived value",
                "negotiatedDeadline": "Historical deadline (inactive)",
                "startedAtLabel": "Started at",
                "remaining": "remaining",
                "minutes": "min",
                "seconds": "s",
                "timeExtensions": "Historical extensions (inactive)",
                "startNotice": "Start estimate (informational)",
                "timeWarning": "Historical time notice",
                "pendingAdjudication": "Historical pending-decision marker",
                "pendingAdjudicationHint": "Legacy record only; there is no execution deadline. Results, acceptance evidence, or explicit user cancellation determine completion.",
                "noticeChannel": "Notice channel",
                "noticeChannelObserved": "Delivery observed",
                "noticeChannelAwaiting": "Awaiting observation",
                "noticeChannelNotObserved": "Delivery not observed",
                "reason": "reason",
                "leaderEstimateFull": "Sum of all delegate start estimates: {minutes} min ({reported}/{expected} reported) | Coordination only, not a time criterion",
                "leaderEstimatePartial": "Partial sum of delegate start estimates: {minutes} min ({reported}/{expected} reported{gaps}) | Informational only; incomplete estimates do not affect acceptance",
                "leaderEstimateOver": "Estimate total: {minutes} min (informational; no timeout or completion limit)",
                "leaderEstimateMissing": ", missing: {names}",
                "leaderEstimateFailed": ", delivery failed: {names}",
            }
        };
        function flattenLocale(source, prefix = '', out = {}) {
            for (const [key, value] of Object.entries(source)) {
                const full = prefix ? `${prefix}.${key}` : key;
                if (value && typeof value === 'object' && !Array.isArray(value)) {
                    flattenLocale(value, full, out);
                }
                else {
                    out[full] = String(value);
                }
            }
            return out;
        }
        const CSS = `
.dsh-wp, .dsh-wp *, .dsh-wp *::before, .dsh-wp *::after { box-sizing: border-box; }
.dsh-wp {
  /* User-selected status colors: done = sky blue, in progress = orange. */
  --dsh-wp-done: #0ea5e9;
  --dsh-wp-active: #f97316;
  /* 文本/描边用的自适应色：与主文本色混合，浅色主题自动变深、深色主题自动变浅。
     裸品牌色在白底只有 2.77 / 2.80:1，18px 与 12px 文字都不达标（WCAG 4.5:1）。*/
  /* 兜底：不支持 color-mix 的旧浏览器（Safari <16.2 / Chrome <111）退回主文本色，
     可读性不降级，只是失去色相；支持时由下方 @supports 覆盖为混合色。*/
  --dsh-wp-done-text: var(--dsw-alias-label-primary);
  --dsh-wp-active-text: var(--dsw-alias-label-primary);
  /* T6 — 零依赖完成度环：弧线 #0284c7 在浅 #fafafb 3.93:1 / 深 #1b1c1f 4.16:1（≥3:1 图形对比）；
     底槽用中性灰而不是品牌色，避免「未完成部分」被误读成状态色。 */
  --dsh-wp-done-ink: var(--dsh-wp-done-text);
  --dsh-wp-ring-track: rgba(148,163,184,.30);
  /* 1.5.0 — 进度区图表化：构成条/阶段槽的中性轨道，以及 0% 零轨（≥3:1 图形对比）。 */
  --dsh-wp-track: rgba(148,163,184,.22);
  --dsh-wp-track-strong: rgba(100,116,139,.80);
  min-width: 0;
  width: 100%;
  height: 100%;
  max-height: 100dvh;
  min-height: 0;
  overflow-x: hidden;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior-y: contain;
  touch-action: pan-y;
  scrollbar-gutter: stable;
  container-type: inline-size;
  container-name: dsh-wp;
  padding: clamp(14px, 2.4vw, 24px);
  padding-bottom: calc(24px + env(safe-area-inset-bottom));
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-base);
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-rendering: optimizeLegibility;
}
.dsh-wp > *:not(.dsh-wp-backtop) { max-width: 1080px; margin-left: auto; margin-right: auto; }
.dsh-wp h1, .dsh-wp h2, .dsh-wp h3, .dsh-wp p { margin: 0; }
/* v1.4.0 — status grouping: in progress vs completed */
.dsh-wp-groups { display: flex; flex-direction: column; gap: 18px; }
.dsh-wp-group { border-radius: 16px; padding: 14px 14px 8px; border: 1px solid var(--dsw-alias-line-1, rgba(148,163,184,.22)); background: var(--dsw-alias-bg-elevated, rgba(148,163,184,.05)); position: relative; overflow: hidden; }
.dsh-wp-group::before { content: ''; position: absolute; inset: 0 auto 0 0; width: 4px; }
.dsh-wp-group--live::before { background: linear-gradient(180deg, #fb923c, #f97316); }
.dsh-wp-group--done::before { background: linear-gradient(180deg, #38bdf8, #0284c7); }
.dsh-wp-group--ended::before { background: linear-gradient(180deg, #94a3b8, #64748b); }
/* T6 — 组头多出一行完成度摘要，底部内边距 10px → 6px，两组仍在同一屏内读完。 */
.dsh-wp-group-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 4px 6px 8px; }
.dsh-wp-group-head--btn { width: 100%; min-height: 44px; background: none; border: 0; color: inherit; font: inherit; text-align: left; cursor: pointer; touch-action: manipulation; border-radius: 10px; -webkit-tap-highlight-color: transparent; }
.dsh-wp-group-head--btn:hover .dsh-wp-group-chevron,
.dsh-wp-group-head--btn:focus-visible .dsh-wp-group-chevron { border-color: var(--dsw-alias-label-secondary); }
.dsh-wp-group-head--btn:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: 2px; }
/* 折叠 chevron：向下=已展开，向右=已折叠（形状编码，不依赖颜色） */
.dsh-wp-group-chevron { flex: none; width: 7px; height: 7px; border-right: 1.5px solid var(--dsw-alias-label-tertiary, #9ca3af); border-bottom: 1.5px solid var(--dsw-alias-label-tertiary, #9ca3af); transform: rotate(45deg); transition: transform .16s ease; }
.dsh-wp-group--folded .dsh-wp-group-chevron { transform: rotate(-45deg); }
/* 折叠态不再给副行降透明度：opacity:.75 会把浅色副行压到 2.45:1，折叠提示由旋转后的 chevron 承担。 */
@media (prefers-reduced-motion: reduce) { .dsh-wp-group-chevron { transition: none; } }
/* T6 — 组头完成度环：一个内联 SVG（底槽圆 + 弧线圆），零依赖、无 canvas、无第三方库。
   环是纯装饰（aria-hidden），百分比同时以文字出现在下一行摘要里，所以不依赖颜色也能读。 */
.dsh-wp-group-ring { position: relative; width: 44px; height: 44px; flex: none; margin-left: auto; display: inline-grid; place-items: center; }
.dsh-wp-group-ring svg { position: absolute; inset: 0; display: block; }
.dsh-wp-group-ring-track { stroke: var(--dsh-wp-ring-track, rgba(148,163,184,.30)); }
/* 1.5.0 — 0% 不等于「没有图」：零轨加粗到 ≥3:1（rgba(100,116,139,.80)），
   环仍然看得见；「暂无数据」保持细轨 + 「—」，两种状态在视觉上不是一回事。 */
.dsh-wp-group-ring[data-zero="true"] .dsh-wp-group-ring-track { stroke: var(--dsh-wp-track-strong); }
.dsh-wp-group-ring[data-zero="true"] .dsh-wp-group-ring-label { font-size: 12px; font-weight: 800; }
.dsh-wp-group-ring-arc { stroke: var(--dsh-wp-done-ink, #0284c7); transition: stroke-dasharray .28s ease; }
.dsh-wp-group-ring-label { position: relative; font-size: 11px; font-weight: 700; line-height: 1; letter-spacing: -.2px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-primary, #0f172a); }
@media (prefers-reduced-motion: reduce) { .dsh-wp-group-ring-arc { transition: none; } }
.dsh-wp-group-dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
.dsh-wp-group--live .dsh-wp-group-dot { background: #f97316; box-shadow: 0 0 0 4px rgba(249,115,22,.16); animation: dsh-wp-pulse 1.8s ease-in-out infinite; }
.dsh-wp-group--done .dsh-wp-group-dot { background: #0ea5e9; box-shadow: 0 0 0 4px rgba(14,165,233,.14); }
/* [1.6.0] 已结束：灰点、不脉冲——"没有东西在跑"这件事不允许用动画表达。 */
.dsh-wp-group--ended .dsh-wp-group-dot { background: #94a3b8; box-shadow: 0 0 0 4px rgba(148,163,184,.16); }
.dsh-wp-group-title { font-size: 15px; font-weight: 700; letter-spacing: .2px; color: var(--dsw-alias-label-primary, #0f172a); }
/* 设计稿 §6.1：橙 #f97316 / 白 ≈2.8:1、蓝 #0ea5e9 / 白 ≈2.77:1，均不足 4.5:1，
   15px 粗体也不算法定「大字号」，所以组头一律用主文本色；品牌色只做「面」——
   圆点、卡片左栏，以及计数徽章 14% 底色（文字仍是主文本色，浅/深主题同源）。
   状态区分同时有文字（进行中/已完成）与形状（左栏、折叠 chevron），不依赖颜色。 */
.dsh-wp-group-count { min-width: 22px; padding: 0 7px; height: 20px; border-radius: 999px; font-size: 12px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-primary, #0f172a); font-variant-numeric: tabular-nums; }
.dsh-wp-group--live .dsh-wp-group-count { background: rgba(249,115,22,.14); box-shadow: inset 0 0 0 1px rgba(249,115,22,.34); }
.dsh-wp-group--done .dsh-wp-group-count { background: rgba(14,165,233,.14); box-shadow: inset 0 0 0 1px rgba(14,165,233,.34); }
.dsh-wp-group--ended .dsh-wp-group-count { background: rgba(148,163,184,.16); box-shadow: inset 0 0 0 1px rgba(148,163,184,.36); }
/* WCAG AA：错误色叠 12% 红底后，浅色 #ec1313 只有 3.70:1；与主文本色混合 20%
   让浅色变深、深色变浅，两套主题都 ≥4.5:1（实测 5.16:1 / 5.67:1）。 */
.dsh-wp-group-alert { font-size: 12px; font-weight: 650; color: var(--dsw-alias-state-error-primary, #ef4444); color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 80%, var(--dsw-alias-label-primary, #0f172a) 20%); background: rgba(239,68,68,.12); padding: 1px 8px; border-radius: 999px; }
/* T6 — 组头完成度摘要：先给纯文本「进行中 N / 已完成 M（完成率 x%）」，
   不点开、不看颜色也能读出进度。flex-basis:100% 让它独占一整行——
   窄面板（≈292px 内容宽）下只截断摘要自身（省略号 + title 全文），
   组名、计数徽章、完成度环都不被挤走；读屏由组头按钮的 aria-label 念完整句。 */
.dsh-wp-group-sub { flex: 0 0 100%; margin-left: 0; min-width: 0; font-size: 12px; line-height: 1.45; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--dsw-alias-label-secondary, #475569); font-variant-numeric: tabular-nums; }
.dsh-wp-group-body { display: flex; flex-direction: column; gap: 10px; padding-bottom: 6px; }
.dsh-wp-group-body--folded { display: none; }
/* 已完成的降级感由蓝色左栏 + 组头文案承担；不再整组 opacity:.8——
   它会把浅色次要文字压到 3.61:1、三级文字压到 2.64:1，直接破坏正文可读性。 */
.dsh-wp-group-empty { padding: 12px 4px 18px; font-size: 13px; color: var(--dsw-alias-label-secondary, #64748b); }
.dsh-wp-charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin: 2px 0 2px; }
.dsh-wp-chart-card { border-radius: 16px; padding: 12px 14px 10px; border: 1px solid var(--dsw-alias-line-1, rgba(148,163,184,.22)); background: linear-gradient(180deg, rgba(148,163,184,.10), rgba(148,163,184,.02)); min-width: 0; }
.dsh-wp-chart-title { font-size: 12px; font-weight: 650; letter-spacing: .3px; color: var(--dsw-alias-label-secondary, #cbd5e1); margin-bottom: 6px; }
.dsh-wp-chart-canvas { position: relative; height: 200px; min-width: 0; }
/* 图表就绪前不占位、就绪后隐去 fallback；两者互斥，避免叠影 */
.dsh-wp-charts--fallback .dsh-wp-chart-canvas { display: none; }
.dsh-wp-charts--ready .dsh-wp-fallback { display: none; }
.dsh-wp-fallback { display: flex; flex-direction: column; gap: 10px; padding: 8px 2px 6px; }
.dsh-wp-fallback-bar { display: flex; height: 16px; border-radius: 999px; overflow: hidden; background: rgba(148,163,184,.18); }
.dsh-wp-fallback-live { background: linear-gradient(90deg, #fb923c, #f97316); transition: width .5s ease; }
.dsh-wp-fallback-done { background: linear-gradient(90deg, #38bdf8, #0284c7); transition: width .5s ease; }
.dsh-wp-fallback-legend { display: flex; gap: 16px; font-size: 12px; color: var(--dsw-alias-label-secondary, #cbd5e1); }
.dsh-wp-fallback-legend span { display: inline-flex; align-items: center; gap: 6px; }
.dsh-wp-fallback-key { width: 9px; height: 9px; border-radius: 50%; display: inline-block; }
.dsh-wp-fallback-key--live { background: #f97316; }
.dsh-wp-fallback-key--done { background: #0ea5e9; }
@keyframes dsh-wp-pulse { 0%,100% { box-shadow: 0 0 0 4px rgba(249,115,22,.16); } 50% { box-shadow: 0 0 0 7px rgba(249,115,22,.05); } }
@media (prefers-reduced-motion: reduce) { .dsh-wp-group--live .dsh-wp-group-dot { animation: none; } }

.dsh-wp-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  margin-bottom: 16px;
}
.dsh-wp-header > div { flex: 1 1 220px; min-width: 0; }
.dsh-wp-title { font-size: clamp(18px, 2.2vw, 23px); font-weight: 700; line-height: 1.3; letter-spacing: -0.01em; }
.dsh-wp-subtitle { margin-top: 4px; font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-secondary); max-width: 72ch; }
.dsh-wp-guide {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 12px 14px;
  margin-bottom: 14px;
}
.dsh-wp-guide-title { font-weight: 650; margin-bottom: 8px; }
.dsh-wp-guide-body {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr));
  gap: 10px;
  margin-top: 8px;
}
.dsh-wp-guide-row {
  min-width: 0;
  padding: 9px 11px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
}
.dsh-wp-guide-label { color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 600; }
.dsh-wp-guide-value { min-width: 0; margin-top: 3px; font-size: 13.5px; line-height: 1.5; overflow-wrap: anywhere; }
.dsh-wp-guide-hint { margin-top: 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; overflow-wrap: anywhere; }
.dsh-wp-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin-top: 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.45; }
.dsh-wp-header .dsh-wp-meta > span { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); padding: 2px 8px; border-radius: 6px; font-variant-numeric: tabular-nums; }
.dsh-wp-scope-note { margin: 8px 0 12px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.55; }
.dsh-wp-button {
  flex: 0 0 auto;
  min-height: 44px;
  min-width: 44px;
  padding: 8px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  transition: background-color 140ms ease;
}
.dsh-wp-button:hover { background: var(--dsw-alias-bg-layer-2); }
.dsh-wp-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
/* [T4] 回到顶部：sticky 的包含块与粘附视口就是 .dsh-wp 的 padding box，
   钉住的是面板可视区右下角。禁止 fixed（钉到浏览器视口）与 absolute
   （随内容滚走）。始终挂载、用 visibility 藏显，避免显隐改变 scrollHeight。 */
.dsh-wp-backtop {
  position: sticky;
  bottom: 16px;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  margin: 12px 0 0 auto;
  padding: 0;
  border-radius: 50%;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  touch-action: manipulation;
  visibility: hidden;
  box-shadow: 0 2px 8px rgba(15,23,42,.18);
}
.dsh-wp-backtop[data-visible="true"], .dsh-wp-backtop:focus-within { visibility: visible; }
.dsh-wp-backtop:hover { background: var(--dsw-alias-bg-layer-2); }
.dsh-wp-backtop:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-wp-banner {
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  border-radius: 12px;
  padding: 12px 14px;
  margin-bottom: 14px;
  overflow-wrap: anywhere;
}
.dsh-wp-banner--error { border-color: var(--dsw-alias-state-error-primary); }
.dsh-wp-banner--degraded { border-color: var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-layer-2); }
.dsh-wp-empty {
  border: 1px dashed var(--dsw-alias-border-l2);
  border-radius: 14px;
  padding: 28px 18px;
  text-align: center;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
.dsh-wp-statbar {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  border-radius: 14px;
  overflow: hidden;
  margin-bottom: 16px;
}
.dsh-wp-stat {
  min-width: 0;
  padding: 12px 14px;
  border-left: 1px solid var(--dsw-alias-border-l1);
}
.dsh-wp-stat:first-child { border-left: 0; }
.dsh-wp-stat-value { font-size: clamp(18px, 2.2vw, 22px); line-height: 1.25; font-weight: 700; font-variant-numeric: tabular-nums; }
.dsh-wp-stat-label { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 500; letter-spacing: 0.01em; overflow-wrap: anywhere; }
.dsh-wp-stat--done .dsh-wp-stat-value { color: var(--dsh-wp-done-text); }
.dsh-wp-stat--active .dsh-wp-stat-value { color: var(--dsh-wp-active-text); }
.dsh-wp-stat--tasks .dsh-wp-stat-value { color: var(--dsw-alias-brand-primary); }
.dsh-wp-stat--blocked .dsh-wp-stat-value { color: var(--dsw-alias-state-error-primary); }
/* Visual overview: one status donut plus one progress bar per task. Uses only
   the live alias tokens and no chart dependency, so the page stays light. */
.dsh-wp-overview {
  display: grid;
  grid-template-columns: minmax(210px, 0.82fr) minmax(0, 1.38fr);
  gap: 14px;
  margin-bottom: 16px;
}
.dsh-wp-chart-card {
  min-width: 0;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  border-radius: 14px;
  padding: 12px 14px;
  overflow-wrap: anywhere;
}
.dsh-wp-chart-card .dsh-wp-section-title { margin-top: 0; }
.dsh-wp-donut-wrap {
  position: relative;
  width: 132px;
  max-width: 100%;
  aspect-ratio: 1;
  margin: 6px auto 10px;
}
.dsh-wp-donut { display: block; width: 100%; height: 100%; }
.dsh-wp-donut-center {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 1px;
  pointer-events: none;
  text-align: center;
}
.dsh-wp-donut-center strong { font-size: 24px; line-height: 1.1; font-variant-numeric: tabular-nums; }
.dsh-wp-donut-center span { color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dsh-wp-legend { display: flex; flex-wrap: wrap; gap: 5px 12px; justify-content: center; }
.dsh-wp-legend-item { display: inline-flex; align-items: center; gap: 5px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-wp-legend-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; }
.dsh-wp-bar-row { min-width: 0; }
.dsh-wp-bar-row + .dsh-wp-bar-row { margin-top: 8px; }
.dsh-wp-bar-button {
  display: block;
  width: 100%;
  margin: 0;
  min-height: 44px;
  padding: 9px 10px;
  border: 1px solid transparent;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
  border-radius: 10px;
  transition: background-color 140ms ease, border-color 140ms ease;
}
.dsh-wp-bar-button:hover { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l1); }
.dsh-wp-bar-button:active { background: var(--dsw-alias-bg-layer-2); }
.dsh-wp-bar-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-wp-session { scroll-margin-top: 72px; }
.dsh-wp-bar-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; min-width: 0; }
.dsh-wp-bar-title { min-width: 0; font-weight: 600; font-size: 13.5px; line-height: 1.4; overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.dsh-wp-bar-value { flex: 0 0 auto; color: var(--dsw-alias-label-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.dsh-wp-bar-track {
  height: 8px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
  margin-top: 4px;
}
.dsh-wp-bar-fill { height: 100%; border-radius: 999px; background: var(--dsh-wp-active); transition: width 240ms ease; }
.dsh-wp-bar-fill--done { background: var(--dsh-wp-done); }
.dsh-wp-bar-fill--blocked { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-bar-fill--warn { background: var(--dsw-alias-state-warn-primary); }
.dsh-wp-bar-fill--idle { background: var(--dsw-alias-state-idle-primary); }
.dsh-wp-bar-meta { display: flex; justify-content: space-between; gap: 8px; margin-top: 3px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.dsh-wp-mini {
  display: inline-block;
  width: 54px;
  height: 5px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
  vertical-align: middle;
}
.dsh-wp-mini-fill { display: block; height: 100%; border-radius: 999px; background: var(--dsh-wp-active); }
.dsh-wp-mini-fill--done { background: var(--dsh-wp-done); }
.dsh-wp-mini-fill--blocked { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-mini-fill--warn { background: var(--dsw-alias-state-warn-primary); }
.dsh-wp-mini-fill--idle { background: var(--dsw-alias-state-idle-primary); }
/* ── 1.5.0 计划卡进度图表（用户诉求：画圈处必须一眼可读）─────────────────
   四层信号同时存在，任何一层失效都还能读出进度，且都不依赖颜色：
   ① 44px 环：图形比例；0% 时轨道加粗仍可见，不画弧（避免圆头端点留下小点）。
   ② 24px 百分比：主文本色，浅色底 17:1；「—」表示分母为 0，绝不写 NaN。
   ③ 整行四段构成条：按件数分宽；0% 时是一条完整的灰色「还没开始」，
      这也是「整条灰＝都还没开始」的图形解释。
   ④ 11px 状态图例 + 一行「现在在做什么」+ 6px 阶段步进条。
   数据只来自既有 session.stats / stages / statuses：无新接口、无依赖、无定时器。 */
.dsh-wp-session-collapse .dsh-wp-collapse-meta { flex: 1 1 100%; display: block; margin-top: 6px; }
.dsh-wp-planviz {
  display: grid;
  grid-template-columns: 44px minmax(0, 1fr);
  grid-template-areas: "ring head" "bar bar" "legend legend" "step step";
  column-gap: 10px;
  row-gap: 6px;
  width: 100%;
  min-width: 0;
}
.dsh-wp-planviz-ring { grid-area: ring; position: relative; width: 44px; height: 44px; display: inline-grid; place-items: center; }
.dsh-wp-planviz-ring svg { position: absolute; inset: 0; display: block; }
.dsh-wp-planring-track { stroke: var(--dsh-wp-track); }
.dsh-wp-planring-arc { stroke: var(--dsh-wp-done-ink); transition: stroke-dasharray .28s ease; }
.dsh-wp-planviz-ring[data-zero="true"] .dsh-wp-planring-track { stroke: var(--dsh-wp-track-strong); }
.dsh-wp-planviz-head { grid-area: head; display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; min-width: 0; }
.dsh-wp-planviz-pct { font-size: 24px; font-weight: 700; line-height: 1.15; letter-spacing: -.4px; color: var(--dsw-alias-label-primary, #0f172a); font-variant-numeric: tabular-nums; }
.dsh-wp-planviz-scope { min-width: 0; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary, #475569); font-variant-numeric: tabular-nums; }
.dsh-wp-planviz-alarm { font-size: 11px; font-weight: 650; padding: 1px 7px; border-radius: 999px; color: var(--dsw-alias-state-error-primary, #ef4444); color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #ef4444) 80%, var(--dsw-alias-label-primary, #0f172a) 20%); background: rgba(239,68,68,.12); }
.dsh-wp-planviz-now { flex: 1 1 100%; display: flex; align-items: center; gap: 6px; min-width: 0; font-size: 12px; color: var(--dsw-alias-label-secondary, #475569); }
.dsh-wp-planviz-now-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.dsh-wp-planviz[data-state="active"] .dsh-wp-planviz-now-dot { background: var(--dsh-wp-active); }
.dsh-wp-planviz[data-state="done"] .dsh-wp-planviz-now-dot { background: var(--dsh-wp-done); }
.dsh-wp-planviz[data-state="blocked"] .dsh-wp-planviz-now-dot { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-planviz-now-text { min-width: 0; overflow-wrap: anywhere; line-height: 1.45; }
.dsh-wp-planviz-bar { grid-area: bar; display: flex; align-items: stretch; gap: 2px; height: 8px; border-radius: 999px; background: var(--dsh-wp-track); overflow: hidden; }
.dsh-wp-planviz-seg { flex: 1 1 0; min-width: 4px; height: 100%; border-radius: 999px; }
.dsh-wp-planviz-seg[data-kind="done"] { background: var(--dsh-wp-done); }
.dsh-wp-planviz-seg[data-kind="active"] { background: var(--dsh-wp-active); }
.dsh-wp-planviz-seg[data-kind="blocked"] { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-planviz-seg[data-kind="pending"] { background: var(--dsw-alias-state-idle-primary); }
.dsh-wp-planviz-legend { grid-area: legend; display: flex; flex-wrap: wrap; gap: 2px 10px; font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #475569); font-variant-numeric: tabular-nums; }
.dsh-wp-planviz-legend-item { display: inline-flex; align-items: center; gap: 4px; }
.dsh-wp-planviz-legend-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.dsh-wp-planviz-legend-item[data-kind="done"] .dsh-wp-planviz-legend-dot { background: var(--dsh-wp-done); }
.dsh-wp-planviz-legend-item[data-kind="active"] .dsh-wp-planviz-legend-dot { background: var(--dsh-wp-active); }
.dsh-wp-planviz-legend-item[data-kind="blocked"] .dsh-wp-planviz-legend-dot { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-stepper { grid-area: step; display: flex; gap: 3px; min-width: 0; }
.dsh-wp-stepper-seg { position: relative; flex: 1 1 0; min-width: 0; height: 6px; border-radius: 999px; background: var(--dsh-wp-track); overflow: hidden; }
.dsh-wp-stepper-seg[data-tone="pending"] { background: transparent; border: 1px dashed var(--dsh-wp-track-strong); }
.dsh-wp-stepper-seg[data-tone="blocked"] { box-shadow: inset 0 0 0 1px var(--dsw-alias-state-error-primary); }
.dsh-wp-stepper-seg[data-current="true"] { outline: 1.5px solid var(--dsh-wp-active-text); outline-offset: 1px; }
.dsh-wp-stepper-fill { display: block; height: 100%; border-radius: 999px; background: var(--dsh-wp-active); }
.dsh-wp-stepper-seg[data-tone="done"] .dsh-wp-stepper-fill { background: var(--dsh-wp-done); }
.dsh-wp-stepper-seg[data-tone="blocked"] .dsh-wp-stepper-fill { background: var(--dsw-alias-state-error-primary); }
@media (prefers-reduced-motion: reduce) { .dsh-wp-planring-arc { transition: none; } }
/* 短屏（纵向更紧）：先撤图例与阶段条，保住环 + 百分比 + 构成条 + 当前步骤。 */
@media (max-height: 720px) and (max-width: 600px) {
  .dsh-wp-planviz-legend, .dsh-wp-stepper { display: none; }
}
/* 展开态「分步进度」：替换旧的计划级进度条，保留加权进度并给出逐阶段分解。 */
.dsh-wp-planoverview { margin: 12px 0 4px; padding: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-2); display: grid; gap: 8px; }
.dsh-wp-planoverview-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary, #475569); }
.dsh-wp-planoverview-title { font-size: 12px; font-weight: 650; letter-spacing: .2px; }
.dsh-wp-planoverview-stats { display: flex; flex-wrap: wrap; gap: 4px 10px; font-size: 12px; color: var(--dsw-alias-label-secondary, #475569); font-variant-numeric: tabular-nums; }
.dsh-wp-planrows { display: grid; }
/*
 * [1.12.0] 「分步进度」每一行都是一个可点击的 disclosure（默认收起）。
 *
 * 收起态必须与改造前逐项一致：状态点、第 N 步：名称、进度条、done/total、
 * 状态词；只多一个折叠指示箭头。展开按钮本身是原生 <button>，44px 触控高度，
 * aria-expanded/aria-controls 由组件绑定，不复用 Collapse 的外层卡片留白。
 */
.dsh-wp-planrow { display: block; min-width: 0; border-top: 1px solid var(--dsw-alias-border-l1); }
.dsh-wp-planrow:first-child { border-top: 0; }
.dsh-wp-planrow[data-current="true"] { background: rgba(249,115,22,.06); border-radius: 8px; }
.dsh-wp-planrow-toggle {
  display: grid;
  grid-template-columns: 9px 7px minmax(0, 1fr) 56px auto auto;
  grid-template-areas: "chev dot name bar count state";
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 44px;
  padding: 6px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
  -webkit-tap-highlight-color: transparent;
}
.dsh-wp-planrow-toggle:hover { background: rgba(148,163,184,.10); }
.dsh-wp-planrow-toggle:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-wp-planrow-chevron {
  grid-area: chev;
  justify-self: center;
  width: 8px;
  height: 8px;
  border-right: 2px solid var(--dsw-alias-label-secondary, #475569);
  border-bottom: 2px solid var(--dsw-alias-label-secondary, #475569);
  transform: rotate(-45deg);
  transition: transform 160ms ease;
}
.dsh-wp-planrow[data-open="true"] .dsh-wp-planrow-chevron { transform: rotate(45deg); }
.dsh-wp-planrow-dot { grid-area: dot; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.dsh-wp-planrow[data-tone="done"] .dsh-wp-planrow-dot { background: var(--dsh-wp-done); }
.dsh-wp-planrow[data-tone="active"] .dsh-wp-planrow-dot { background: var(--dsh-wp-active); }
.dsh-wp-planrow[data-tone="blocked"] .dsh-wp-planrow-dot { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-planrow-name { grid-area: name; min-width: 0; font-size: 13px; font-weight: 600; line-height: 1.4; color: var(--dsw-alias-label-primary, #0f172a); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-wp-planrow-bar { grid-area: bar; display: block; height: 5px; border-radius: 999px; background: var(--dsh-wp-track); overflow: hidden; }
.dsh-wp-planrow-fill { display: block; height: 100%; border-radius: 999px; background: var(--dsh-wp-active); }
.dsh-wp-planrow[data-tone="done"] .dsh-wp-planrow-fill { background: var(--dsh-wp-done); }
.dsh-wp-planrow[data-tone="blocked"] .dsh-wp-planrow-fill { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-planrow-count { grid-area: count; font-size: 12px; color: var(--dsw-alias-label-secondary, #475569); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dsh-wp-planrow-state { grid-area: state; font-size: 11px; color: var(--dsw-alias-label-secondary, #475569); white-space: nowrap; }
.dsh-wp-planrow-panel { padding: 2px 8px 12px 26px; min-width: 0; }
.dsh-wp-planrow-panel[hidden] { display: none; }
.dsh-wp-planrow-detail { display: grid; gap: 6px; font-size: 12.5px; color: var(--dsw-alias-label-secondary, #475569); overflow-wrap: anywhere; }
.dsh-wp-planrow-goal, .dsh-wp-planrow-checkpoint { line-height: 1.5; }
.dsh-wp-planrow-goal strong, .dsh-wp-planrow-checkpoint strong { color: var(--dsw-alias-label-primary, #0f172a); font-weight: 600; }
.dsh-wp-planrow-tasks { list-style: none; margin: 4px 0 0; padding: 0; display: grid; gap: 6px; }
.dsh-wp-planrow-task { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; min-width: 0; padding: 4px 0; border-bottom: 1px dashed rgba(148,163,184,.18); }
.dsh-wp-planrow-task:last-child { border-bottom: 0; padding-bottom: 0; }
.dsh-wp-planrow-task-dot { flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
.dsh-wp-planrow-task[data-status="done"] .dsh-wp-planrow-task-dot { background: var(--dsh-wp-done); }
.dsh-wp-planrow-task[data-status="in_progress"] .dsh-wp-planrow-task-dot { background: var(--dsh-wp-active); }
.dsh-wp-planrow-task[data-status="blocked"] .dsh-wp-planrow-task-dot { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-planrow-task-title { min-width: 0; color: var(--dsw-alias-label-primary, #0f172a); }
.dsh-wp-planrow-task-dept { color: var(--dsw-alias-label-secondary, #475569); }
.dsh-wp-planrow-task-state { margin-left: auto; white-space: nowrap; }
@media (prefers-reduced-motion: reduce) { .dsh-wp-planrow-chevron { transition: none; } }
.dsh-wp-sessions { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-items: start; }
.dsh-wp-session {
  min-width: 0;
  border: 1px solid var(--dsw-alias-border-l1);
  border-top: 3px solid var(--dsh-wp-active);
  background: var(--dsw-alias-bg-layer-1);
  border-radius: 16px;
  padding: 16px;
  overflow-wrap: anywhere;
}
.dsh-wp-session.dsh-wp-tone-done { border-top-color: var(--dsh-wp-done); }
.dsh-wp-session.dsh-wp-tone-blocked { border-top-color: var(--dsw-alias-state-error-primary); }
.dsh-wp-session.dsh-wp-tone-warn { border-top-color: var(--dsw-alias-state-warn-primary); }

/* ── 1.4.1 视觉精修：只加细节，不改信息结构 ─────────────────────────────
   原则（对齐设计稿 §6.4）：
   1) 颜色不做唯一编码：组别另有位置、圆点、对勾/chevron、文案与形状；
   2) 所有数字用等宽数字（tabular-nums），列与列之间对得齐；
   3) 只有装饰性元素（发光、渐变、过渡）参与动效，且尊重 reduced-motion。 */
.dsh-wp-group { box-shadow: 0 1px 0 rgba(255,255,255,.03) inset, 0 10px 26px -18px rgba(15,23,42,.55); }
/* 组左栏：4px 竖向强调条，是「位置+形状」编码，不依赖颜色也能看出分区 */
.dsh-wp-group::before { content: ''; position: absolute; left: 0; top: 14px; bottom: 14px; width: 3px; border-radius: 0 3px 3px 0; opacity: .9; }
.dsh-wp-group--live::before { background: linear-gradient(180deg, #fbbf24, #ea580c); }
.dsh-wp-group--done::before { background: linear-gradient(180deg, #7dd3fc, #0369a1); }
.dsh-wp-group--ended::before { background: linear-gradient(180deg, #cbd5e1, #94a3b8); }
.dsh-wp-group--done { opacity: .97; }
.dsh-wp-group-head--btn { transition: background-color .16s ease; }
.dsh-wp-group-head--btn:hover { background: rgba(148,163,184,.10); }
.dsh-wp-group-count { font-variant-numeric: tabular-nums; }
.dsh-wp-group-sub { font-variant-numeric: tabular-nums; }
/* 图表卡：标题左侧一枚小色块，和环形图/条形图配色呼应 */
.dsh-wp-chart-title { display: flex; align-items: center; gap: 7px; }
.dsh-wp-chart-title::before { content: ''; width: 9px; height: 9px; border-radius: 3px; flex: none;
  background: linear-gradient(135deg, #fbbf24, #ea580c); }
.dsh-wp-chart-card + .dsh-wp-chart-card .dsh-wp-chart-title::before,
.dsh-wp-chart-card:nth-of-type(2) .dsh-wp-chart-title::before { background: linear-gradient(135deg, #7dd3fc, #0369a1); }
@media (prefers-reduced-motion: reduce) {
  .dsh-wp-group-head--btn { transition: none; }
  .dsh-wp-charts, .dsh-wp-chart-canvas { animation: none !important; }
}
.dsh-wp-session-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px; }
.dsh-wp-session-title { font-size: 16px; font-weight: 650; min-width: 0; }
.dsh-wp-pills { display: flex; flex-wrap: wrap; gap: 6px; }
.dsh-wp-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.dsh-wp-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; background: var(--dsw-alias-state-idle-primary); }
.dsh-wp-tone-done .dsh-wp-dot, .dsh-wp-dot--done { background: var(--dsh-wp-done); }
.dsh-wp-tone-active .dsh-wp-dot, .dsh-wp-dot--in_progress { background: var(--dsh-wp-active); }
.dsh-wp-pill.dsh-wp-tone-done { color: var(--dsh-wp-done-text); }
.dsh-wp-pill.dsh-wp-tone-active { color: var(--dsh-wp-active-text); }
.dsh-wp-tone-blocked .dsh-wp-dot, .dsh-wp-dot--blocked { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-tone-warn .dsh-wp-dot, .dsh-wp-dot--degraded { background: var(--dsw-alias-state-warn-primary); }
.dsh-wp-progress {
  height: 8px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
  margin: 10px 0 6px;
}
.dsh-wp-progress-fill { height: 100%; border-radius: 999px; background: var(--dsh-wp-active); transition: width 240ms ease; }
.dsh-wp-progress-fill--done { background: var(--dsh-wp-done); }
.dsh-wp-progress-fill--blocked { background: var(--dsw-alias-state-error-primary); }
.dsh-wp-progress-meta { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-wp-departments { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.dsh-wp-section { margin-top: 14px; }
.dsh-wp-section-title { font-size: 13px; font-weight: 650; color: var(--dsw-alias-label-secondary); margin-bottom: 8px; text-transform: none; }
.dsh-wp-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap: 8px; }
.dsh-wp-field { min-width: 0; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); border-radius: 10px; padding: 8px 10px; }
.dsh-wp-field-label { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-wp-field-value { margin-top: 2px; overflow-wrap: anywhere; }
.dsh-wp-list { margin: 0; padding-left: 18px; overflow-wrap: anywhere; }
.dsh-wp-list li + li { margin-top: 3px; }
.dsh-wp-stage {
  margin-top: 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-left: 3px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  padding: 12px;
  background: var(--dsw-alias-bg-base);
  min-width: 0;
}
.dsh-wp-stage.dsh-wp-tone-done { border-left-color: var(--dsh-wp-done); }
.dsh-wp-stage.dsh-wp-tone-active { border-left-color: var(--dsh-wp-active); }
.dsh-wp-stage.dsh-wp-tone-blocked { border-left-color: var(--dsw-alias-state-error-primary); }
.dsh-wp-stage-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 8px; }
.dsh-wp-stage-title { font-weight: 650; }
.dsh-wp-stage-brief {
  display: grid;
  gap: 6px;
  margin-bottom: 4px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
  font-size: 13px;
  line-height: 1.55;
}
.dsh-wp-stage-goal { color: var(--dsw-alias-label-primary); margin-top: 0; overflow-wrap: anywhere; }
.dsh-wp-checkpoint { margin-top: 0; color: var(--dsw-alias-label-secondary); font-size: 12.5px; overflow-wrap: anywhere; }
.dsh-wp-subtask {
  margin-top: 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-left: 3px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  min-width: 0;
}
.dsh-wp-subtask.dsh-wp-tone-done { border-left-color: var(--dsh-wp-done); }
.dsh-wp-subtask.dsh-wp-tone-active { border-left-color: var(--dsh-wp-active); }
.dsh-wp-subtask.dsh-wp-tone-blocked { border-left-color: var(--dsw-alias-state-error-primary); }
.dsh-wp-subtask-collapse .dsh-wp-collapse-toggle {
  width: 100%;
  min-height: 46px;
  padding: 10px 12px;
  border: 0;
  border-radius: 7px 9px 9px 7px;
  background: transparent;
  -webkit-tap-highlight-color: transparent;
}
.dsh-wp-subtask-collapse .dsh-wp-collapse-toggle:hover { background: rgba(148,163,184,.10); }
.dsh-wp-subtask-collapse .dsh-wp-collapse-toggle:active { background: rgba(148,163,184,.16); }
.dsh-wp-subtask-collapse .dsh-wp-collapse-toggle:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.dsh-wp-subtask-collapse[data-open="true"] .dsh-wp-collapse-toggle { border-bottom-left-radius: 0; border-bottom-right-radius: 0; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dsh-wp-subtask-panel { margin-top: 0; padding: 10px 12px 12px; }
.dsh-wp-subtask-panel > .dsh-wp-subtask-body:first-child { margin-top: 0; }
.dsh-wp-subtask-pct { font-variant-numeric: tabular-nums; font-weight: 600; color: var(--dsh-wp-active-text); }
.dsh-wp-subtask-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 10px;
}
.dsh-wp-subtask-toolbar-label { font-size: 12px; font-weight: 650; color: var(--dsw-alias-label-secondary); }
.dsh-wp-subtask-bulk-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  padding: 6px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  touch-action: manipulation;
}
.dsh-wp-subtask-bulk-btn:hover { background: rgba(148,163,184,.12); }
.dsh-wp-subtask-bulk-btn:active { background: rgba(148,163,184,.20); }
.dsh-wp-subtask-bulk-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-wp-subtask-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; }
.dsh-wp-subtask-title { font-weight: 600; min-width: 0; }
.dsh-wp-subtask-meta { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-wp-subtask-body { display: grid; gap: 8px; margin-top: 8px; font-size: 13.5px; line-height: 1.6; }
.dsh-wp-subtask-body > div { margin-top: 0; }
.dsh-wp-subtask-callout { margin-top: 8px; padding: 9px 11px; border-radius: 8px; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.dsh-wp-subtask-callout--summary { background: rgba(14,165,233,.06); border: 1px solid rgba(14,165,233,.20); }
.dsh-wp-subtask-callout--error { background: rgba(239,68,68,.08); border: 1px solid rgba(239,68,68,.24); }
/* [2.2.0][T3/O-2a][O-3b][O-4c] 时长协商信息块：预估 / 协商上限 / 延期 / 开工预告 / 预警 / 通道。
   只做展示，全部由服务端状态行与计划定义提供；字段缺失时整块不渲染（降级不报错）。 */
.dsh-wp-time { margin-top: 8px; padding: 8px 10px; border-radius: 10px; border: 1px solid var(--dsw-alias-line-1, rgba(148,163,184,.22)); background: rgba(148,163,184,.06); }
.dsh-wp-time-title { font-size: 12px; font-weight: 650; color: var(--dsw-alias-label-secondary, #475569); margin-bottom: 4px; }
.dsh-wp-time-row { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; color: var(--dsw-alias-label-primary, #0f172a); font-variant-numeric: tabular-nums; }
.dsh-wp-time-note { margin: 4px 0 0; font-size: 12px; color: var(--dsw-alias-label-secondary, #475569); overflow-wrap: anywhere; }
.dsh-wp-subtask-body p { margin-top: 2px; overflow-wrap: anywhere; }
.dsh-wp-error-text { color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dsh-wp-muted { color: var(--dsw-alias-label-secondary); }
/* Reusable disclosure container: default collapsed, one 44px+toggle row, panel below. */
.dsh-wp-collapse { min-width: 0; }
.dsh-wp-collapse-head { display: flex; align-items: stretch; gap: 6px; min-width: 0; }
.dsh-wp-collapse-toggle {
  display: flex;
  flex: 1 1 auto;
  align-items: center;
  gap: 10px;
  min-width: 0;
  min-height: 44px;
  padding: 7px 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  touch-action: manipulation;
  overflow-wrap: anywhere;
}
.dsh-wp-collapse-toggle:hover { background: var(--dsw-alias-bg-layer-1); }
.dsh-wp-chart-more { margin-top: 6px; font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-primary); }
.dsh-wp-collapse-toggle:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-wp-collapse-chevron {
  flex: 0 0 auto;
  width: 9px;
  height: 9px;
  margin-left: 2px;
  border-right: 2px solid currentColor;
  border-bottom: 2px solid currentColor;
  transform: rotate(-45deg);
  transition: transform 160ms ease;
}
.dsh-wp-collapse[data-open="true"] .dsh-wp-collapse-chevron { transform: rotate(45deg); }
.dsh-wp-collapse-summary { display: flex; flex: 1 1 auto; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; min-width: 0; }
.dsh-wp-collapse-title { font-weight: 650; min-width: 0; }
.dsh-wp-collapse-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-wp-collapse-badge { display: inline-flex; flex: 0 1 auto; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px; margin-left: auto; max-width: 100%; }
.dsh-wp-collapse-actions { display: flex; flex: 0 0 auto; align-items: center; gap: 6px; }
.dsh-wp-collapse-panel { margin-top: 10px; min-width: 0; }
.dsh-wp-collapse-panel[hidden] { display: none; }
/* Task card / step card wrapping: the disclosure row is the only content shown
   while collapsed, so the card keeps its tone border and padding. */
.dsh-wp-session-collapse .dsh-wp-collapse-toggle {
  display: grid;
  grid-template-columns: 11px minmax(0, 1fr) auto;
  grid-template-areas: "chev title badge" "viz viz viz";
  align-items: center;
  gap: 8px 10px;
  padding: 12px 14px;
  -webkit-tap-highlight-color: transparent;
}
.dsh-wp-session-collapse .dsh-wp-collapse-chevron { grid-area: chev; margin-left: 0; }
.dsh-wp-session-collapse .dsh-wp-collapse-summary { display: contents; }
.dsh-wp-session-collapse .dsh-wp-collapse-title { grid-area: title; font-size: 15px; line-height: 1.4; }
.dsh-wp-session-collapse .dsh-wp-collapse-badge { grid-area: badge; margin-left: 0; }
.dsh-wp-session-collapse .dsh-wp-collapse-meta { grid-area: viz; flex: initial; display: block; margin-top: 2px; }
.dsh-wp-session-updated { margin: 0 0 10px; }
.dsh-wp-stage-collapse .dsh-wp-collapse-toggle { min-height: 46px; padding: 9px 12px; -webkit-tap-highlight-color: transparent; }
.dsh-wp-stage-body > .dsh-wp-stage-goal { margin-top: 0; }
.dsh-wp-details { margin-top: 12px; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 10px; }
.dsh-wp-details > summary { cursor: pointer; min-height: 44px; display: flex; align-items: center; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-wp-details > summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dsh-wp-turn {
  margin: 8px 0;
  border: 1px solid var(--dsw-alias-border-l1);
  border-left: 3px solid var(--dsw-alias-brand-primary);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 10px 12px;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-wp-turn.dsh-wp-tone-done { border-left-color: var(--dsh-wp-done); }
.dsh-wp-turn.dsh-wp-tone-active { border-left-color: var(--dsh-wp-active); }
.dsh-wp-turn-title { font-weight: 650; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.dsh-wp-tool {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 8px 10px;
  margin: 6px 0;
  min-width: 0;
  overflow-wrap: anywhere;
}
.dsh-wp-tool-head { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; font-weight: 600; }
.dsh-wp-tool-body { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-wp-code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; overflow-wrap: anywhere; }
.dsh-wp-sidebar-icon { display: inline-flex; align-items: center; justify-content: center; width: 100%; height: 100%; color: currentColor; }
@media (max-width: 680px) {
  .dsh-wp-overview { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 600px) {
  .dsh-wp { padding: 12px; padding-bottom: calc(20px + env(safe-area-inset-bottom)); scrollbar-gutter: auto; }
  .dsh-wp-sessions { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .dsh-wp-overview { grid-template-columns: minmax(0, 1fr); }
  .dsh-wp-statbar { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dsh-wp-stat { padding: 10px 12px; }
  .dsh-wp-stat:nth-child(3),
  .dsh-wp-stat:nth-child(4),
  .dsh-wp-stat:nth-child(5) { border-top: 1px solid var(--dsw-alias-border-l1); }
  .dsh-wp-stat:nth-child(3),
  .dsh-wp-stat:nth-child(5) { border-left: 0; }
  .dsh-wp-stat:nth-child(5) { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; }
  .dsh-wp-stat:nth-child(5) .dsh-wp-stat-label { margin-top: 0; }
  .dsh-wp-session { padding: 12px; border-radius: 14px; }
  .dsh-wp-session-collapse .dsh-wp-collapse-toggle { padding: 10px 12px; gap: 8px; }
  .dsh-wp-group { padding: 12px 10px 6px; border-radius: 14px; }
  .dsh-wp-group-sub { white-space: normal; overflow: visible; text-overflow: clip; }
  .dsh-wp-guide-body { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .dsh-wp-planrow-toggle {
    grid-template-columns: 10px 8px minmax(0, 1fr) auto;
    grid-template-areas: "chev dot name state" ". bar bar count";
    gap: 5px 8px;
    padding: 8px 6px;
  }
  .dsh-wp-planrow-name { white-space: normal; overflow: visible; text-overflow: clip; overflow-wrap: anywhere; }
  .dsh-wp-planrow-panel { padding: 2px 6px 12px 18px; }
  .dsh-wp-details > summary { min-height: 44px; }
  .dsh-wp-subtask-bulk-btn { min-height: 44px; padding: 8px 14px; }
  .dsh-wp-subtask-collapse .dsh-wp-collapse-toggle { min-height: 48px; flex-wrap: wrap; align-items: flex-start; gap: 6px 8px; padding: 10px; }
  .dsh-wp-subtask-collapse .dsh-wp-collapse-chevron { margin-top: 5px; }
}
@container dsh-wp (max-width: 640px) {
  .dsh-wp-overview { grid-template-columns: minmax(0, 1fr); }
}
@container dsh-wp (max-width: 560px) {
  .dsh-wp { padding: 12px; padding-bottom: calc(20px + env(safe-area-inset-bottom)); scrollbar-gutter: auto; }
  .dsh-wp-statbar { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dsh-wp-stat:nth-child(3),
  .dsh-wp-stat:nth-child(4),
  .dsh-wp-stat:nth-child(5) { border-top: 1px solid var(--dsw-alias-border-l1); }
  .dsh-wp-stat:nth-child(3),
  .dsh-wp-stat:nth-child(5) { border-left: 0; }
  .dsh-wp-stat:nth-child(5) { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; }
  .dsh-wp-stat:nth-child(5) .dsh-wp-stat-label { margin-top: 0; }
  .dsh-wp-session { padding: 12px; border-radius: 14px; }
  .dsh-wp-group-sub { white-space: normal; overflow: visible; text-overflow: clip; }
  .dsh-wp-guide-body { grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .dsh-wp-planrow-toggle {
    grid-template-columns: 10px 8px minmax(0, 1fr) auto;
    grid-template-areas: "chev dot name state" ". bar bar count";
    gap: 5px 8px;
    padding: 8px 6px;
  }
  .dsh-wp-planrow-name { white-space: normal; overflow: visible; text-overflow: clip; overflow-wrap: anywhere; }
  .dsh-wp-planrow-panel { padding: 2px 6px 12px 18px; }
  .dsh-wp-subtask-bulk-btn { min-height: 44px; padding: 8px 14px; }
  .dsh-wp-subtask-collapse .dsh-wp-collapse-toggle { min-height: 48px; flex-wrap: wrap; align-items: flex-start; gap: 6px 8px; padding: 10px; }
  .dsh-wp-subtask-collapse .dsh-wp-collapse-chevron { margin-top: 5px; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-wp-progress-fill { transition: none; }
  .dsh-wp-collapse-chevron { transition: none; }
}

/* 主题自适应文本色（渐变品牌色 → 与主文本色混合）。
   浅色 #b35616 4.93:1 / #0e79a9 4.85:1，深色 #f99c5b 7.82:1 / #55beee 7.86:1。*/
@supports (color: color-mix(in srgb, red, blue)) {
  .dsh-wp {
    --dsh-wp-done-text: color-mix(in srgb, var(--dsh-wp-done) 70%, var(--dsw-alias-label-primary));
    --dsh-wp-active-text: color-mix(in srgb, var(--dsh-wp-active) 70%, var(--dsw-alias-label-primary));
  }
}
`;
        function injectStyles() {
            const id = 'dsh-workplan-styles';
            const existing = document.getElementById(id);
            if (existing)
                existing.remove();
            const style = document.createElement('style');
            style.id = id;
            style.textContent = CSS;
            document.head.appendChild(style);
            return () => style.remove();
        }
        function asText(value) {
            return typeof value === 'string' ? value : '';
        }
        function clampPct(value) {
            const number = Number(value);
            return Number.isFinite(number) ? Math.max(0, Math.min(100, Math.round(number))) : 0;
        }
        /** 只接受有限正数；0/NaN/负数一律视为「没有这个字段」，用于展示层降级。 */
        function positiveNumber(value) {
            const number = Number(value);
            return Number.isFinite(number) && number > 0 ? number : null;
        }
        function formatTime(value) {
            if (!value)
                return '';
            const date = new Date(value);
            if (Number.isNaN(date.getTime()))
                return '';
            return date.toLocaleString();
        }
        function toneOfStatus(status) {
            if (status === 'done')
                return 'done';
            if (status === 'in_progress')
                return 'active';
            if (status === 'blocked')
                return 'blocked';
            return 'idle';
        }
        function phaseTone(phase) {
            if (phase === 'blocked')
                return 'blocked';
            /*
             * [1.6.0] `ended` = 这一轮停了，但计划没做完。它既不是成功（done），也不能
             * 冒充正在干活（active）；用中性 idle 色，卡在哪由二级徽标 suspendedPhase 说明。
             */
            if (phase === 'ended')
                return 'idle';
            if (phase === 'degraded' || phase === 'cancelled' || phase === 'paused')
                return 'warn';
            if (phase === 'integrating' || phase === 'done')
                return 'done';
            if (phase === 'executing' || phase === 'planning')
                return 'active';
            return 'idle';
        }
        /*
         * [1.6.0] 「已结束」徽标要把「停在哪儿」一起说出来。
         *
         * 只说「已结束，可续跑」，用户不知道是预算用完、卡住了、还是压根没开始；
         * 只说原阶段（「正在做」），又会像事故截图那样暗示还在跑。两段式表达：
         * 终态 + 原阶段，一次说清两个事实。
         */
        function phaseLabel(phase, session, t) {
            const base = t(`phase.${phase}`);
            if (phase !== 'ended')
                return base;
            const suspended = String(session?.suspendedPhase ?? '');
            if (!suspended)
                return base;
            const detail = t(`phase.${suspended}`);
            return detail && detail !== base ? `${base} · ${detail}` : base;
        }
        function allEntries(session) {
            const byId = new Map((Array.isArray(session?.statuses) ? session.statuses : []).map((item) => [item.subtaskId, item]));
            const entries = [];
            for (const stage of Array.isArray(session?.stages) ? session.stages : []) {
                for (const subtask of Array.isArray(stage?.subtasks) ? stage.subtasks : []) {
                    const item = byId.get(subtask.id);
                    if (subtask?.supersededAt || item?.closure === 'replanned')
                        continue;
                    entries.push({ stage, subtask, item });
                }
            }
            return entries;
        }
        function findEntry(session, status) {
            return allEntries(session).find((entry) => entry.item?.status === status) || null;
        }
        function deptName(t, id) {
            const key = `dept.${id}`;
            const value = t(key);
            /*
             * [1.12.0][D-09] 未知部门不再回显原文。
             *
             * 计划/回放里的非法值（拼错、旧版本、注入文本）不能成为面板分组标题
             * 或任务行文案。语言表缺键时统一显示「未知部门 / Unknown」，原文只
             * 留在服务端记录里供审计。
             */
            // [3.2.7][P2] t() 对缺失键返回 '—'（不是 key），旧比较永远不成立。
            return value === key || value === '—' ? t('dept.unknown') : value;
        }
        /*
         * [1.11.0] 跨部门需求的四档文案（用户 m00687）。
         *
         * 客户端只做「状态值 → 文案」映射，不推导状态：服务端写 open/routed/
         * answered/closed，这里原样显示。未知值退回原文，避免把新状态误写成
         * “已答复”。
         */
        function handoffStatusText(t, status) {
            const key = `handoff.${String(status ?? '')}`;
            const value = t(key);
            // [3.2.7][P2] 同上：把 t() 的 '—' 也算作缺失。
            return value === key || value === '—' ? String(status || '') : value;
        }
        function levelText(t, value) {
            const key = `level.${value}`;
            const text = t(key);
            // [3.2.7][P2] 同上。
            return text === key || text === '—' ? String(value || '') : text;
        }
        function stageLabel(t, index) {
            return `${t('stepPrefix')} ${index + 1} ${t('stepSuffix')}`.trim();
        }
        function workLabel(t, index) {
            return `${t('workPrefix')} ${index + 1}`;
        }
        function plainError(value) {
            const raw = typeof value === 'string' ? value.trim() : '';
            if (!raw)
                return '';
            // 剥离尾部内部堆栈［stack: ...］，防止代码路径与调用栈糊满任务进度卡片。
            const text = raw.replace(/\s*[［\[]stack:[\s\S]*$/i, '').trim();
            if (!text)
                return '';
            // 保留详细诊断原文（>24 字不覆盖成模糊泛化语），只把极短模糊错误翻成人话。
            if (text.length > 24)
                return text;
            if (text.includes('超时'))
                return '这件事花的时间太长，系统先停下来了。';
            if (text.includes('上游') || text.includes('依赖'))
                return '前面的工作还没做完，所以这一步暂时不能开始。';
            if (text.includes('未启动'))
                return '这次没有启动负责这件事的 Agent。';
            if (text.includes('未完成'))
                return '这件事没有做完。';
            return text;
        }
        function workerText(session, t) {
            /*
             * [1.5.2] 与 `planNow` 同序：卡住优先。
             *
             * 旧顺序是「正在做」优先，而卡片右上角的「现在」是「卡住了」优先，
             * 于是同一屏一边说「现在卡住了 T1」、一边说「正在做 T2」（T5 C12）。
             * 卡住需要人介入，两个位置都应先报它。
             */
            const blocked = findEntry(session, 'blocked');
            if (blocked) {
                return `${deptName(t, blocked.subtask.department)} · ${blocked.subtask.title}（${t('status.blocked')}）`;
            }
            const active = findEntry(session, 'in_progress');
            if (active) {
                return `${deptName(t, active.subtask.department)} · ${active.subtask.title}`;
            }
            const stats = session.stats || {};
            if ((stats.total ?? 0) > 0 && (stats.done ?? 0) >= (stats.total ?? 0))
                return t('helpDone');
            return t('helpNobody');
        }
        /*
         * [1.8.5] 「谁在做」这三个字只能用在真的有东西在跑的时候。
         *
         * 事故（2026-10-30 21:38）：计划已经「已结束，可续跑 · 卡住了」，卡片却仍写着
         * 「现在谁在做：研究分析 · 人性自私与利益博弈推演（卡住了）」，用户据此认为
         * 子智能体还在跑、报告和状态互相矛盾。同一句话在「没人跑」时应改口径为
         * 「停在哪一步」，把「现在进行时」换成「过去时」，不留误读空间。
         */
        function workerLabel(session, t) {
            const active = findEntry(session, 'in_progress');
            return active ? t('helpWho') : t('helpWhere');
        }
        /*
         * A blocked card used to read "卡住了" and stop there: no hint that the plan
         * is recoverable, so the only visible option was to restate the request and
         * build a fresh plan. Say out loud how to resume instead.
         */
        function resumeHint(session, t) {
            /*
             * [1.8.4] 谁承诺「可续跑」，谁就必须给出续跑方法。
             *
             * 旧实现只在 `phase === 'blocked'` 时给指令，而徽标在 ended 状态下拼的是
             * 「已结束，可续跑 · 卡住了」——同一张卡一边承诺能续跑，一边返回空字符串
             * 不给任何操作，这是事故截图里的第三处自相矛盾（T3 的互斥证据）。
             * 现在凡是徽标会说出「可续跑」的阶段（blocked / paused / ended 且原阶段
             * 是这类可续跑状态），一律给出同样的续跑指令。
             */
            if (!session)
                return '';
            const phase = String(session.phase ?? '');
            const suspended = String(session.suspendedPhase ?? '');
            const resumable = phase === 'blocked' || phase === 'paused' || (phase === 'ended' && (suspended === '' || suspended === 'blocked' || suspended === 'paused' || suspended === 'executing' || suspended === 'planning'));
            if (!resumable)
                return '';
            if (session.resumeAvailable) {
                const limit = Number(session.resumeLimit ?? 0);
                const used = Number(session.resumeCount ?? 0);
                const left = Number.isFinite(limit) && limit > 0 ? Math.max(0, limit - used) : 0;
                const suffix = left > 0 ? `（${t('resumeLeft')} ${left} ${t('resumeTimes')}）` : '';
                return `；${t('resumeReady')}${suffix}`;
            }
            return `；${t('resumeExhausted')}`;
        }
        function nextText(session, t) {
            const blocked = findEntry(session, 'blocked');
            if (blocked)
                return `${t('handleBlocked')}：${deptName(t, blocked.subtask.department)} · ${blocked.subtask.title}${resumeHint(session, t)}`;
            /*
             * [1.5.2] 「没有下一步」只允许出现在真正全部完成之后。
             *
             * 旧实现找不到 pending 就直接 return「没有下一步，这件事已完成」，于是
             *   · 单任务计划刚进入 in_progress（环 0%）→ 同一张卡宣布「已完成」（T5 C2）；
             *   · 降级计划 0/0 → 一边「安排失败」一边「已完成」（T5 C11）。
             * 现在先按计数判终态，再区分「等当前这一步」「根本没有计划」。
             */
            const counts = planCounts(session.stats || {});
            if (counts.total > 0 && counts.done === counts.total)
                return t('helpDone');
            if (counts.total === 0)
                return t('helpNoPlan');
            const next = findEntry(session, 'pending') || allEntries(session).find((entry) => !entry.item);
            if (next)
                return `${deptName(t, next.subtask.department)} · ${next.subtask.title}`;
            const active = findEntry(session, 'in_progress');
            if (active)
                return `${t('helpWaitActive')}：${deptName(t, active.subtask.department)} · ${active.subtask.title}`;
            return t('helpWaitActive');
        }
        function progressText(item, t) {
            const status = item?.status || 'pending';
            if (status === 'done')
                return t('status.done');
            if (status === 'blocked')
                return t('status.blocked');
            if (status === 'in_progress')
                return t('status.in_progress');
            return t('status.pending');
        }
        function Bullets({ items }) {
            const list = (Array.isArray(items) ? items : []).filter((item) => item !== null && item !== undefined && String(item).trim() !== '');
            if (list.length === 0)
                return h('span', { className: 'dsh-wp-muted' }, '—');
            return h('ul', { className: 'dsh-wp-list' }, list.map((item, index) => h('li', { key: index }, String(item))));
        }
        function Guide({ session, t }) {
            const task = session.taskUnderstanding || {};
            const what = task.deliverable || session.title || t('panel');
            return h('section', { className: 'dsh-wp-guide', 'aria-label': t('helpTitle') }, h('div', { className: 'dsh-wp-guide-title' }, t('helpTitle')), h('div', { className: 'dsh-wp-guide-body' }, h('div', { className: 'dsh-wp-guide-row' }, h('div', { className: 'dsh-wp-guide-label' }, t('helpWhat')), h('div', { className: 'dsh-wp-guide-value' }, what)), h('div', { className: 'dsh-wp-guide-row' }, h('div', { className: 'dsh-wp-guide-label' }, workerLabel(session, t)), h('div', { className: 'dsh-wp-guide-value' }, workerText(session, t))), h('div', { className: 'dsh-wp-guide-row' }, h('div', { className: 'dsh-wp-guide-label' }, t('helpNext')), h('div', { className: 'dsh-wp-guide-value' }, nextText(session, t)))), h('div', { className: 'dsh-wp-guide-hint' }, t('helpHint')));
        }
        function Pill({ children, tone = 'idle' }) {
            return h('span', { className: `dsh-wp-pill dsh-wp-tone-${tone}` }, h('span', { className: 'dsh-wp-dot' }), children);
        }
        function Progress({ value, tone = 'active' }) {
            const pct = clampPct(value);
            return h('div', { className: 'dsh-wp-progress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': pct }, h('div', {
                className: `dsh-wp-progress-fill${tone === 'done' ? ' dsh-wp-progress-fill--done' : tone === 'blocked' ? ' dsh-wp-progress-fill--blocked' : ''}`,
                style: { width: `${pct}%` },
            }));
        }
        function List({ items, empty }) {
            if (!Array.isArray(items) || items.length === 0) {
                return h('span', { className: 'dsh-wp-muted' }, empty || '—');
            }
            return h('ul', { className: 'dsh-wp-list' }, items.map((item, index) => h('li', { key: index }, String(item))));
        }
        function Field({ label, children }) {
            return h('div', { className: 'dsh-wp-field' }, h('div', { className: 'dsh-wp-field-label' }, label), h('div', { className: 'dsh-wp-field-value' }, children));
        }
        let collapseIdSeq = 0;
        function nextCollapseId() {
            collapseIdSeq += 1;
            return `dsh-wp-collapse-${collapseIdSeq}`;
        }
        /**
         * Collapse — the one disclosure container shared by the task layer
         * (a task card) and the step layer (the "分几步做" list).
         *
         * Behaviour:
         * - collapsed by default (`defaultOpen` defaults to false);
         * - the summary row is a native <button>, so a click, Enter, or Space all
         *   activate the same toggle and `aria-expanded` mirrors the state;
         * - uncontrolled (`defaultOpen`) or controlled (`open` + `onOpenChange`);
         * - summary clicks/Enter/Space stop propagation, so toggling never triggers
         *   a clickable parent card; content inside the panel keeps normal bubbling,
         *   so links and buttons in the body still work;
         * - the collapsed summary keeps `title`, `meta` (e.g. "1/4 做好了") and
         *   `badge` (e.g. the phase pill) visible; `actions` stays outside the
         *   toggle button for extra controls.
         *
         * Usage (uncontrolled, collapsed until the user opens it):
         *   h(Collapse, {
         *     title: session.title,
         *     meta: `${stats.done}/${stats.total} ${t('stats.done')}`,
         *     badge: h(Pill, { tone }, t(`phase.${phase}`)),
         *   }, h('div', null, body))
         *
         * Usage (controlled):
         *   h(Collapse, {
         *     open: expanded,
         *     onOpenChange: setExpanded,
         *     title: stage.name,
         *   }, h('div', null, stageBody))
         */
        function Collapse(props) {
            const { title, meta, badge, actions, children, defaultOpen = false, open: openProp, onOpenChange, id, className, panelClassName, } = props || {};
            const [generatedId] = useState(() => nextCollapseId());
            const baseId = asText(id) || generatedId;
            const panelId = `${baseId}-panel`;
            const controlled = typeof openProp === 'boolean';
            const [innerOpen, setInnerOpen] = useState(defaultOpen === true);
            const open = controlled ? openProp : innerOpen;
            const toggle = useCallback(() => {
                const next = !open;
                if (!controlled)
                    setInnerOpen(next);
                if (typeof onOpenChange === 'function')
                    onOpenChange(next);
            }, [controlled, open, onOpenChange]);
            const stop = (event) => {
                if (event && typeof event.stopPropagation === 'function')
                    event.stopPropagation();
            };
            const handleClick = (event) => {
                stop(event);
                toggle();
            };
            const handleKeyDown = (event) => {
                const key = event?.key;
                // The native button already turns Enter/Space into a click; only stop
                // the key event from reaching clickable parents here.
                if (key === 'Enter' || key === ' ' || key === 'Spacebar')
                    stop(event);
            };
            const extra = asText(className);
            return h('section', {
                className: `dsh-wp-collapse${open ? ' dsh-wp-collapse--open' : ''}${extra ? ` ${extra}` : ''}`,
                'data-open': open ? 'true' : 'false',
            }, h('div', { className: 'dsh-wp-collapse-head' }, h('button', {
                type: 'button',
                className: 'dsh-wp-collapse-toggle',
                'aria-expanded': open,
                'aria-controls': panelId,
                onClick: handleClick,
                onKeyDown: handleKeyDown,
            }, h('span', { className: 'dsh-wp-collapse-chevron', 'aria-hidden': 'true' }), h('span', { className: 'dsh-wp-collapse-summary' }, h('span', { className: 'dsh-wp-collapse-title' }, title ?? ''), meta === null || meta === undefined || meta === false
                ? null
                : h('span', { className: 'dsh-wp-collapse-meta' }, meta)), badge === null || badge === undefined || badge === false
                ? null
                : h('span', { className: 'dsh-wp-collapse-badge' }, badge)), actions ? h('div', { className: 'dsh-wp-collapse-actions' }, actions) : null), h('div', {
                id: panelId,
                className: `dsh-wp-collapse-panel${asText(panelClassName) ? ` ${panelClassName}` : ''}`,
                hidden: !open,
            }, children));
        }
        async function fetchPlans(sessionId, signal) {
            const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
            const response = await fetch(`/dsh-workplan/plans${query}`, {
                headers: { accept: 'application/json' },
                credentials: 'same-origin',
                cache: 'no-store',
                signal,
            });
            if (!response.ok)
                throw new Error(`HTTP ${response.status}`);
            const payload = await response.json();
            if (!payload || payload.ok !== true) {
                throw new Error(asText(payload?.error) || '计划接口返回异常');
            }
            /*
             * [复审修复] 返回完整载荷，不再只回 sessions：服务端 2.5MB 上限
             * （runtime.ts MAX_PLANS_RESPONSE_BYTES + trimPlansPayload）裁剪时会置
             * truncated / omittedSessions / omittedDetail，旧实现把它们丢掉，看板
             * 静默少显示数据。向后兼容：调用方仍取 .sessions（数组）。
             *
             * omittedDetail 在服务端是挂在每个 session 项上的（trimPlansPayload
             * 里 sessions[].omittedDetail = true），顶层也可能有；两者都要看。
             */
            const sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
            const omittedSessions = typeof payload.omittedSessions === 'number'
                && Number.isFinite(payload.omittedSessions) ? payload.omittedSessions : 0;
            const omittedDetail = payload.omittedDetail === true
                || sessions.some((item) => item && item.omittedDetail === true);
            return { sessions, truncated: payload.truncated === true, omittedSessions, omittedDetail };
        }
        /*
         * [3.0.6][第 2 批] 看板轮询按会话共享。
         *
         * 旧实现里每个 TurnCard 都调用 usePlans(sessionId)，各自 4 秒一次请求：
         * 一个会话有 30 张卡就是 30 请求/4s，服务端每次还要重建无内存记录的计划。
         * 现在同一 key（''=全部会话，或具体 sessionId）只有一个轮询器 + 一组订阅者，
         * 最后一个订阅者卸载时才停止；新订阅者立即拿到当前快照，不重复请求。
         */
        const planPolls = new Map();
        /* [复审修复] 单次轮询的挂死上限：到点按超时错误路径处理，绝不让 running 永真。 */
        const PLAN_POLL_TIMEOUT_MS = 15000;
        function emptyPlansState() {
            return {
                loading: true,
                sessions: [],
                truncated: false,
                omittedSessions: 0,
                omittedDetail: false,
                error: null,
                updatedAt: null,
            };
        }
        function usePlans(sessionId) {
            const key = sessionId || '';
            const [state, setState] = useState(() => planPolls.get(key)?.state ?? emptyPlansState());
            useEffect(() => {
                let entry = planPolls.get(key);
                if (!entry) {
                    entry = {
                        state: emptyPlansState(),
                        listeners: new Set(),
                        timer: null,
                        controller: null,
                        running: false,
                        run: null,
                        timedOut: false,
                        onVisible: null,
                    };
                    planPolls.set(key, entry);
                }
                const listener = (next) => setState(next);
                entry.listeners.add(listener);
                setState(entry.state);
                if (!entry.run) {
                    entry.run = async () => {
                        if (entry.running)
                            return;
                        /*
                         * [复审修复] 后台标签页跳过本次轮询：interval 保留，回到前台后
                         * 自然恢复；另有 visibilitychange 监听立即补一轮（见下方注册）。
                         */
                        if (typeof document !== 'undefined' && document.visibilityState === 'hidden')
                            return;
                        entry.running = true;
                        entry.timedOut = false;
                        const controller = new AbortController();
                        entry.controller = controller;
                        /*
                         * [复审修复] 15s 超时：一次挂死的请求不再让 entry.running 永真、
                         * 看板永久冻结。卸载中止保持静默；超时中止走错误路径：
                         * console.warn + 结束本次 running，interval 继续。
                         *
                         * 优先 AbortSignal.timeout + AbortSignal.any（无 JS 侧计时器句柄，
                         * 不存在悬挂/句柄卫生问题）；宿主运行时不支持 any() 时退回手动
                         * setTimeout 控制器（等效实现），句柄挂在 entry 上，finally 与
                         * 卸载 cleanup 双路清理——注意这里禁止 unref：这是收束类计时器
                         * （tests/handle-policy.test.ts 契约），unref 会让 node 事件循环
                         * 提前排空、看板错误路径永远到不了。
                         */
                        const anySignal = typeof AbortSignal.any === 'function'
                            && typeof AbortSignal.timeout === 'function';
                        let timeoutTimer = null;
                        const signal = anySignal
                            ? AbortSignal.any([controller.signal, AbortSignal.timeout(PLAN_POLL_TIMEOUT_MS)])
                            : (() => {
                                timeoutTimer = setTimeout(() => {
                                    entry.timedOut = true;
                                    controller.abort();
                                }, PLAN_POLL_TIMEOUT_MS);
                                return controller.signal;
                            })();
                        entry.timeoutTimer = timeoutTimer;
                        try {
                            const plansPayload = await fetchPlans(sessionId, signal);
                            if (signal.aborted)
                                return;
                            entry.state = {
                                loading: false,
                                sessions: plansPayload.sessions,
                                truncated: plansPayload.truncated === true,
                                omittedSessions: plansPayload.omittedSessions,
                                omittedDetail: plansPayload.omittedDetail === true,
                                error: null,
                                updatedAt: Date.now(),
                            };
                        }
                        catch (error) {
                            /*
                             * 静默条件：仅「主动中止（卸载/重入）」。超时的判定两路都要覆盖——
                             * 手动兜底路径置了 entry.timedOut；AbortSignal.any 路径里超时只体现为
                             * 组合 signal 被中止而 controller 没有（卸载恰好相反：controller 先中止）。
                             */
                            const timedOut = entry.timedOut === true
                                || (signal.aborted === true && controller.signal.aborted === false);
                            if (signal.aborted && !timedOut)
                                return;
                            if (timedOut) {
                                console.warn('[dsh-workplan] plans 轮询超时（15000ms），已结束本轮，下一轮继续', error);
                            }
                            entry.state = {
                                ...entry.state,
                                loading: false,
                                error: error instanceof Error ? error.message : String(error),
                            };
                        }
                        finally {
                            if (timeoutTimer !== null)
                                clearTimeout(timeoutTimer);
                            entry.timeoutTimer = null;
                            entry.running = false;
                            entry.timedOut = false;
                            entry.controller = null;
                            entry.listeners.forEach((notify) => notify(entry.state));
                        }
                    };
                    entry.run();
                    entry.timer = setInterval(() => entry.run(), 4000);
                    /*
                     * [复审修复] 回到前台立即补一轮：后台期间 interval 触发的轮询
                     * 全部被跳过，不补的话用户切回来最多干等一个周期。
                     */
                    entry.onVisible = () => {
                        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
                            entry.run?.();
                        }
                    };
                    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                        document.addEventListener('visibilitychange', entry.onVisible);
                    }
                }
                return () => {
                    entry.listeners.delete(listener);
                    if (entry.listeners.size === 0) {
                        if (entry.timer)
                            clearInterval(entry.timer);
                        if (entry.timeoutTimer)
                            clearTimeout(entry.timeoutTimer);
                        entry.controller?.abort();
                        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                            document.removeEventListener('visibilitychange', entry.onVisible);
                        }
                        planPolls.delete(key);
                    }
                };
            }, [key, sessionId]);
            return { ...state, reload: () => planPolls.get(key)?.run?.() };
        }
        function ErrorBanner({ message, onRetry, t }) {
            return h('div', { className: 'dsh-wp-banner dsh-wp-banner--error', role: 'alert' }, h('div', { className: 'dsh-wp-section-title' }, t('error')), h('div', { className: 'dsh-wp-error-text' }, message || t('noResult')), h('button', { type: 'button', className: 'dsh-wp-button', style: { marginTop: '8px' }, onClick: onRetry }, t('retry')));
        }
        /*
         * [3.0.1] 看板：执行时间信息与历史回放。
         *
         * 负责人和专家执行无时限，客户端不得显示倒计时、协商上限或“到点会怎样”：
         *   - 计划定义：estimateMinutes 仅参考；timeoutMs 是历史字段，不形成截止；
         *   - 状态行：startedAt 仅用于已执行时长；deadlineAt/timeJournal/timeWarning/
         *     pendingAdjudication 只作历史标记；timeNotice 是开工信息；
         *     noticeChannel 是子→主送达观测；
         *     [T7] leaderEstimate（负责人时长聚合，服务端读时派生：全员 sent 表述完整等式，
         *     否则部分和＋缺口名单；null/缺失整块不渲染，客户端严禁求和）。
         *
         * 客户端不推导状态机、不补造字段：任何字段缺失就少显示一行；全部缺失整块不渲染，
         * 绝不出现 undefined / [object Object]。
         */
        function TimeNegotiation({ item, subtask, t }) {
            const estimate = positiveNumber(subtask?.estimateMinutes);
            const journal = Array.isArray(item?.timeJournal) ? item.timeJournal : [];
            const extensions = journal
                .filter((entry) => entry?.action === 'extend' && positiveNumber(entry?.extendMs))
                .slice(-3);
            const notice = item?.timeNotice && typeof item.timeNotice === 'object' ? item.timeNotice : null;
            const warning = item?.timeWarning && typeof item.timeWarning === 'object' ? item.timeWarning : null;
            const channel = item?.noticeChannel && typeof item.noticeChannel === 'object' ? item.noticeChannel : null;
            const pending = item?.pendingAdjudication === true;
            /*
             * [T7][J2/J6] 负责人任务时长聚合：只渲染服务端下发的 leaderEstimate
             * （plan.ts deriveLeaderEstimate 读时派生，经 serialisePlan→derivePlanSnapshot
             * 同源下发）。客户端严禁求和、不推导状态机：reported===expected 仅作
             * 措辞选择（J1：全员 sent 才表述完整等式）。totalMinutes=0 合法（F3
             * 部分和 0），故用 ≥0 守卫而非 positiveNumber；字段缺失/null（J8 空
             * roster／replanned 旧行／越界 fail-closed）⇒ 不渲染本块。
             */
            const leaderEstimate = item?.leaderEstimate && typeof item.leaderEstimate === 'object' ? item.leaderEstimate : null;
            const leaderExpected = leaderEstimate && Number.isInteger(leaderEstimate.expected) && leaderEstimate.expected > 0 ? leaderEstimate.expected : null;
            const leaderReported = leaderEstimate && Number.isInteger(leaderEstimate.reported) && leaderEstimate.reported >= 0 ? leaderEstimate.reported : null;
            const leaderMinutes = leaderEstimate && Number.isFinite(Number(leaderEstimate.totalMinutes)) && Number(leaderEstimate.totalMinutes) >= 0 ? Number(leaderEstimate.totalMinutes) : null;
            const leaderShown = leaderEstimate !== null && leaderExpected !== null && leaderReported !== null && leaderMinutes !== null;
            const facts = [t('noTimeLimit')];
            if (estimate)
                facts.push(`${t('estimateMinutes')}：${estimate} ${t('minutes')}`);
            const notes = [];
            if (notice) {
                const declared = positiveNumber(notice.declaredMinutes);
                const reason = typeof notice.reason === 'string' && notice.reason
                    ? `（${t('reason')}：${notice.reason.slice(0, 80)}）`
                    : '';
                notes.push(declared
                    ? `${t('startNotice')}：${declared} ${t('minutes')}${reason}`
                    : `${t('startNotice')}${reason}`);
            }
            if (extensions.length > 0) {
                notes.push(`${t('timeExtensions')}：${extensions.map((entry) => `+${Math.round(Number(entry.extendMs) / 60000)} ${t('minutes')}`).join('；')}`);
            }
            if (warning) {
                const remaining = positiveNumber(warning.remainingMs);
                notes.push(`${t('timeWarning')}：${remaining
                    ? `${t('remaining')} ${Math.round(remaining / 1000)} ${t('seconds')}`
                    : t('pendingAdjudication')}`);
            }
            if (channel) {
                const stateText = channel.state === 'observed' ? t('noticeChannelObserved')
                    : channel.state === 'awaiting' ? t('noticeChannelAwaiting') : t('noticeChannelNotObserved');
                const reason = typeof channel.reason === 'string' && channel.reason
                    ? `（${t('reason')}：${channel.reason}）`
                    : '';
                notes.push(`${t('noticeChannel')}：${stateText}${reason}`);
            }
            if (pending)
                notes.push(`${t('pendingAdjudication')}：${t('pendingAdjudicationHint')}`);
            /*
             * [T7][J1 方案 A] 全员 sent（reported===expected）才表述完整等式
             * 「负责人任务时长＝全部下属开工预估之和」；否则必须按「部分和（X/Y）」
             * 标注并如实列出缺口名单。名单 join 只是展示拼接，不是求和；数值全部
             * 来自服务端下发的 leaderEstimate，客户端不做任何算术。
             */
            if (leaderShown) {
                const missingNames = Array.isArray(leaderEstimate.missing) ? leaderEstimate.missing.filter((name) => typeof name === 'string' && name !== '') : [];
                const failedNames = Array.isArray(leaderEstimate.failed) ? leaderEstimate.failed.filter((name) => typeof name === 'string' && name !== '') : [];
                const gaps = (missingNames.length > 0 ? fill(t('leaderEstimateMissing'), { names: missingNames.join('、') }) : '')
                    + (failedNames.length > 0 ? fill(t('leaderEstimateFailed'), { names: failedNames.join('、') }) : '');
                notes.push(leaderReported === leaderExpected
                    ? fill(t('leaderEstimateFull'), { minutes: leaderMinutes, reported: leaderReported, expected: leaderExpected })
                    : fill(t('leaderEstimatePartial'), { minutes: leaderMinutes, reported: leaderReported, expected: leaderExpected, gaps }));
                // 历史 leaderEstimateOverCriterion 字段不再渲染为告警；预估不构成时间判据。
            }
            return h('div', { className: 'dsh-wp-time' }, h('div', { className: 'dsh-wp-time-title' }, t('timeNegotiation')), facts.length > 0
                ? h('div', { className: 'dsh-wp-time-row' }, facts.map((fact, factIndex) => h('span', { key: String(factIndex) }, fact)))
                : null, notes.map((note, noteIndex) => h('p', { key: String(noteIndex), className: 'dsh-wp-time-note' }, note)));
        }
        function SubtaskRow({ item, subtask, index, t, open, onOpenChange }) {
            const status = item?.status ?? 'pending';
            /*
             * [1.11.0] 闭环徽标：完成 ≠ 已回报；被重规划的行灰化并指向后继。
             *
             * 这里只渲染 `serialisePlan` 下发的 `closure/replacedBy`，不在客户端
             * 推导任何状态（契约 §8.3：客户端不得维护本地状态机）。计划定义里的
             * `supersededAt` 是同一事实的镜像，只用于「状态行缺失」的历史载荷。
             */
            const closure = item?.closure ?? (subtask?.supersededAt ? 'replanned' : null);
            const replacedBy = Array.isArray(item?.replacedBy)
                ? item.replacedBy
                : (Array.isArray(subtask?.replacedBy) ? subtask.replacedBy : []);
            /*
             * [1.11.0] M9：闭环每一档都要在左侧栏可见。
             *
             * 只显示「已回报/已重规划」时，一条正在等主 Agent 决定的请示看起来就是
             * 普通「受阻」，主 Agent 与用户都无法从进度栏看出「它在等你拍板」。
             * 文案由服务端下发的 `closure` 决定，客户端不推导状态。
             */
            const closureText = closure === 'replanned'
                ? (replacedBy.length > 0 ? fill(t('closureReplannedTo'), { ids: replacedBy.join('、') }) : t('closureReplanned'))
                : closure === 'reported' ? t('closureReported')
                    : closure === 'done' ? t('closureDone')
                        : closure === 'assigned' ? t('closureAssigned')
                            : closure === 'acknowledged' ? t('closureAcknowledged')
                                : closure === 'instructed' ? t('closureInstructed')
                                    : closure === 'escalated' ? t('closureEscalated')
                                        /*
                                         * [1.11.0] 瞬态兜底（T10 N7）：状态行已经 in_progress，
                                         * 但闭环字段还是 pending（旧载荷 / 重建中的一行）。没有
                                         * 徽标会让这一行看起来「没有闭环含义」，补一个只描述
                                         * 事实的「执行中」，不推断它是否已回报。
                                         */
                                        : status === 'in_progress' ? t('closureRunning')
                                            : '';
            const closureLabel = closureText;
            const closureTone = closure === 'reported' ? 'done'
                : closure === 'escalated' ? 'blocked'
                    : closure === 'replanned' ? 'idle'
                        : 'idle';
            /*
             * [1.11.0] 「指示已发出、子会话还没动」（T10 N4）。
             *
             * `instructionOverdue` 由 60s 定时器写、由子会话首次进展清除；它描述的
             * 是等待事实，不是失败，所以用 blocked 色提醒但不改 status。
             */
            const instructionOverdue = item?.instructionOverdue === true;
            const tone = closure === 'replanned' ? 'idle' : toneOfStatus(status);
            const pct = clampPct(item?.progress ?? 0);
            /*
             * [2.2.7][T2/五档] UI Pill 白名单：与 plan.ts 的 REASONING_EFFORTS
             * （low / medium / high / xhigh / max）逐值同步。浏览器包无法 import
             * 宿主常量，此处为唯二事实源之一——漏改会让新档位在任务卡片上静默消失。
             * [2.3.9][T3] 模型家族收窄口径：qwen 系仅 low/medium/xhigh、其余仅
             * low/high/max 的**事前约束**发生在规划校验（validatePlan allowedEfforts）
             * 与派发入口（runtime 静态收窄+qwen-rule 留痕）；计划字段本身是存储全集
             * 五档（旧计划/他模型计划可在本会话回放展示），故 Pill 继续按五档显示、
             * 不得按家族删档——家族合法性以发送前的收窄/拒绝为准，不靠 UI 过滤兜底。
             */
            const rawEffort = typeof item?.effortOverride === 'string' && item.effortOverride
                ? item.effortOverride
                : subtask?.reasoningEffort;
            const effort = typeof rawEffort === 'string' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(rawEffort)
                ? rawEffort
                : null;
            const summaryMeta = [
                h('span', { key: 'who' }, `${t('who')}：${deptName(t, subtask.department)} · ${subtask.role}`),
                effort ? h(Pill, { key: 'effort', tone: 'idle' }, `${t('reasoningEffort')}：${effort}`) : null,
                status === 'in_progress' ? h('span', { key: 'pct', className: 'dsh-wp-subtask-pct' }, `${t('progressLabel')} ${pct}%`) : null,
            ].filter(Boolean);
            const summaryBadges = [
                closureLabel ? h(Pill, { key: 'closure', tone: closureTone }, closureLabel) : null,
                instructionOverdue ? h(Pill, { key: 'overdue', tone: 'blocked' }, t('closureNoAck')) : null,
                h(Pill, { key: 'status', tone }, progressText(item, t)),
            ].filter(Boolean);
            return h('div', { className: `dsh-wp-subtask dsh-wp-tone-${tone}` }, h(Collapse, {
                className: 'dsh-wp-subtask-collapse',
                panelClassName: 'dsh-wp-subtask-panel',
                defaultOpen: false,
                open,
                onOpenChange,
                title: `${workLabel(t, index)}：${subtask.title}`,
                meta: summaryMeta,
                badge: summaryBadges,
            }, h('div', { className: 'dsh-wp-subtask-body' }, h('p', null, h('strong', null, `${t('what')}：`), subtask.objective), h('div', null, h('strong', null, `${t('how')}：`), h(Bullets, { items: subtask.method })), h('div', null, h('strong', null, `${t('doneWhen')}：`), h(Bullets, { items: subtask.acceptance })), subtask.outputs?.length ? h('div', null, h('strong', null, `${t('willDeliver')}：`), h(Bullets, { items: subtask.outputs })) : null, 
            // [3.2.7][P2] 已完成/进行中的子任务不该再显示「先等前面的工作做完」。
            subtask.dependsOn?.length && status !== 'done' && status !== 'in_progress' ? h('p', { className: 'dsh-wp-muted' }, `${t('waitFor')}：先等前面的工作做完，才能开始这一步。`) : null), h(TimeNegotiation, { item, subtask, t }), status === 'in_progress' ? h(Progress, { value: pct, tone }) : null, status === 'in_progress' ? h('div', { className: 'dsh-wp-progress-meta' }, h('span', null, `${t('progressLabel')} ${pct}%`)) : null, 
            /*
             * [1.11.0] 跨部门需求（用户 m00687）：提出方、指派对象、答复都必须在
             * 进度栏可见。否则用户只能从结果消息的一段文字里猜「这条需求谁在办、
             * 办没办」，而交付门禁却已经因为它把整份计划拦住了。
             */
            Array.isArray(item?.handoffs) && item.handoffs.length
                ? h('div', { className: 'dsh-wp-subtask-body' }, h('div', null, h('strong', null, `${t('handoffs')}：`)), h('ul', { className: 'dsh-wp-muted' }, item.handoffs.map((handoff) => h('li', { key: String(handoff?.id ?? '') }, `${String(handoff?.id ?? 'H?')} ${String(handoff?.request ?? '')}`
                    + `${handoff?.department ? ` → ${deptName(t, handoff.department)}` : ''}`
                    + `｜${handoffStatusText(t, handoff?.status)}`
                    + `${handoff?.response ? `：${String(handoff.response)}` : ''}`))))
                : null, 
            /*
             * [2.3.9][T4b] 第三层派发看板（用户要求 4/5）：部门负责人分配给
             * 全球顶尖专家的每位下级、其推理等级（含越界钳制留痕）与实时状态
             * 必须对用户与主 Agent 可见，否则「第三层派给了谁、跑没跑完」只存在
             * 负责人子会话里。数据源 = 状态行 delegates（applyStatus 消毒 +
             * durable workplan-update 回放，刷新/重启不丢），客户端不推导状态。
             */
            Array.isArray(item?.delegates) && item.delegates.length
                ? h('div', { className: 'dsh-wp-subtask-body' }, h('div', null, h('strong', null, `${t('delegates')}：`)), h('ul', { className: 'dsh-wp-muted' }, item.delegates.map((member, memberIndex) => h('li', { key: `${String(member?.childId ?? member?.member ?? '')}-${memberIndex}` }, `└ ${String(member?.member ?? '?')}`
                    + `（${member?.role === 'member' ? t('delegateMember') : t('delegateExpert')}）`
                    + `｜${t('reasoningEffort')}：${String(member?.effort ?? '?')}`
                    + (member?.requested && member.requested !== member.effort ? `（越界钳制自 ${String(member.requested)}）` : '')
                    + (member?.selfEffort ? `｜自配档 ${String(member.selfEffort)}${member?.selfEffortRequested && member.selfEffortRequested !== member.selfEffort ? `（钳制自 ${String(member.selfEffortRequested)}）` : ''}` : '｜自配档 待自配')
                    + `｜${t(`delegateStatus.${String(member?.status ?? 'running')}`)}`
                    /*
                     * [2.5.6] 第三层闭环可见性：叶子的「待指示/已给指示/已回应」
                     * 与第一层同一套 closure 文案（服务端下发，客户端不推导），
                     * 请示问题随待指示标记一并展示，负责人/用户一眼看到谁在等谁。
                     */
                    + (member?.escalation ? `｜${t('closureEscalated')}${member.escalation.question ? `：${String(member.escalation.question)}` : ''}` : '')
                    + (member?.lastInstruction ? `｜${t('closureInstructed')}` : '')
                    + (member?.closure === 'acknowledged' ? `｜${t('closureAcknowledged')}` : '')
                    + (member?.instructionOverdue ? `｜${t('closureNoAck')}` : '')
                    + (member?.summary ? `：${String(member.summary)}` : '')))))
                : null, 
            /*
             * [3.1.5] 看板不能只逐条显示专家完成；当所有下级都 done 而部门行仍在
             * 汇总时，必须显式说明「专家已完成、等待负责人汇总」，否则同一面板会被
             * 读成「已完成」和「未完成」两种结论。
             */
            item?.delegateCompletion && status !== 'done'
                ? h('p', { className: 'dsh-wp-muted' }, 
                /*
                 * [T4][F2] 「只表示汇总未收尾」只对仍在推进的行成立。blocked/failed
                 * 行即使专家全 done，也不是「等汇总」而是「本行受阻」——只显示真实
                 * 完成数，避免不实解释（服务端 awaitingLeaderSummary 已同口径收紧，
                 * 这里再做一次呈现守卫，历史载荷也不会重现旧文案）。
                 */
                item.delegateCompletion.awaitingLeaderSummary && (status === 'in_progress' || status === 'pending')
                    ? t('delegateAwaitingSummary')
                    : fill(t('delegateCompletionSummary'), { done: item.delegateCompletion.done, total: item.delegateCompletion.total }))
                : null, status !== 'blocked' && item?.summary ? h('p', { className: 'dsh-wp-muted dsh-wp-subtask-callout dsh-wp-subtask-callout--summary' }, `${t('summary')}：${String(item.summary)}`) : null, 
            /*
             * [1.10.0] R-02：「卡住原因」只属于没做完的行。
             *
             * 1.9.1 无条件渲染 `item.error`，只要历史记录里残留一句失败文本，就会在
             * 一行 status=done 的卡片下面写「卡住原因：本轮预算用尽…」——「已完成」
             * 与「卡住了」同屏，正是用户截图里的矛盾。数据层已经保证 done 行没有
             * error（I12），这里再做一次呈现守卫：任何历史载荷、旧缓存都不会重现。
             */
            item?.error && status !== 'done'
                ? h('p', { className: 'dsh-wp-error-text dsh-wp-subtask-callout dsh-wp-subtask-callout--error' }, `${t(status === 'blocked' ? 'blockedReason' : 'pendingReason')}：${plainError(item.error)}`)
                : null, status === 'done' && item?.lastError
                ? h('p', { className: 'dsh-wp-muted' }, `${t('lastErrorNote')}：${plainError(item.lastError)}`)
                : null, h('details', { className: 'dsh-wp-details' }, h('summary', null, t('more')), h('div', { className: 'dsh-wp-grid', style: { marginTop: '8px' } }, h(Field, { label: t('person') }, subtask.role || '—'), h(Field, { label: t('inputs') }, h(Bullets, { items: subtask.inputs })), h(Field, { label: t('risk') }, subtask.risk || '—'), h(Field, { label: t('planId') }, subtask.id || '—')))));
        }
        function StageCard({ stage, statuses, index, t }) {
            const [openSubtasks, setOpenSubtasks] = useState({});
            const byId = useMemo(() => new Map((statuses || []).map((item) => [item.subtaskId, item])), [statuses]);
            const allItems = (stage.subtasks || []).map((subtask) => ({ subtask, item: byId.get(subtask.id) }));
            /*
             * [1.11.0] 被重规划替换/撤销的行仍然渲染（可追溯），但不进入阶段分母：
             * 否则「替换一项」会让阶段永远停在 4/5，用户看到的进度与总数互相矛盾。
             * 同一个 `supersededAt` 也决定了 `definedSubtaskCount` 的分母。
             */
            const items = allItems.filter(({ subtask }) => !subtask.supersededAt);
            const done = items.filter(({ item }) => item?.status === 'done').length;
            const blocked = items.filter(({ item }) => item?.status === 'blocked').length;
            const inProgress = items.some(({ item }) => item?.status === 'in_progress');
            // [1.5.2] 与 `planStageRows` 同一条规则：有 done 就是 active，不再只在
            // 有 in_progress 时才算「正在做」。旧规则让同一阶段在概览行显示「正在做」、
            // 在阶段卡显示「还没开始」（T5 C9）。
            const tone = blocked > 0 ? 'blocked' : items.length > 0 && done === items.length ? 'done' : inProgress || done > 0 ? 'active' : 'idle';
            // Same tone/counts as before; only the presentation moved into the
            // collapsed summary row (done/total + state pill), so the numbers keep one
            // source: this step's own items from `statuses`.
            const stateText = blocked > 0
                ? `${blocked} ${t('stats.blocked')}`
                : items.length > 0 && done === items.length
                    ? t('helpDone')
                    : inProgress ? t('phase.executing')
                        : done > 0 ? fill(t('nowRemaining'), { n: items.length - done }) : t('phase.pending');
            const keyOf = (subtask, subIndex) => String(subtask?.id ?? `idx-${subIndex}`);
            const allOpen = allItems.length > 1
                && allItems.every(({ subtask }, subIndex) => Boolean(openSubtasks?.[keyOf(subtask, subIndex)]));
            const toggleSubtask = (key, next) => {
                setOpenSubtasks((prev) => ({ ...(prev || {}), [key]: next }));
            };
            const stopEvent = (event) => {
                if (event && typeof event.stopPropagation === 'function')
                    event.stopPropagation();
            };
            const toggleAllSubtasks = (event) => {
                stopEvent(event);
                const nextOpen = !allOpen;
                setOpenSubtasks((prev) => {
                    const next = { ...(prev || {}) };
                    allItems.forEach(({ subtask }, subIndex) => {
                        next[keyOf(subtask, subIndex)] = nextOpen;
                    });
                    return next;
                });
            };
            const handleBulkKeyDown = (event) => {
                const key = event?.key;
                if (key === 'Enter' || key === ' ' || key === 'Spacebar')
                    stopEvent(event);
            };
            return h('section', { className: `dsh-wp-stage dsh-wp-tone-${tone}` }, h(Collapse, {
                className: 'dsh-wp-stage-collapse',
                panelClassName: 'dsh-wp-stage-body',
                title: `${stageLabel(t, index)}：${stage.name}`,
                meta: `${done}/${items.length} ${t('stats.done')}`,
                badge: h(Pill, { tone }, stateText),
            }, h('div', { className: 'dsh-wp-stage-brief' }, h('div', { className: 'dsh-wp-stage-goal' }, `${t('what')}：${stage.goal}`), h('div', { className: 'dsh-wp-checkpoint' }, `${t('checkpoint')}：${stage.checkpoint}`)), allItems.length > 0
                ? h('div', { className: 'dsh-wp-subtask-toolbar' }, h('span', { className: 'dsh-wp-subtask-toolbar-label' }, `${t('subtasks')}（${allItems.length}）`), allItems.length > 1
                    ? h('button', {
                        type: 'button',
                        className: 'dsh-wp-subtask-bulk-btn',
                        onClick: toggleAllSubtasks,
                        onKeyDown: handleBulkKeyDown,
                    }, allOpen ? t('collapseAllWork') : t('expandAllWork'))
                    : null)
                : null, allItems.map(({ subtask, item }, subIndex) => {
                const key = keyOf(subtask, subIndex);
                return h(SubtaskRow, {
                    key,
                    subtask,
                    item,
                    index: subIndex,
                    t,
                    open: Boolean(openSubtasks?.[key]),
                    onOpenChange: (next) => toggleSubtask(key, next),
                });
            })));
        }
        function Analysis({ session, t }) {
            const task = session.taskUnderstanding || {};
            const contradictions = session.contradictions || {};
            const primary = contradictions.primary || {};
            return h('details', { className: 'dsh-wp-details' }, h('summary', null, t('analysis')), h('div', { className: 'dsh-wp-muted', style: { marginTop: '6px' } }, t('whyHint')), h('div', { className: 'dsh-wp-section' }, h('div', { className: 'dsh-wp-section-title' }, t('taskUnderstanding')), h('div', { className: 'dsh-wp-grid' }, h(Field, { label: t('deliverable') }, task.deliverable || '—'), h(Field, { label: t('successCriteria') }, h(List, { items: task.successCriteria, empty: '—' })), h(Field, { label: t('constraints') }, h(List, { items: task.constraints, empty: '—' })), h(Field, { label: t('knownFacts') }, h(List, { items: task.knownFacts, empty: '—' })), h(Field, { label: t('unknowns') }, h(List, { items: task.unknowns, empty: '—' })), h(Field, { label: t('assumptions') }, h(List, { items: task.assumptions, empty: '—' })))), primary.statement ? h('div', { className: 'dsh-wp-section' }, h('div', { className: 'dsh-wp-section-title' }, t('contradictions')), h(Field, { label: t('primaryContradiction') }, primary.statement), h('div', { className: 'dsh-wp-grid', style: { marginTop: '8px' } }, h(Field, { label: t('evidence') }, h(List, { items: primary.evidence, empty: '—' })), h(Field, { label: t('whyPrimary') }, primary.whyPrimary || '—'), h(Field, { label: t('secondary') }, h(List, { items: contradictions.secondary, empty: '—' })), h(Field, { label: t('transformation') }, h(List, { items: contradictions.transformationConditions, empty: '—' })))) : null, session.risks?.length ? h('div', { className: 'dsh-wp-section' }, h('div', { className: 'dsh-wp-section-title' }, t('risks')), session.risks.map((risk, index) => h('div', { className: 'dsh-wp-field', key: index, style: { marginTop: '6px' } }, h('div', { className: 'dsh-wp-field-value' }, risk.risk), h('div', { className: 'dsh-wp-field-label' }, `${t('likelihood')}: ${levelText(t, risk.likelihood)} · ${t('impact')}: ${risk.impact}`), h('div', { className: 'dsh-wp-muted' }, `${t('mitigation')}: ${risk.mitigation} · ${t('trigger')}: ${risk.trigger}`)))) : null, session.verification?.length ? h('div', { className: 'dsh-wp-section' }, h('div', { className: 'dsh-wp-section-title' }, t('verification')), session.verification.map((item, index) => h('div', { className: 'dsh-wp-field', key: index, style: { marginTop: '6px' } }, h('div', { className: 'dsh-wp-field-value' }, item.item), h('div', { className: 'dsh-wp-muted' }, `${item.method} → ${item.evidence}`)))) : null, session.practiceLoop ? h('div', { className: 'dsh-wp-section' }, h('div', { className: 'dsh-wp-section-title' }, t('practiceLoop')), h('div', { className: 'dsh-wp-grid' }, h(Field, { label: t('plan') }, session.practiceLoop.plan), h(Field, { label: t('do') }, session.practiceLoop.do), h(Field, { label: t('check') }, session.practiceLoop.check), h(Field, { label: t('act') }, session.practiceLoop.act))) : null, h('div', { className: 'dsh-wp-section dsh-wp-muted' }, t('advancedHint')), h('div', { className: 'dsh-wp-section dsh-wp-muted dsh-wp-code' }, `${t('planId')}: ${session.planId || '—'}`));
        }
        // ── 1.5.0 进度图表化：把「做好了 / 卡住了」从一行 12px 文字升级为图表 ──
        // 数据只来自 session.stats / session.stages / session.statuses；全部是纯函数，
        // 无副作用、无新依赖；0/0 与脏数据收敛为「—」，绝不输出 NaN / Infinity。
        const PLAN_RING_SIZE = 44;
        const PLAN_RING_RADIUS = 18;
        const PLAN_RING_STROKE = 4;
        const PLAN_RING_CIRCUMFERENCE = 2 * Math.PI * PLAN_RING_RADIUS;
        function planCount(value) {
            const number = Number(value);
            if (!Number.isFinite(number))
                return 0;
            return Math.max(0, Math.round(number));
        }
        /*
         * [1.5.2] 计划级百分比的唯一算式。
         *
         * 1.5.1 及以前，同一页面上至少有三处各自 `Math.round(done / total * 100)`：
         * 卡片环（planCounts）、组头环（groupTotals）、按任务进度条（TaskBars / 总览柱状图）。
         * 三份实现口径相同只是巧合，任何一处单独改动都会让「同一张卡两个百分比」重现。
         * 现在只有这一个函数，其它地方一律调用它。
         */
        function planPercent(done, total) {
            return total > 0 ? Math.round((done / total) * 100) : null;
        }
        /*
         * [1.10.0] C-11：100% 只有一个来源。
         *
         * `done/total` 是「行数」，服务端的 `stats.progress` 是「加权完成度」，
         * 二者在 12 done + 1 blocked@95 时分别是 92 与 95（T3 实测）。界面只展示
         * 一个数：行数百分比；但只要加权口径还差一点（或全部行 done 却不可交付），
         * 就不允许显示成 100——"100%" 在这一页上必须同时意味着「每行都做完」。
         */
        function cappedPercent(raw, stats) {
            if (raw === null)
                return null;
            const weighted = Number(stats?.progress);
            if (raw >= 100 && Number.isFinite(weighted) && weighted < 100)
                return 99;
            if (raw > 100)
                return 100;
            return raw;
        }
        // 与 groupTotals 同一套口径：先夹到 [0,total]，再让「正在做/还没开始」
        // 吃掉剩余量，四段之和恒等于总数（构成条不会溢出或出现负宽度）。
        function planCounts(stats) {
            const source = stats || {};
            const total = planCount(source.total);
            const done = Math.min(planCount(source.done), total);
            const blocked = Math.min(planCount(source.blocked), total - done);
            const active = Math.min(planCount(source.inProgress), total - done - blocked);
            const pending = Math.max(0, total - done - blocked - active);
            return { total, done, active, blocked, pending, percent: cappedPercent(planPercent(done, total), source) };
        }
        /*
         * [1.5.2] 完成语义的第二道保险：状态文案必须服从计数事实。
         *
         * 后端已保证「工作项全部 done ⇒ phase=done」（`reconcilePhase`）。这里再兜一层，
         * 让任何历史载荷、旧缓存或第三方构造的 payload 都不可能渲染出「100% + 正在
         * 收尾」：计数齐全且全部完成时一律按「已完成」呈现；反过来，phase 说 done
         * 但计数里还有没做完的项时，按真实计数降级，避免「已完成下面挂着没做完的活」。
         *
         * 计数未知（total=0，例如已取消或尚未拆解）时不动原始 phase——此时没有事实
         * 可以覆盖它，硬改会把「进行中/已完成」的分组依据一起抹掉。
         * 「integrating」只在计数证明全部完成时升级为 done，否则保留原语义（回放旧会话）。
         */
        function planPhaseOf(rawPhase, counts) {
            const phase = String(rawPhase ?? 'pending');
            if (counts.total > 0) {
                if (counts.done === counts.total)
                    return 'done';
                if (phase === 'done') {
                    if (counts.blocked > 0)
                        return 'blocked';
                    if (counts.active > 0)
                        return 'executing';
                    return 'pending';
                }
            }
            return phase;
        }
        /*
         * [1.8.4] 一张卡片的阶段只能有一个结论，且必须让「存活事实」拥有否决权。
         *
         * 事故截图（2026-10-30 20:06:33）里同一张卡在「已结束」组，第 4 步却写着
         * 「正在做」。根因在后端（`turn/end` 早于异步派发结束），但展示层同样要能
         * 自保：服务端现在把 `running` 一起下发，这里据此兜一层——载荷同时说
         * 「已结束」和「派发仍在跑」时，以存活事实为准，绝不渲染「已结束」。
         * 老载荷没有 `running` 字段（undefined），行为保持原样。
         */
        function sessionPhaseOf(session, counts) {
            const resolved = counts ?? planCounts(session?.stats || {});
            const phase = planPhaseOf(session?.phase || 'pending', resolved);
            if (phase === 'ended' && session?.running === true) {
                const suspended = String(session?.suspendedPhase ?? '');
                return suspended !== '' && suspended !== 'ended' ? suspended : 'executing';
            }
            return phase;
        }
        function planStatusMap(statuses) {
            const byId = new Map();
            for (const item of Array.isArray(statuses) ? statuses : []) {
                if (item && item.subtaskId != null)
                    byId.set(String(item.subtaskId), item);
            }
            return byId;
        }
        function planTaskEntries(stages, statuses) {
            const byId = planStatusMap(statuses);
            const entries = [];
            for (const stage of Array.isArray(stages) ? stages : []) {
                const subtasks = Array.isArray(stage?.subtasks) ? stage.subtasks : [];
                for (const subtask of subtasks) {
                    if (subtask?.id == null)
                        continue;
                    const item = byId.get(String(subtask.id));
                    if (subtask?.supersededAt || item?.closure === 'replanned')
                        continue;
                    entries.push({ title: String(subtask?.title ?? ''), status: String(item?.status ?? 'pending') });
                }
            }
            return entries;
        }
        // 当前阶段＝第一个有「正在做」的阶段；否则第一个还没全部做完的阶段。
        function planCurrentStageId(rows) {
            const running = rows.find((row) => row.active > 0);
            if (running)
                return running.id;
            const open = rows.find((row) => row.tone !== 'done');
            return open ? open.id : null;
        }
        function planStageRows(stages, statuses) {
            const byId = planStatusMap(statuses);
            const rows = [];
            const list = Array.isArray(stages) ? stages : [];
            list.forEach((stage, index) => {
                /*
                 * [1.11.0] 被重规划替换的旧行不参与阶段步进条（T10 N1）。
                 *
                 * 卡片头部按 `definedSubtaskCount` 已排除 `supersededAt`，这里却把
                 * 计划定义里的全部行都算进分母，于是重规划后出现「头部 100%，
                 * 阶段条 1/2 做好了」的双口径。旧行仍是审计记录（下面按状态行渲染、
                 * 灰化），但不再是「还要做的工作」，所以不进入 total/done/active/
                 * blocked 四个计数；一个阶段若只剩旧行，整段也不再显示。
                 */
                const allSubtasks = Array.isArray(stage?.subtasks) ? stage.subtasks : [];
                const subtasks = allSubtasks.filter((subtask) => !subtask?.supersededAt);
                if (allSubtasks.length > 0 && subtasks.length === 0)
                    return;
                let done = 0;
                let active = 0;
                let blocked = 0;
                for (const subtask of subtasks) {
                    const status = subtask?.id == null ? undefined : byId.get(String(subtask.id))?.status;
                    if (status === 'done')
                        done += 1;
                    else if (status === 'in_progress')
                        active += 1;
                    else if (status === 'blocked')
                        blocked += 1;
                }
                const total = subtasks.length;
                const tone = blocked > 0
                    ? 'blocked'
                    : total > 0 && done === total
                        ? 'done'
                        : active > 0 || done > 0 ? 'active' : 'pending';
                rows.push({
                    id: String(stage?.id ?? `stage-${index}`),
                    name: String(stage?.name ?? ''),
                    index,
                    total,
                    done,
                    active,
                    blocked,
                    tone,
                    current: false,
                });
            });
            const currentId = planCurrentStageId(rows);
            return rows.map((row) => ({ ...row, current: row.id === currentId }));
        }
        // 「现在在做什么」：卡住优先（需要人介入），其次是正在做，再次是全部做完/还没开始。
        function planNow(t, counts, entries) {
            const withTitle = (label, title) => (title ? `${label} · ${title}` : label);
            if (counts.blocked > 0) {
                const blocked = entries.find((entry) => entry.status === 'blocked');
                return { state: 'blocked', text: withTitle(t('stats.blocked'), blocked?.title) };
            }
            if (counts.active > 0) {
                const active = entries.find((entry) => entry.status === 'in_progress');
                return { state: 'active', text: withTitle(t('stats.inProgress'), active?.title) };
            }
            if (counts.total > 0 && counts.done === counts.total)
                return { state: 'done', text: t('helpDone') };
            /*
             * [1.5.2] 部分完成不再落到「还没开始」。
             *
             * `done>0` 但没有 blocked、也没有 in_progress 时（预算把剩余项重置成
             * pending，或剩余项还没轮到），旧代码直接返回 `stats.pending`「还没开始」，
             * 与同一张卡上的「1/2 做好了」和 50% 直接冲突（T5 C5）。
             */
            if (counts.done > 0) {
                return { state: 'active', text: fill(t('nowRemaining'), { n: counts.total - counts.done }) };
            }
            return { state: 'pending', text: t('stats.pending') };
        }
        function PlanRing({ percent }) {
            const value = percent === null ? null : Math.max(0, Math.min(100, Math.round(percent)));
            // 0% 时不画弧：圆头端点会在 12 点方向留下一个与「已完成」混淆的小点。
            const arc = value === null ? 0 : (value / 100) * PLAN_RING_CIRCUMFERENCE;
            return h('span', {
                className: 'dsh-wp-planviz-ring',
                'aria-hidden': 'true',
                'data-zero': value === 0 ? 'true' : 'false',
            }, h('svg', { viewBox: `0 0 ${PLAN_RING_SIZE} ${PLAN_RING_SIZE}`, width: PLAN_RING_SIZE, height: PLAN_RING_SIZE, focusable: 'false' }, h('circle', {
                className: 'dsh-wp-planring-track',
                cx: PLAN_RING_SIZE / 2,
                cy: PLAN_RING_SIZE / 2,
                r: PLAN_RING_RADIUS,
                fill: 'none',
                strokeWidth: PLAN_RING_STROKE,
            }), value !== null && value > 0
                ? h('circle', {
                    className: 'dsh-wp-planring-arc',
                    cx: PLAN_RING_SIZE / 2,
                    cy: PLAN_RING_SIZE / 2,
                    r: PLAN_RING_RADIUS,
                    fill: 'none',
                    strokeWidth: PLAN_RING_STROKE,
                    strokeLinecap: 'round',
                    strokeDasharray: `${arc} ${PLAN_RING_CIRCUMFERENCE - arc}`,
                    transform: `rotate(-90 ${PLAN_RING_SIZE / 2} ${PLAN_RING_SIZE / 2})`,
                })
                : null));
        }
        function PlanLegend({ t, counts }) {
            const items = [
                { kind: 'done', label: t('stats.done'), count: counts.done },
                { kind: 'active', label: t('stats.inProgress'), count: counts.active },
                { kind: 'blocked', label: t('stats.blocked'), count: counts.blocked },
                { kind: 'pending', label: t('stats.pending'), count: counts.pending },
            ];
            return h('div', { className: 'dsh-wp-planviz-legend' }, items.map((item) => h('span', {
                key: item.kind,
                className: 'dsh-wp-planviz-legend-item',
                'data-kind': item.kind,
                'data-count': String(item.count),
            }, h('span', { className: 'dsh-wp-planviz-legend-dot', 'aria-hidden': 'true' }), `${item.label} ${item.count}`)));
        }
        function PlanSegments({ counts }) {
            const segments = [
                { kind: 'done', count: counts.done },
                { kind: 'active', count: counts.active },
                { kind: 'blocked', count: counts.blocked },
                { kind: 'pending', count: counts.pending },
            ];
            return h('div', {
                className: 'dsh-wp-planviz-bar',
                'aria-hidden': 'true',
                'data-total': String(counts.total),
            }, counts.total === 0
                ? null
                : segments.map((segment) => (segment.count > 0
                    ? h('span', {
                        key: segment.kind,
                        className: 'dsh-wp-planviz-seg',
                        'data-kind': segment.kind,
                        'data-count': String(segment.count),
                        style: { flexGrow: segment.count },
                    })
                    : null)));
        }
        function PlanStepper({ t, rows }) {
            if (rows.length < 1 || rows.length > 12)
                return null;
            return h('div', { className: 'dsh-wp-stepper', 'aria-hidden': 'true', 'data-stages': String(rows.length) }, rows.map((row) => {
                // [1.5.2] 只按 done 计。旧式把 blocked/active 也算「触达」，于是环 50%
                // 时阶段条已经全满（T5 C7）——同一张卡两个「完成度」。
                const reach = row.total > 0 ? (row.done / row.total) * 100 : 0;
                const width = row.tone === 'pending' ? 0 : reach;
                return h('span', {
                    key: row.id,
                    className: 'dsh-wp-stepper-seg',
                    'data-stage-id': row.id,
                    'data-tone': row.tone,
                    'data-current': row.current ? 'true' : 'false',
                    title: `${stageLabel(t, row.index)} ${row.done}/${row.total} ${t('stats.done')}`,
                }, h('span', {
                    className: 'dsh-wp-stepper-fill',
                    'data-width': String(Math.round(width)),
                    style: { width: `${width}%` },
                }));
            }));
        }
        function PlanViz({ t, counts, now, rows }) {
            /*
             * [1.5.2] data-state 也是「完成语义」的一个读者。
             *
             * 旧实现只看 percent：0% 的 pending 卡拿到 data-state="active"，
             * 而 100% 的卡即使 phase 说 integrating 也是 "done"（T5 C13/C1）。
             * 现在与胶囊、分组、环共用计数：全 done 才 done，0 且有未完成才 idle。
             */
            const state = counts.percent === null
                ? 'idle'
                : counts.blocked > 0
                    ? 'blocked'
                    : counts.total > 0 && counts.done === counts.total
                        ? 'done'
                        : counts.done > 0 || counts.active > 0 ? 'active' : 'idle';
            return h('div', {
                className: 'dsh-wp-planviz',
                'data-percent': counts.percent === null ? 'none' : String(counts.percent),
                'data-alarm': counts.blocked > 0 ? 'true' : 'false',
                'data-state': state,
            }, h(PlanRing, { percent: counts.percent }), h('div', { className: 'dsh-wp-planviz-head' }, h('span', { className: 'dsh-wp-planviz-pct' }, counts.percent === null ? '—' : `${counts.percent}%`), h('span', { className: 'dsh-wp-planviz-scope' }, `${t('scopeThis')} ${counts.done}/${counts.total} ${t('stats.done')}`), counts.blocked > 0
                ? h('span', { className: 'dsh-wp-planviz-alarm' }, `${counts.blocked} ${t('stats.blocked')}`)
                : null, h('span', { className: 'dsh-wp-planviz-now', 'data-state': now.state }, h('span', { className: 'dsh-wp-planviz-now-dot', 'aria-hidden': 'true' }), h('span', { className: 'dsh-wp-planviz-now-text' }, now.text))), h(PlanSegments, { counts }), h(PlanLegend, { t, counts }), h(PlanStepper, { t, rows }));
        }
        /*
         * [1.12.0] 「分步进度」每一步的展开状态。
         *
         * 默认不展开；只有用户亲手点开/收起的步骤才写进 localStorage
         * （存的是「已展开的步骤 id」集合，而不是布尔值数组，新增步骤天然收起）。
         * 读不到 localStorage（隐私模式、旧 WebView、测试环境）时退回纯内存状态，
         * 不让存储失败影响交互。轮询刷新、重渲染、状态回放都不会改动这份状态。
         */
        const PLANROW_STORAGE_PREFIX = 'dsh-workplan:planrow-open:v1';
        function planRowStorageKey(sessionId) {
            return `${PLANROW_STORAGE_PREFIX}:${String(sessionId ?? '')}`;
        }
        function readPlanRowOpen(sessionId) {
            try {
                const storage = typeof window !== 'undefined' ? window.localStorage : undefined;
                if (!storage || typeof storage.getItem !== 'function')
                    return [];
                const raw = storage.getItem(planRowStorageKey(sessionId));
                if (!raw)
                    return [];
                const parsed = JSON.parse(raw);
                if (!Array.isArray(parsed))
                    return [];
                return Array.from(new Set(parsed.filter((id) => typeof id === 'string' && id !== '')));
            }
            catch {
                return [];
            }
        }
        function writePlanRowOpen(sessionId, ids) {
            try {
                const storage = typeof window !== 'undefined' ? window.localStorage : undefined;
                if (!storage || typeof storage.setItem !== 'function')
                    return;
                storage.setItem(planRowStorageKey(sessionId), JSON.stringify(ids));
            }
            catch {
                // 配额已满或存储被禁用：保留内存状态，不影响本次交互。
            }
        }
        function planRowDomId(sessionId, rowId) {
            const safe = `${String(sessionId ?? '')}-${String(rowId ?? '')}`.replace(/[^A-Za-z0-9_-]+/g, '-');
            return `dsh-wp-planrow-${safe}`;
        }
        function planStepStateText(t, tone) {
            return tone === 'done'
                ? t('stats.done')
                : tone === 'active' ? t('stats.inProgress') : tone === 'blocked' ? t('stats.blocked') : t('stats.pending');
        }
        function planTaskStatus(value) {
            return value === 'done' || value === 'in_progress' || value === 'blocked' ? value : 'pending';
        }
        /*
         * 收起态与截图逐项一致：状态点、第 N 步：名称、进度条、done/total、状态词，
         * 只多一个折叠箭头。展开态放「该步摘要」（目标、检查点、子任务状态）；
         * 完整明细仍由下方的阶段卡承担，避免 D-6 未拍板时出现两份完全相同的详情。
         */
        function PlanStepRow({ t, row, stage, statuses, open, onToggle, panelId, }) {
            const width = row.total > 0 ? (row.done / row.total) * 100 : 0;
            const stop = (event) => {
                if (event && typeof event.stopPropagation === 'function')
                    event.stopPropagation();
            };
            const handleClick = (event) => {
                stop(event);
                onToggle(!open);
            };
            const handleKeyDown = (event) => {
                const key = event?.key;
                // 原生 button 已经把 Enter/Space 变成 click；这里只阻止按键冒泡到外层卡片。
                if (key === 'Enter' || key === ' ' || key === 'Spacebar')
                    stop(event);
            };
            const byId = new Map();
            for (const item of Array.isArray(statuses) ? statuses : []) {
                if (item && item.subtaskId != null)
                    byId.set(String(item.subtaskId), item);
            }
            const subtasks = (Array.isArray(stage?.subtasks) ? stage.subtasks : [])
                .filter((subtask) => !subtask?.supersededAt);
            return h('section', {
                className: 'dsh-wp-planrow',
                'data-tone': row.tone,
                'data-current': row.current ? 'true' : 'false',
                'data-open': open ? 'true' : 'false',
            }, h('button', {
                type: 'button',
                className: 'dsh-wp-planrow-toggle',
                'aria-expanded': open,
                'aria-controls': panelId,
                onClick: handleClick,
                onKeyDown: handleKeyDown,
            }, h('span', { className: 'dsh-wp-planrow-chevron', 'aria-hidden': 'true' }), h('span', { className: 'dsh-wp-planrow-dot', 'aria-hidden': 'true' }), h('span', { className: 'dsh-wp-planrow-name' }, `${stageLabel(t, row.index)}：${row.name}`), h('span', { className: 'dsh-wp-planrow-bar' }, h('span', {
                className: 'dsh-wp-planrow-fill',
                'data-width': String(Math.round(width)),
                style: { width: `${width}%` },
            })), h('span', { className: 'dsh-wp-planrow-count' }, `${row.done}/${row.total}`), h('span', { className: 'dsh-wp-planrow-state' }, planStepStateText(t, row.tone))), h('div', { id: panelId, className: 'dsh-wp-planrow-panel', hidden: !open }, h('div', { className: 'dsh-wp-planrow-detail' }, stage?.goal
                ? h('div', { className: 'dsh-wp-planrow-goal' }, h('strong', null, `${t('what')}：`), String(stage.goal))
                : null, stage?.checkpoint
                ? h('div', { className: 'dsh-wp-planrow-checkpoint' }, h('strong', null, `${t('checkpoint')}：`), String(stage.checkpoint))
                : null, subtasks.length
                ? h('ul', { className: 'dsh-wp-planrow-tasks' }, subtasks.map((subtask, index) => {
                    const status = planTaskStatus(byId.get(String(subtask?.id))?.status);
                    return h('li', {
                        key: String(subtask?.id ?? index),
                        className: 'dsh-wp-planrow-task',
                        'data-status': status,
                    }, h('span', { className: 'dsh-wp-planrow-task-dot', 'aria-hidden': 'true' }), h('span', { className: 'dsh-wp-planrow-task-title' }, `${t('workPrefix')} ${index + 1}：${String(subtask?.title ?? '')}`), h('span', { className: 'dsh-wp-planrow-task-dept' }, deptName(t, subtask?.department)), h('span', { className: 'dsh-wp-planrow-task-state' }, t(`status.${status}`)));
                }))
                : null)));
        }
        // 展开后的「分步进度」：逐阶段行 + 总体进度（与环/组头同一个计数口径）。
        function PlanOverview({ t, stats, counts, rows, stages, statuses, sessionId, openRows, onToggleRow, }) {
            const stagesById = new Map();
            for (const stage of Array.isArray(stages) ? stages : []) {
                if (stage?.id != null)
                    stagesById.set(String(stage.id), stage);
            }
            return h('div', {
                className: 'dsh-wp-planoverview',
                'data-plan-total': String(counts.total),
                'data-plan-done': String(counts.done),
            }, h('div', { className: 'dsh-wp-planoverview-head' }, h('span', { className: 'dsh-wp-planoverview-title' }, t('vizStageTitle')), h('span', null, `${counts.done}/${counts.total} ${t('stats.done')}`)), h('div', { className: 'dsh-wp-planoverview-stats' }, 
            /*
             * [1.8.4] 一张卡只允许一个百分比口径。
             *
             * 这里以前显示加权进度，卡片其余位置显示计数百分比，于是同一张卡同时
             * 出现「73%」（环、组头、本计划 11/15）和「总体进度（加权）80%」——
             * 两者都算得对，但用户看到的是自相矛盾（T3 实测）。展示口径统一为
             * 计数百分比：它就是环、组头、图例共用的那个数，也是用户能数出来的数。
             */
            h('span', null, `${t('vizOverall')} ${counts.percent === null ? '—' : `${counts.percent}%`}`), h('span', null, `${counts.active} ${t('stats.inProgress')} · ${counts.pending} ${t('stats.pending')}`), counts.blocked > 0 ? h('span', null, `${counts.blocked} ${t('stats.blocked')}`) : null), rows.length
                ? h('div', { className: 'dsh-wp-planrows' }, rows.map((row) => {
                    const panelId = `${planRowDomId(sessionId, row.id)}-panel`;
                    return h(PlanStepRow, {
                        key: row.id,
                        t,
                        row,
                        stage: stagesById.get(String(row.id)),
                        statuses,
                        open: openRows.includes(row.id),
                        onToggle: (next) => onToggleRow(row.id, next),
                        panelId,
                    });
                }))
                : null);
        }
        function SessionCard({ session, t, open, onToggle }) {
            const domId = `dsh-wp-session-${session.sessionId}`;
            /*
             * [1.12.0] 受控状态：展开哪几步只由这里决定，初始值只来自 localStorage
             * （默认空集）。不按「当前步骤」或进度自动展开，也不在数据更新时重置；
             * 卡片收起再展开时，PlanOverview 重新挂载也拿得到同一份选择。
             */
            const [openPlanRows, setOpenPlanRows] = useState(() => readPlanRowOpen(session.sessionId));
            const togglePlanRow = (rowId, next) => {
                const nextOpen = next
                    ? [...openPlanRows.filter((id) => id !== rowId), rowId]
                    : openPlanRows.filter((id) => id !== rowId);
                setOpenPlanRows(nextOpen);
                writePlanRowOpen(session.sessionId, nextOpen);
            };
            const stats = session.stats || {};
            // 1.5.0：折叠卡摘要＝图表（环 + 百分比 + 四段构成条 + 图例 + 阶段步进条）；
            // 数字仍只来自 session.stats，与旧头部的口径完全一致，不引入第二套统计。
            const counts = planCounts(stats);
            /*
             * [1.5.2] 卡片的色调与胶囊文案也走统一对账：只要计数显示全部完成，
             * 胶囊就必须是「已完成」，视觉档位也必须是 done。截图里那张卡之所以
             * 「100% + 正在收尾 + 留在进行中组」，就是因为这三个读者各读各的字段。
             */
            const phase = sessionPhaseOf(session, counts);
            const tone = phaseTone(phase);
            const departments = Array.isArray(session.departments) ? session.departments : [];
            const statuses = Array.isArray(session.statuses) ? session.statuses : [];
            const stageRows = planStageRows(session.stages, statuses);
            const now = planNow(t, counts, planTaskEntries(session.stages, statuses));
            return h('article', { id: domId, 'data-session-id': session.sessionId, className: `dsh-wp-session dsh-wp-tone-${tone}` }, h(Collapse, {
                id: `dsh-wp-collapse-${session.sessionId}`,
                open: open === true,
                onOpenChange: onToggle,
                className: 'dsh-wp-session-collapse',
                panelClassName: 'dsh-wp-session-body',
                title: session.title || t('panel'),
                meta: h(PlanViz, { t, counts, now, rows: stageRows }),
                badge: h(Pill, { tone }, phaseLabel(phase, session, t)),
            }, session.updatedAt
                ? h('div', { className: 'dsh-wp-meta dsh-wp-session-updated' }, `${t('updatedAt')} ${formatTime(session.updatedAt)}`)
                : null, open === true ? h(PlanOverview, {
                t,
                stats,
                counts,
                rows: stageRows,
                stages: session.stages,
                statuses,
                sessionId: session.sessionId,
                openRows: openPlanRows,
                onToggleRow: togglePlanRow,
            }) : null, session.degraded ? h('div', { className: 'dsh-wp-banner dsh-wp-banner--degraded' }, h('strong', null, t('degraded')), h('div', null, plainError(session.error || '')), h('div', { className: 'dsh-wp-muted' }, t('degradedHint'))) : null, 
            /*
             * [1.11.0] 执行中收到的需求变更（T10 N5）。
             *
             * 服务端从 1.11.0 起把 `changeRequest` 放进每份载荷，但卡片原先
             * 一字不显示：用户提了变更、工具也回了「已记录」，进度栏却看不出
             * 来，只能等主 Agent 自己再解释一遍。这里只显示「已记录 + 原文 +
             * 何时生效」，不显示任何未落地的承诺。
             */
            session.changeRequest?.status === 'pending'
                ? h('div', { className: 'dsh-wp-banner dsh-wp-banner--degraded' }, h('strong', null, t('changePending')), h('div', { className: 'dsh-wp-muted' }, t('changePendingHint')), typeof session.changeRequest.text === 'string' && session.changeRequest.text
                    ? h('div', { className: 'dsh-wp-error-text' }, plainError(session.changeRequest.text))
                    : null) : null, 
            /*
             * [1.10.0] C-09：把服务端已经下发、却从来没人读的交付门禁搬上界面。
             *
             * 1.9.1 的载荷里一直带着 `deliveryReady / deliveryBlockers`（present 用的
             * 就是同一份判定），但 `client.ts` 一处都没消费。于是「13/13、100%、绿」，
             * 而 present 被拒——「进度 100% ≠ 可交付」这条事实在界面上完全不可见。
             */
            session.deliveryReady === false
                ? h('div', { className: 'dsh-wp-banner dsh-wp-banner--degraded' }, h('strong', null, t('notDeliverable')), h('div', { className: 'dsh-wp-muted' }, t('notDeliverableHint')), Array.isArray(session.deliveryBlockers) && session.deliveryBlockers.length
                    ? h('ul', { className: 'dsh-wp-muted' }, session.deliveryBlockers.slice(0, 6).map((blocker, index) => h('li', { key: index }, plainError(String(blocker)))))
                    : null) : null, h(Guide, { session, t }), departments.length ? h('div', { className: 'dsh-wp-section' }, h('div', { className: 'dsh-wp-section-title' }, t('who')), h('div', { className: 'dsh-wp-departments' }, departments.map((dept) => h(Pill, { key: dept.id, tone: dept.blocked > 0 ? 'blocked' : dept.done === dept.total ? 'done' : 'active' }, `${deptName(t, dept.id)} ${dept.done}/${dept.total} ${t('stats.done')}`)))) : null, h('div', { className: 'dsh-wp-section' }, h('div', { className: 'dsh-wp-section-title' }, t('steps')), (session.stages || []).map((stage, index) => h(StageCard, {
                key: stage.id,
                stage,
                statuses: session.statuses || [],
                index,
                t,
            }))), Analysis({ session, t }), Array.isArray(session.errors) && session.errors.length
                ? h('div', { className: 'dsh-wp-section' }, h('div', { className: 'dsh-wp-section-title' }, t('error')), h('div', { className: 'dsh-wp-error-text' }, session.errors.map(plainError).join('；')))
                : null));
        }
        const CHART_URL = '/dsh-workplan/vendor/chart.umd.js';
        let chartLibPromise = null;
        function loadChartLib() {
            if (chartLibPromise)
                return chartLibPromise;
            chartLibPromise = new Promise((resolve) => {
                const scope = typeof window === 'undefined' ? null : window;
                if (!scope || !scope.document) {
                    resolve(null);
                    return;
                }
                if (scope.Chart) {
                    resolve(scope.Chart);
                    return;
                }
                const script = scope.document.createElement('script');
                script.src = CHART_URL;
                script.async = true;
                script.onload = () => resolve(scope.Chart || null);
                script.onerror = () => resolve(null);
                scope.document.head.appendChild(script);
            });
            return chartLibPromise;
        }
        function GroupCharts({ liveCount, doneCount, liveBars, hiddenBars, t }) {
            // 用「状态当 ref」：宿主注入的 React 兼容层不保证有 useRef（实测会抛
            // useRef is not a function），而 useState 一定可用；节点变化才更新，
            // 避免 ref 回调触发无意义的重渲染循环。
            const [wrapEl, setWrapEl] = useState(null);
            // 'fallback' renders a pure-CSS split bar from the first paint, so the
            // card is never an empty canvas while Chart.js is still loading (or when
            // the script is unavailable, e.g. the host has not been restarted yet).
            const [chartState, setChartState] = useState('fallback');
            const barKey = JSON.stringify(liveBars || []);
            // 主题切换要重建图表：文字色 ink 只在建图那一刻从 body 读一次，不重建就会
            // 一直用旧主题的颜色（深色底上压深色字）。主题包通过 body 上的
            // data-ds-dark-theme 属性切换，监听它即可，不引入任何依赖。
            const [themeTick, setThemeTick] = useState(0);
            useEffect(() => {
                if (typeof MutationObserver === 'undefined' || typeof document === 'undefined')
                    return;
                const observer = new MutationObserver(() => setThemeTick((n) => n + 1));
                observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
                return () => observer.disconnect();
            }, []);
            useEffect(() => {
                let dropped = false;
                const charts = [];
                const reduced = typeof window !== 'undefined' && window.matchMedia
                    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                loadChartLib().then((lib) => {
                    if (dropped || !lib || !wrapEl)
                        return;
                    const host = wrapEl;
                    // --dsw-alias-* 由主题包定义在 <body> 上，<html> 读不到自定义属性时会得到 ''，
                    // 于是恒回退 #e2e8f0：浅色主题下对白底只有 1.14:1，图例与坐标轴几乎不可见
                    // （T4 实测）。改读 body 后浅色 17.43:1 / 深色 15.01:1。
                    const ink = getComputedStyle(document.body).getPropertyValue('--dsw-alias-label-primary').trim() || '#e2e8f0';
                    const canvasA = host.querySelector('canvas[data-chart="groups"]');
                    const canvasB = host.querySelector('canvas[data-chart="live"]');
                    try {
                        if (canvasA && (liveCount + doneCount) > 0) {
                            const ctx = canvasA.getContext('2d');
                            const liveFill = ctx.createLinearGradient(0, 0, 0, 210);
                            liveFill.addColorStop(0, '#fdba74');
                            liveFill.addColorStop(1, '#ea580c');
                            const doneFill = ctx.createLinearGradient(0, 0, 0, 210);
                            doneFill.addColorStop(0, '#7dd3fc');
                            doneFill.addColorStop(1, '#0369a1');
                            charts.push(new lib(canvasA, {
                                type: 'doughnut',
                                data: {
                                    labels: [t('chartOpen'), t('chartDone')],
                                    datasets: [{ data: [liveCount, doneCount], backgroundColor: [liveFill, doneFill], borderWidth: 0, hoverOffset: 5 }],
                                },
                                options: {
                                    responsive: true, maintainAspectRatio: false, cutout: '66%',
                                    animation: reduced ? false : { duration: 720, easing: 'easeOutQuart' },
                                    plugins: {
                                        legend: { position: 'bottom', labels: { color: ink, usePointStyle: true, pointStyle: 'circle', boxWidth: 9, boxHeight: 9, padding: 14 } },
                                        tooltip: { callbacks: { label: (item) => ` ${item.label}: ${item.parsed}` } },
                                    },
                                },
                            }));
                        }
                        if (canvasB && liveBars.length) {
                            charts.push(new lib(canvasB, {
                                type: 'bar',
                                data: {
                                    labels: liveBars.map((bar) => bar.label),
                                    datasets: [{ data: liveBars.map((bar) => bar.value), backgroundColor: 'rgba(249,115,22,.85)', borderRadius: 6, barThickness: 15 }],
                                },
                                options: {
                                    indexAxis: 'y', responsive: true, maintainAspectRatio: false,
                                    animation: reduced ? false : { duration: 720, easing: 'easeOutQuart' },
                                    scales: {
                                        x: { min: 0, max: 100, ticks: { color: ink, callback: (value) => `${value}%` }, grid: { color: 'rgba(148,163,184,.18)' } },
                                        y: { ticks: { color: ink, font: { size: 11 } }, grid: { display: false } },
                                    },
                                    plugins: { legend: { display: false }, tooltip: { callbacks: { label: (item) => ` ${item.parsed.x}% ${t('stats.done')}` } } },
                                },
                            }));
                        }
                    }
                    catch (error) {
                        /* Charts are decoration: a canvas failure must never break the panel. */
                    }
                    if (!dropped && charts.length)
                        setChartState('ready');
                });
                return () => {
                    dropped = true;
                    for (const chart of charts) {
                        try {
                            chart.destroy();
                        }
                        catch (error) { /* ignore */ }
                    }
                };
            }, [liveCount, doneCount, barKey, t, wrapEl, themeTick]);
            const sum = liveCount + doneCount;
            const livePct = sum > 0 ? (liveCount / sum) * 100 : 0;
            const donePct = sum > 0 ? (doneCount / sum) * 100 : 0;
            return h('div', {
                className: `dsh-wp-charts dsh-wp-charts--${chartState}`,
                ref: (node) => { if (node !== wrapEl)
                    setWrapEl(node); },
            }, h('div', { className: 'dsh-wp-chart-card' }, h('div', { className: 'dsh-wp-chart-title' }, t('chartGroups')), 
            // canvas 必须始终在 DOM 里：图表是先有 canvas 才能建，建完才把
            // chartState 置 ready。若用 chartState 门控 canvas，就形成
            // 「无 canvas → 不建图 → 不 ready → 无 canvas」的死循环（T3 实测
            // 探针输出 canvasNodes:0 / fallbackBars:1）。改为并存：
            // fallback 在 ready 前可见，ready 后由 CSS 隐藏，canvas 反向隐藏。
            h('div', { className: 'dsh-wp-chart-canvas' }, h('canvas', { 'data-chart': 'groups', role: 'img', 'aria-label': `${t('chartOpen')} ${liveCount} / ${t('chartDone')} ${doneCount}` })), chartState !== 'ready'
                ? h('div', { className: 'dsh-wp-fallback' }, h('div', { className: 'dsh-wp-fallback-bar', role: 'img', 'aria-label': `${t('chartOpen')} ${liveCount} / ${t('chartDone')} ${doneCount}` }, h('span', { className: 'dsh-wp-fallback-live', style: { width: `${livePct}%` } }), h('span', { className: 'dsh-wp-fallback-done', style: { width: `${donePct}%` } })), h('div', { className: 'dsh-wp-fallback-legend' }, h('span', null, h('i', { className: 'dsh-wp-fallback-key dsh-wp-fallback-key--live' }), `${t('chartOpen')} ${liveCount}`), h('span', null, h('i', { className: 'dsh-wp-fallback-key dsh-wp-fallback-key--done' }), `${t('chartDone')} ${doneCount}`)))
                : null), (liveBars || []).length
                ? h('div', { className: 'dsh-wp-chart-card' }, h('div', { className: 'dsh-wp-chart-title' }, t('chartLive')), h('div', { className: 'dsh-wp-chart-canvas' }, h('canvas', { 'data-chart': 'live', role: 'img', 'aria-label': t('chartLive') })), hiddenBars > 0 ? h('div', { className: 'dsh-wp-chart-more' }, fill(t('chartMore'), { n: hiddenBars })) : null)
                : null);
        }
        /**
         * 极简 `{name}` 插值：语序留在 locale 里（中文/英文词序不同），代码只负责替换。
         * 未提供的占位符原样保留——宁可露出 `{pct}`，也不渲染出 undefined。
         */
        function fill(template, vars) {
            return String(template).replace(/\{(\w+)\}/g, (match, key) => {
                if (!vars || !(key in vars))
                    return match;
                const value = vars[key];
                return value === null || value === undefined ? match : String(value);
            });
        }
        /**
         * 组头完成度聚合——这是 T6 把「一眼看清」变成可测试属性的口径。
         *
         * 只读 T1 已确认的 `session.stats`，不新增接口、不改下发格式：
         *  - total = Σ stats.total，负数与非有限值按 0 计（脏数据不污染分母）
         *  - done  = Σ stats.done，再夹到 [0, total]（done > total 的脏数据不会显示 >100%）
         *  - open  = total - done，所以「进行中 N / 已完成 M」两数相加恒等于 total
         *  - percent = total > 0 ? round(done / total * 100) : null
         *    total 为 0（还没拆出子任务、或阶段处于 degraded）时返回 null，
         *    由文案层输出「完成率暂无数据」，因此永远不会出现 NaN / Infinity。
         *  - active/pending/blocked 只用于 aria 明细，不参与分组判定。
         */
        function groupTotals(list) {
            const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
            let total = 0;
            let done = 0;
            let active = 0;
            let pending = 0;
            let blocked = 0;
            for (const session of Array.isArray(list) ? list : []) {
                const stats = (session && session.stats) || {};
                total += num(stats.total);
                done += num(stats.done);
                active += num(stats.inProgress);
                pending += num(stats.pending);
                blocked += num(stats.blocked);
            }
            total = Math.max(0, total);
            done = Math.min(total, Math.max(0, done));
            return {
                total,
                done,
                open: total - done,
                percent: planPercent(done, total),
                active: Math.max(0, active),
                pending: Math.max(0, pending),
                blocked: Math.max(0, blocked),
            };
        }
        /**
         * 零依赖完成度环：两笔内联 SVG 圆（底槽 + 弧），不引第三方库、不用 canvas。
         * 纯装饰（aria-hidden）——百分比同时以纯文本出现在摘要行里，
         * 所以色觉障碍、对比度不足、甚至关掉图形时都仍可读出进度（WCAG 1.4.1 冗余编码）。
         * 弧线色 #0284c7：浅色 #fafafb 上 3.93:1、深色 #1b1c1f 上 4.16:1，均 ≥3:1 图形对比。
         * 0% 不画弧（避免圆头端点在 0 处留下一个小点），中心仍写 0%；未知写「—」。
         */
        function GroupRing({ percent }) {
            const size = 44;
            const radius = 18;
            const stroke = 4;
            const circumference = 2 * Math.PI * radius;
            const value = typeof percent === 'number' && Number.isFinite(percent)
                ? Math.min(100, Math.max(0, percent))
                : null;
            const arc = value === null ? 0 : (value / 100) * circumference;
            return h('span', {
                className: 'dsh-wp-group-ring',
                'aria-hidden': 'true',
                // 0% 与「暂无数据」必须在视觉上可区分：0% 加粗零轨（≥3:1），无数则细轨 + 破折号。
                'data-zero': value === 0 ? 'true' : 'false',
            }, h('svg', { viewBox: `0 0 ${size} ${size}`, width: size, height: size, focusable: 'false' }, h('circle', {
                className: 'dsh-wp-group-ring-track',
                cx: size / 2,
                cy: size / 2,
                r: radius,
                fill: 'none',
                strokeWidth: stroke,
            }), value !== null && value > 0
                ? h('circle', {
                    className: 'dsh-wp-group-ring-arc',
                    cx: size / 2,
                    cy: size / 2,
                    r: radius,
                    fill: 'none',
                    strokeWidth: stroke,
                    strokeLinecap: 'round',
                    strokeDasharray: `${arc} ${circumference - arc}`,
                    transform: `rotate(-90 ${size / 2} ${size / 2})`,
                })
                : null), h('span', { className: 'dsh-wp-group-ring-label' }, value === null ? '—' : `${value}%`));
        }
        function SessionGroup({ group, list, hasLive, urgent, t, openSessionId, setOpenSessionId }) {
            /*
             * [1.6.0] 三个分组共用一套组件：live（真的在跑）、ended（这一轮停了但没做完）、
             * done（全部完成）。`ended` 是本次事故的修复核心——它必须是一个**独立分组**，
             * 而不是被塞回「进行中」：会话已经结束的事实不允许用「进行中」这三个字表达。
             */
            const isDone = group === 'done';
            const isEnded = group === 'ended';
            const keySuffix = isDone ? 'Done' : isEnded ? 'Ended' : 'Live';
            // 设计稿 §6.4 #1/#6：已完成组在有进行中任务时默认折叠，避免历史任务抢走
            // 「进行中」的视觉权重；没有进行中任务时默认展开，空的进度栏仍是空的。
            // [1.6.0] 「已结束」组同理：还有东西在跑时收起来，只留组头一行结论。
            const [open, setOpen] = useState(!((isDone || isEnded) && hasLive));
            // §7.3「不打扰」的自动展开：只在这两种情形打开一次，不做反复弹开——
            // ① 进行中清零（最后一个任务完成）；② 用户正展开着的卡片被移进本组。
            // 依赖都是布尔值，轮询刷新不会重复触发。
            const holdsOpenCard = list.some((session) => session.sessionId === openSessionId);
            useEffect(() => { if (!hasLive)
                setOpen(true); }, [hasLive]);
            useEffect(() => { if (holdsOpenCard)
                setOpen(true); }, [holdsOpenCard]);
            const collapsible = (isDone || isEnded) && list.length > 0;
            // 折叠只隐藏、不卸载：`hidden` 必须是布尔 true，不能传空字符串——
            // React 对 `hidden` 走 DOM 布尔属性赋值，`el.hidden = ''` 会得到 false，
            // 只剩 CSS 类在遮挡；那样「折叠态 DOM 保留 + 无障碍语义」就不成立。
            const folded = collapsible && !open;
            // 稳定的组体 id：按钮的 aria-controls 必须指向真实存在的节点，
            // 折叠后节点仍在 DOM 中，所以展开/折叠两侧都成立。
            const bodyId = `dsh-wp-group-body-${group}`;
            // T6：组头完成度摘要 + 零依赖进度环。数值只来自 groupTotals(list)，
            // 先用纯文本给出「进行中 N / 已完成 M（完成率 x%）」，不点开、不看颜色也能读出进度。
            const totals = useMemo(() => groupTotals(list), [list]);
            const groupTitle = t(`group${keySuffix}`);
            const hintText = t(`group${keySuffix}Hint`);
            // 用户 Q3：0/0 时不再显示「未完成 0 / 已完成 0（完成率暂无数据）」——
            // 环上已经是「—」，组内空态也已说明没有工作项；再重复一遍 0/0 只是噪声。
            // 全部做完（100%）仍保留整句，因为那时「未完成 0」正是用户要找的结论。
            const summaryText = totals.percent === null
                ? null
                : fill(t('groupSummary'), { open: totals.open, done: totals.done, pct: totals.percent });
            // 读屏用完整句：计数、完成率与三态明细一起念，避免只听到一个孤零零的数字。
            const ariaText = totals.total > 0
                ? fill(t('groupAria'), {
                    title: groupTitle,
                    plans: list.length,
                    total: totals.total,
                    done: totals.done,
                    pct: totals.percent,
                    active: totals.active,
                    pending: totals.pending,
                    blocked: totals.blocked,
                })
                : fill(t('groupAriaEmpty'), { title: groupTitle, plans: list.length });
            const headChildren = [
                h('span', { key: 'dot', className: 'dsh-wp-group-dot', 'aria-hidden': 'true' }),
                // 组头在折叠态是 <button>，HTML 内容模型不允许 h2 嵌在 button 内，
                // 所以用 span + role=heading 保留文档大纲语义（T2 报告 C2）。
                h('span', { key: 'title', className: 'dsh-wp-group-title', role: 'heading', 'aria-level': 2 }, groupTitle),
                h('span', { key: 'count', className: 'dsh-wp-group-count', title: `${list.length} ${t('groupPlansLabel')}` }, list.length),
                !isDone && urgent > 0 ? h('span', { key: 'alert', className: 'dsh-wp-group-alert' }, `${t('groupNeeds')} ${urgent}`) : null,
                h(GroupRing, { key: 'ring', percent: totals.percent }),
                collapsible ? h('span', { key: 'chevron', className: 'dsh-wp-group-chevron', 'aria-hidden': 'true' }) : null,
                // 摘要独占一整行（CSS 里 flex-basis:100%）：窄面板只截断摘要本身，
                // 组名/徽章/环不会被挤走；完整句放在 title，悬停可读全。
                summaryText === null
                    ? null
                    : h('span', { key: 'summary', className: 'dsh-wp-group-sub', title: hintText }, summaryText),
            ];
            const head = collapsible
                ? h('button', {
                    type: 'button',
                    className: 'dsh-wp-group-head dsh-wp-group-head--btn',
                    'aria-expanded': open,
                    'aria-controls': bodyId,
                    'aria-label': `${open ? t('groupCollapse') : t('groupExpand')}。${ariaText}`,
                    onClick: () => setOpen(!open),
                }, ...headChildren)
                : h('div', { className: 'dsh-wp-group-head' }, ...headChildren);
            return h('section', {
                className: `dsh-wp-group dsh-wp-group--${group}${folded ? ' dsh-wp-group--folded' : ''}`,
                'data-group': group,
                'data-folded': folded ? 'true' : 'false',
                'data-total': String(totals.total),
                'data-done': String(totals.done),
                'data-percent': totals.percent === null ? 'none' : String(totals.percent),
            }, head, list.length
                ? h('div', {
                    id: bodyId,
                    className: `dsh-wp-group-body${folded ? ' dsh-wp-group-body--folded' : ''}`,
                    hidden: folded ? true : undefined,
                    'aria-hidden': folded ? 'true' : undefined,
                }, list.map((session) => h(SessionCard, {
                    key: session.sessionId,
                    session,
                    t,
                    open: openSessionId === session.sessionId,
                    onToggle: (next) => setOpenSessionId(next ? session.sessionId : null),
                })))
                : h('div', { className: 'dsh-wp-group-empty' }, t(`group${keySuffix}Empty`)));
        }
        function Donut({ totals, t }) {
            const total = Math.max(0, Number(totals?.total) || 0);
            const done = Math.max(0, Number(totals?.done) || 0);
            const active = Math.max(0, Number(totals?.inProgress) || 0);
            const blocked = Math.max(0, Number(totals?.blocked) || 0);
            const pending = Math.max(0, Number(totals?.pending) || 0);
            const percent = total > 0 ? Math.round((done / total) * 100) : 0;
            const radius = 42;
            const circumference = 2 * Math.PI * radius;
            const segments = [
                { key: 'done', value: done, color: 'var(--dsh-wp-done)' },
                { key: 'active', value: active, color: 'var(--dsh-wp-active)' },
                { key: 'blocked', value: blocked, color: 'var(--dsw-alias-state-error-primary)' },
                { key: 'pending', value: pending, color: 'var(--dsw-alias-state-idle-primary)' },
            ];
            let offset = 0;
            const arcs = [];
            for (const segment of segments) {
                if (total <= 0 || segment.value <= 0)
                    continue;
                const length = (segment.value / total) * circumference;
                arcs.push(h('circle', {
                    key: segment.key,
                    cx: 50,
                    cy: 50,
                    r: radius,
                    fill: 'none',
                    stroke: segment.color,
                    strokeWidth: 12,
                    strokeDasharray: `${length} ${circumference - length}`,
                    strokeDashoffset: -offset,
                    transform: 'rotate(-90 50 50)',
                }));
                offset += length;
            }
            const legend = [
                { key: 'done', label: t('stats.done'), value: done, color: 'var(--dsh-wp-done)' },
                { key: 'active', label: t('stats.inProgress'), value: active, color: 'var(--dsh-wp-active)' },
                { key: 'blocked', label: t('stats.blocked'), value: blocked, color: 'var(--dsw-alias-state-error-primary)' },
                { key: 'pending', label: t('stats.pending'), value: pending, color: 'var(--dsw-alias-state-idle-primary)' },
            ];
            return h('section', { className: 'dsh-wp-chart-card dsh-wp-donut-card' }, h('div', { className: 'dsh-wp-section-title' }, t('statusChart')), h('div', { className: 'dsh-wp-donut-wrap' }, h('svg', { className: 'dsh-wp-donut', viewBox: '0 0 100 100', role: 'img', 'aria-label': t('statusChart') }, h('circle', {
                cx: 50, cy: 50, r: radius, fill: 'none',
                stroke: 'var(--dsw-alias-bg-layer-2)', strokeWidth: 12,
            }), arcs), h('div', { className: 'dsh-wp-donut-center' }, 
            /*
             * [3.2.7][P2] 还没有任何工作项时，「完成率」是未知而不是 0%：
             * 计划卡片的同一指标显示「—」，圆环却写 0%，两处对同一事实给出
             * 相反结论。统一成「—」。
             */
            h('strong', null, total > 0 ? `${percent}%` : '—'), h('span', null, t('stats.done')))), h('div', { className: 'dsh-wp-legend' }, legend.map((item) => h('span', { key: item.key, className: 'dsh-wp-legend-item' }, h('i', { className: 'dsh-wp-legend-dot', style: { background: item.color } }), `${item.label} ${item.value}`))));
        }
        function TaskBars({ sessions, t, onSelect }) {
            return h('section', { className: 'dsh-wp-chart-card dsh-wp-task-bars' }, h('div', { className: 'dsh-wp-section-title' }, t('taskChart')), (Array.isArray(sessions) ? sessions : []).map((session) => {
                const stats = session.stats || {};
                const counts = planCounts(stats);
                // 同一套计数与对账：柱状图的百分比、文案、色调都不得自成一套。
                const percent = counts.percent ?? 0;
                const phase = sessionPhaseOf(session, counts);
                const tone = phaseTone(phase);
                return h('button', {
                    key: session.sessionId,
                    type: 'button',
                    className: 'dsh-wp-bar-row dsh-wp-bar-button',
                    'aria-label': `${t('jumpToTask')} ${session.title || t('panel')}`,
                    onClick: () => { if (typeof onSelect === 'function')
                        onSelect(session.sessionId); },
                }, h('div', { className: 'dsh-wp-bar-head' }, h('span', { className: 'dsh-wp-bar-title' }, session.title || t('panel')), h('span', { className: 'dsh-wp-bar-value' }, `${counts.done}/${counts.total}`)), h('div', { className: 'dsh-wp-bar-track' }, h('div', { className: `dsh-wp-bar-fill dsh-wp-bar-fill--${tone}`, style: { width: `${percent}%` } })), h('div', { className: 'dsh-wp-bar-meta' }, h('span', null, phaseLabel(phase, session, t)), h('span', null, `${percent}%`)));
            }));
        }
        /* [T4] 回到顶部的显示阈值（px）：scrollTop 严格大于该值才显示。 */
        const BACK_TOP_THRESHOLD = 200;
        function Dashboard({ t }) {
            const { sessions, error, loading, updatedAt, reload, truncated, omittedSessions, omittedDetail, } = usePlans();
            const [openSessionId, setOpenSessionId] = useState(null);
            const selectSession = useCallback((sessionId) => {
                if (!sessionId)
                    return;
                setOpenSessionId(sessionId);
                const reveal = () => {
                    const target = document.getElementById(`dsh-wp-session-${sessionId}`);
                    if (!target)
                        return;
                    if (typeof target.scrollIntoView === 'function') {
                        target.scrollIntoView({ block: 'start', behavior: 'smooth' });
                    }
                    const toggle = target.querySelector('.dsh-wp-collapse-toggle');
                    if (toggle && typeof toggle.focus === 'function') {
                        ;
                        toggle.focus({ preventScroll: true });
                    }
                };
                if (typeof requestAnimationFrame === 'function') {
                    requestAnimationFrame(() => setTimeout(reveal, 60));
                }
                else {
                    setTimeout(reveal, 60);
                }
            }, []);
            /*
             * [3.2.7][P2] superseded（已由他计划承接）也是终态：它既不推进、也不该
             * 进「进行中」数量、更不该把完成率拉低。旧实现只过滤 cancelled。
             */
            const activeSessions = useMemo(() => sessions.filter((session) => session.phase !== 'cancelled' && session.phase !== 'superseded'), [sessions]);
            const totals = useMemo(() => {
                let total = 0;
                let done = 0;
                let blocked = 0;
                let inProgress = 0;
                let pending = 0;
                for (const session of activeSessions) {
                    total += session.stats?.total ?? 0;
                    done += session.stats?.done ?? 0;
                    blocked += session.stats?.blocked ?? 0;
                    inProgress += session.stats?.inProgress ?? 0;
                    pending += session.stats?.pending ?? 0;
                }
                return { total, done, blocked, inProgress, pending };
            }, [activeSessions]);
            const groups = useMemo(() => {
                const live = [];
                const ended = [];
                const finished = [];
                const urgentPhases = ['blocked', 'degraded', 'paused'];
                /*
                 * [1.5.2] 分组也按对账后的 phase，而不是 payload 里的原始 phase。
                 *
                 * 截图那张卡之所以停在「进行中」组，就是因为这里只读 `session.phase`：
                 * 14/14、100% 的计划带着 integrating 被塞进 live 组，组头于是出现
                 * 「未完成 0 / 已完成 14（完成率 100%）」却仍标着「进行中」。
                 * `planPhaseOf` 让分组、组头计数、卡片胶囊共用同一个结论。
                 *
                 * [1.6.0] 新增 ended 分组：宿主已经 `turn/end`（会话这一轮结束、没有任何
                 * 东西在跑），而计划还没做完的，一律进「已结束」，绝不进「进行中」。
                 * 这正是本次事故的现象：会话结束 4 小时后仍显示「进行中」。
                 */
                for (const session of activeSessions) {
                    const phase = sessionPhaseOf(session);
                    if (phase === 'done')
                        finished.push(session);
                    else if (phase === 'ended')
                        ended.push(session);
                    else
                        live.push(session);
                }
                /*
                 * 设计稿 §3.3：blocked 单独最优先（0），paused/degraded 次之（1），
                 * executing(2) → integrating(3) → planning(4) → pending(5) 逐档展开。
                 * 同档用 createdAt 倒序，sessionId 只做稳定兜底——不用 updatedAt：
                 * 轮询每 4 秒刷新它，会让卡片在用户眼前反复跳位（§7.2 禁止布局动画）。
                 */
                const phaseRank = {
                    blocked: 0,
                    paused: 1,
                    degraded: 1,
                    executing: 2,
                    integrating: 3,
                    planning: 4,
                    pending: 5,
                    ended: 6,
                };
                const rank = (session) => phaseRank[sessionPhaseOf(session)] ?? 5;
                live.sort((a, b) => (rank(a) - rank(b))
                    || ((Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
                    || String(a.sessionId).localeCompare(String(b.sessionId)));
                /*
                 * [1.6.0] 已结束组按「最近结束在前」：`endedAt` 是宿主 turn/end 的时间戳
                 * （后端下发），比 updatedAt 更准确地表达「什么时候停的」。
                 */
                const endedAt = (session) => Number(session.endedAt) || Number(session.updatedAt) || Number(session.createdAt) || 0;
                ended.sort((a, b) => (endedAt(b) - endedAt(a))
                    || ((Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)));
                /*
                 * 已完成组按「最近完成在前」（§3.3 / C8）：优先取子任务
                 * statuses[].finishedAt 的最大值（忽略 null / 非数字），缺失则退回
                 * updatedAt，再退回 createdAt。不能直接用 updatedAt：它会被轮询刷新，
                 * 把「最近完成」变成「最近刷新」。
                 */
                const toFinite = (value) => {
                    if (value === null || value === undefined)
                        return null;
                    const parsed = Number(value);
                    return Number.isFinite(parsed) ? parsed : null;
                };
                const finishedAt = (session) => {
                    let latest = null;
                    for (const item of Array.isArray(session.statuses) ? session.statuses : []) {
                        const at = toFinite(item?.finishedAt);
                        if (at !== null && (latest === null || at > latest))
                            latest = at;
                    }
                    if (latest !== null)
                        return latest;
                    return toFinite(session.updatedAt) ?? toFinite(session.createdAt) ?? 0;
                };
                finished.sort((a, b) => (finishedAt(b) - finishedAt(a))
                    || ((Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)));
                return {
                    live,
                    ended,
                    finished,
                    urgent: live.filter((session) => urgentPhases.includes(sessionPhaseOf(session))).length,
                    /*
                     * [1.6.0] 「已结束」组也需要「需处理」角标：卡住的计划停了仍然是卡住的，
                     * 判定用后端下发的 suspendedPhase（原派发阶段），而不是被收敛后的 ended。
                     */
                    urgentEnded: ended.filter((session) => urgentPhases.includes(String(session.suspendedPhase ?? ''))).length,
                };
            }, [activeSessions]);
            // [1.6.0] 图表口径 = 未结束计划（进行中 + 已结束未完成），与环图标签一致。
            const liveBars = useMemo(() => [...groups.live, ...groups.ended].slice(0, 6).map((session) => {
                const raw = String(session.title || t('panel'));
                return {
                    label: raw.length > 14 ? `${raw.slice(0, 14)}…` : raw,
                    // [1.5.2] 与卡片/组头同一个百分比函数，杜绝第二套口径。
                    value: cappedPercent(planPercent(planCount(session.stats?.done), planCount(session.stats?.total)), session.stats) ?? 0,
                };
            }), [groups, t]);
            /*
             * [T4] 回到顶部：用「状态当 ref」拿面板根节点（宿主兼容层不保证 useRef，
             * 见 GroupCharts 的同一处理），滚动目标只能是 .dsh-wp 这个 overflow 容器。
             */
            const [panelEl, setPanelEl] = useState(null);
            const [showBackTop, setShowBackTop] = useState(false);
            useEffect(() => {
                const panel = panelEl;
                if (!panel || typeof panel.addEventListener !== 'function')
                    return;
                const onScroll = () => setShowBackTop(Number(panel.scrollTop) > BACK_TOP_THRESHOLD);
                // 挂载与内容变化时先求一次初值：刷新后停在中间也必须显示按钮。
                onScroll();
                panel.addEventListener('scroll', onScroll, { passive: true });
                return () => panel.removeEventListener('scroll', onScroll);
            }, [panelEl, activeSessions.length]);
            const backToTop = useCallback((event) => {
                // 双保险：ref 尚未回填时，从事件目标向上找唯一的滚动容器。
                let panel = panelEl;
                if (!panel && event && event.currentTarget && typeof event.currentTarget.closest === 'function') {
                    panel = event.currentTarget.closest('.dsh-wp');
                }
                if (!panel)
                    return;
                const reduced = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
                    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
                if (typeof panel.scrollTo === 'function') {
                    try {
                        panel.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
                        return;
                    }
                    catch (error) {
                        /* 旧宿主不支持带参数的 scrollTo：落到下面的直接赋值。 */
                    }
                }
                panel.scrollTop = 0;
            }, [panelEl]);
            return h('div', {
                className: 'dsh-wp',
                ref: (node) => { if (node !== panelEl)
                    setPanelEl(node); },
            }, h('header', { className: 'dsh-wp-header' }, h('div', null, h('h1', { className: 'dsh-wp-title' }, t('title')), h('p', { className: 'dsh-wp-subtitle' }, t('subtitle')), h('div', { className: 'dsh-wp-meta' }, updatedAt ? h('span', null, `${t('updatedAt')} ${formatTime(updatedAt)}`) : null, h('span', null, `${t('scopeAll')}：${activeSessions.length} ${t('sessionCount')}，${t('taskBreakdown')} ${totals.total} ${t('subtaskCount')}`))), h('button', { type: 'button', className: 'dsh-wp-button', onClick: reload, disabled: loading }, t('refresh'))), error ? h(ErrorBanner, { message: error, onRetry: reload, t }) : null, 
            /*
             * [复审修复] 服务端裁剪提示：载荷被 2.5MB 上限裁剪（truncated /
             * omittedSessions / omittedDetail 任一成立）时明确告知「展示为子集」，
             * 不再静默少显示数据。复用现有 degraded 横幅样式，不新增 CSS/依赖。
             */
            (truncated === true || Number(omittedSessions) > 0 || omittedDetail === true)
                ? h('div', {
                    className: 'dsh-wp-banner dsh-wp-banner--degraded dsh-wp-trim-notice',
                    role: 'status',
                }, t('trimNotice'))
                : null, activeSessions.length > 0 ? h('div', { className: 'dsh-wp-statbar', role: 'list' }, h('div', { className: 'dsh-wp-stat dsh-wp-stat--tasks', role: 'listitem' }, h('div', { className: 'dsh-wp-stat-value' }, activeSessions.length), h('div', { className: 'dsh-wp-stat-label' }, t('sessionCount'))), h('div', { className: 'dsh-wp-stat', role: 'listitem' }, h('div', { className: 'dsh-wp-stat-value' }, totals.total), h('div', { className: 'dsh-wp-stat-label' }, t('workItems'))), h('div', { className: 'dsh-wp-stat dsh-wp-stat--done', role: 'listitem' }, h('div', { className: 'dsh-wp-stat-value' }, totals.done), h('div', { className: 'dsh-wp-stat-label' }, t('stats.done'))), h('div', { className: 'dsh-wp-stat dsh-wp-stat--active', role: 'listitem' }, h('div', { className: 'dsh-wp-stat-value' }, totals.inProgress), h('div', { className: 'dsh-wp-stat-label' }, t('stats.inProgress'))), h('div', { className: 'dsh-wp-stat dsh-wp-stat--blocked', role: 'listitem' }, h('div', { className: 'dsh-wp-stat-value' }, totals.blocked), h('div', { className: 'dsh-wp-stat-label' }, t('stats.blocked')))) : null, activeSessions.length > 0 ? h('div', { className: 'dsh-wp-scope-note' }, t('allPlansHint')) : null, activeSessions.length === 0
                /*
                 * [3.2.7][P2] 首次打开时数据还没到（loading=true、sessions 为空），
                 * 旧实现直接渲染「还没有任务进度」，用户会先看到一句不实的空状态。
                 * 加载中且没有错误时显示「正在读取」，只有真的读到空才说空。
                 */
                ? (loading && !error
                    ? h('div', { className: 'dsh-wp-empty' }, h('div', { style: { fontWeight: 650, marginBottom: '4px' } }, t('loading')))
                    : h('div', { className: 'dsh-wp-empty' }, h('div', { style: { fontWeight: 650, marginBottom: '4px' } }, t('empty')), h('div', null, t('emptyHint'))))
                : h('div', { className: 'dsh-wp-groups' }, 
                // [用户要求] 总览块（完成率环 + 每个任务的进度）上移到分组之前：
                // 用户要求红圈的「每个任务的进度」必须显示在「进行中」组之上。
                activeSessions.length > 0 ? h('div', { className: 'dsh-wp-overview' }, h(Donut, { totals, t }), h(TaskBars, { sessions: activeSessions, t, onSelect: selectSession })) : null, 
                /*
                 * [1.6.0] 三组顺序：真的在跑 → 已结束（停在半路） → 已完成。
                 * 「已结束」夹在中间是有意为之：它是用户最需要立刻知道的那一档
                 * （刚停、还没做完），不能滑到历史组的下面去。
                 */
                h(SessionGroup, { key: 'live', group: 'live', list: groups.live, urgent: groups.urgent, t, openSessionId, setOpenSessionId }), groups.ended.length > 0
                    ? h(SessionGroup, { key: 'ended', group: 'ended', list: groups.ended, hasLive: groups.live.length > 0, urgent: groups.urgentEnded, t, openSessionId, setOpenSessionId })
                    : null, h(SessionGroup, { key: 'done', group: 'done', list: groups.finished, hasLive: groups.live.length > 0 || groups.ended.length > 0, urgent: 0, t, openSessionId, setOpenSessionId })), 
            /*
             * [T4] 始终挂载的回到顶部按钮：作为 .dsh-wp 的最后一个直接子元素，
             * sticky 在面板滚动视口右下角；显隐只切换 data-visible，不增删节点。
             */
            h('button', {
                type: 'button',
                className: 'dsh-wp-backtop',
                'data-visible': showBackTop ? 'true' : 'false',
                'aria-label': t('backToTop'),
                title: t('backToTop'),
                onClick: backToTop,
            }, h('span', { 'aria-hidden': 'true' }, '↑')));
        }
        function TurnCard({ sessionId, turn, t }) {
            const { sessions } = usePlans(sessionId);
            const session = sessions[0];
            if (!session)
                return null;
            const createdTurn = typeof session.createdTurn === 'number' ? session.createdTurn : null;
            const currentTurn = typeof turn?.turn === 'number' ? turn.turn : null;
            if (createdTurn !== null && currentTurn !== null) {
                if (currentTurn < createdTurn)
                    return null;
                const active = ['planning', 'executing', 'blocked'].includes(session.phase);
                if (currentTurn > createdTurn && !active)
                    return null;
            }
            /*
             * [1.5.2] 会话内联卡（TurnCard）也走同一套对账。
             *
             * 面板卡片修好了、内联卡却仍按原始 phase 渲染的话，同一张计划会在
             * 「侧栏已完成 / 对话里正在收尾」之间再次自相矛盾。
             */
            const stats = session.stats || {};
            const phase = sessionPhaseOf(session);
            const tone = phaseTone(phase);
            return h('div', { className: `dsh-wp-turn dsh-wp-tone-${tone}` }, h('div', { className: 'dsh-wp-turn-title' }, h('span', null, session.title || t('panel')), h(Pill, { tone }, phaseLabel(phase, session, t))), h('div', { className: 'dsh-wp-muted', style: { marginTop: '6px' } }, `${workerLabel(session, t)}：${workerText(session, t)}`), h('div', { className: 'dsh-wp-muted', style: { marginTop: '2px' } }, `${t('helpNext')}：${nextText(session, t)}`), h('div', { className: 'dsh-wp-progress-meta' }, h('span', null, `${stats.done ?? 0}/${stats.total ?? 0} ${t('stats.done')} · ${stats.blocked ?? 0} ${t('stats.blocked')}`), h('span', { className: 'dsh-wp-muted' }, t('viewHint'))));
        }
        function contentText(block) {
            if (!block || !Array.isArray(block.content))
                return '';
            return block.content
                .filter((item) => item && item.type === 'text' && typeof item.text === 'string')
                .map((item) => item.text)
                .join('\n')
                .trim();
        }
        function ToolRow({ title, argsLabel, phase, argsRaw, block, t }) {
            let args = null;
            if (typeof argsRaw === 'string' && argsRaw.trim() !== '') {
                try {
                    args = JSON.parse(argsRaw);
                }
                catch {
                    args = null;
                }
            }
            const finished = phase === 'result';
            const text = finished ? contentText(block) : '';
            /*
             * [3.2.7][P2] 工具返回 {ok:false} 时也是失败，不能只认宿主给的 isError。
             * 旧实现只判 isError：业务层拒绝（DELEGATE_ALREADY_RUNNING 之类）在工作
             * 面板上仍显示绿色「做好了」，用户以为成功。
             */
            const payloadFailed = (() => {
                if (block?.isError === true)
                    return true;
                if (!text)
                    return false;
                try {
                    const parsed = JSON.parse(text);
                    return parsed?.ok === false;
                }
                catch {
                    return /"ok"\s*:\s*false/.test(text);
                }
            })();
            const failed = finished && payloadFailed;
            const label = failed
                ? t('toolFailed')
                : phase === 'preparing'
                    ? t('toolPreparing')
                    : phase === 'start'
                        ? t('toolRunning')
                        : t('toolDone');
            return h('div', { className: 'dsh-wp-tool' }, h('div', { className: 'dsh-wp-tool-head' }, h('span', null, title), h(Pill, { tone: failed ? 'blocked' : finished ? 'done' : 'active' }, label)), args ? h('div', { className: 'dsh-wp-tool-body' }, `${argsLabel}: ${args.subtaskId ? `${args.subtaskId} → ${args.status || ''}` : args.planId || t('toolArgs')}`)
                : null, text ? h('div', { className: 'dsh-wp-tool-body' }, text) : null, failed && block?.error?.code
                ? h('div', { className: 'dsh-wp-error-text' }, String(block.error.code))
                : null);
        }
        function toolArgsRaw(props) {
            if (props.phase === 'start')
                return props.block?.argsRaw ?? '';
            if (props.phase === 'result')
                return props.block?.call?.argsRaw ?? '';
            return '';
        }
        function createUpdateView(t) {
            return function UpdateView(props) {
                return h(ToolRow, {
                    title: t('toolUpdateTitle'),
                    argsLabel: t('toolArgs'),
                    phase: props.phase,
                    argsRaw: toolArgsRaw(props),
                    block: props.block,
                    t,
                });
            };
        }
        function createDispatchView(t) {
            return function DispatchView(props) {
                return h(ToolRow, {
                    title: t('toolDispatchTitle'),
                    argsLabel: t('toolArgs'),
                    phase: props.phase,
                    argsRaw: toolArgsRaw(props),
                    block: props.block,
                    t,
                });
            };
        }
        function WorkplanIcon() {
            return h('span', { className: 'dsh-wp-sidebar-icon', 'aria-hidden': 'true' }, h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('rect', { x: 3, y: 4, width: 18, height: 4, rx: 1.5 }), h('rect', { x: 3, y: 10.5, width: 12, height: 4, rx: 1.5 }), h('rect', { x: 3, y: 17, width: 15, height: 4, rx: 1.5 }), h('circle', { cx: 19, cy: 19, r: 2, fill: 'currentColor', stroke: 'none' })));
        }
        class Boundary extends React.Component {
            constructor(props) {
                super(props);
                this.state = { failed: false };
            }
            static getDerivedStateFromError() {
                return { failed: true };
            }
            render() {
                if (this.state.failed) {
                    return h('div', { className: 'dsh-wp' }, h('div', { className: 'dsh-wp-banner dsh-wp-banner--error', role: 'alert' }, this.props.label || 'Task Workplan'));
                }
                return this.props.children;
            }
        }
        function guard(component, label) {
            return function Guarded(props) {
                return h(Boundary, { label }, h(component, props));
            };
        }
        const GuardedDashboard = guard(Dashboard, 'Task Workplan');
        const GuardedTurnCard = guard(TurnCard, 'Task Workplan');
        return {
            inject: ['slots', 'locale'],
            // Reusable presentational components: exported so the task layer and the
            // step layer in this bundle share one disclosure implementation, and so
            // component tests can mount them without copying markup.
            components: { Collapse },
            apply(ctx) {
                ctx.effect(() => injectStyles());
                ctx.effect(() => {
                    const zh = ctx.locale.register(NS, 'zh', flattenLocale(LOCALE.zh));
                    const en = ctx.locale.register(NS, 'en', flattenLocale(LOCALE.en));
                    return () => {
                        zh?.();
                        en?.();
                    };
                });
                const boundT = ctx.locale.bind(NS);
                const t = (key, ...args) => {
                    const value = boundT(key, ...args);
                    if (value === key && String(key).includes('.')) {
                        console.warn(`[dsh-workplan] missing locale key: ${String(key)}`);
                        return '—';
                    }
                    return value;
                };
                ctx.slots.inject('main', () => ctx.slots.register({
                    name: 'main',
                    key: PANEL_ID,
                    locale: NS,
                    inject: () => ({ t }),
                }, GuardedDashboard));
                ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
                    name: 'sidebar.panellist',
                    id: PANEL_ID,
                    order: 6,
                    label: () => t('panel'),
                    locale: NS,
                }, WorkplanIcon));
                ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
                    name: 'conversation.chat.turnTail',
                    id: 'workplan-turn',
                    order: 30,
                    locale: NS,
                    inject: (sessionId) => ({ sessionId, t }),
                }, GuardedTurnCard));
                const UpdateView = createUpdateView(t);
                const DispatchView = createDispatchView(t);
                ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
                    name: 'tool.call.toolview',
                    key: 'dsh_workplan_update',
                    locale: NS,
                }, UpdateView));
                ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
                    name: 'tool.call.toolview',
                    key: 'dsh_workplan_dispatch',
                    locale: NS,
                }, DispatchView));
            },
        };
    },
});
