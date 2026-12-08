"use strict";
window.__ModuleLoader__.load({
    id: 'dsh-workplan',
    factory(require) {
        const React = require('react');
        const h = React.createElement;
        const { useState, useEffect, useCallback, useMemo } = React;
        const NS = 'dsh-workplan';
        const PANEL_ID = 'workplan';
        const STYLE_ID = 'dsh-workplan-runtime-styles';

        const LOCALE = {
            zh: {
                panel: '任务进度',
                title: '任务进度：一眼看懂',
                subtitle: '实时展示拆解步骤、模型档位与真实核验依据',
                refresh: '刷新',
                retry: '重试',
                loading: '正在读取任务进度…',
                empty: '还没有任务进度',
                emptyHint: '在对话中发起复杂任务后，这里会自动展示分步进度与核验结果。',
                error: '读取任务进度失败，请点击重试。',
                live: '进行中',
                ended: '已结束',
                done: '已完成',
                blocked: '卡住了',
                pending: '还没开始',
                executing: '正在做',
                paused: '已暂停',
                cancelled: '已取消',
                superseded: '已由新计划接替',
                integrating: '正在收尾',
                planning: '正在安排',
                degraded: '降级运行',
                total: '工作项',
                doneCount: '已完成 {done}/{total} 项',
                active: '正在做',
                verified: '✓ 证据已核验',
                unverified: '尚未全部核验',
                usage: '有效 Token',
                cacheHit: '缓存命中 {n}',
                requests: '模型请求',
                actual: '实测',
                estimated: '含估算',
                more: '展开步骤详情',
                less: '收起步骤详情',
                fullReport: '查看完整阶段结论',
                truncated: '历史会话较多，当前仅展示最近与活跃的任务计划。',
                truncatedCount: '另有 {n} 个更早的任务计划未展示。',
                droppedEvents: '为保持响应速度，已合并或丢弃 {n} 条历史进度事件；最新状态不受影响。',
                salvaged: '已保留 {n} 条工具证据',
                salvagedFiles: '已抢救产物线索 {n} 个',
                artifactsOmitted: '另有 {n} 个产物未核验（超出单次核验上限）',
                artifactOutside: '工作目录之外',
                budgetExhausted: '预算已耗尽',
                settled: '实测',
                inflight: '在途预留',
                noBody: '暂无可见结果',
                outputRetry: '输出截断后已自动追加一次额度',
                turnEmpty: '当前轮次暂无任务进度',
                toolUpdate: '更新任务进度',
                toolDispatch: '启动工作计划',
                toolModeAsync: '后台执行',
                toolModeWait: '等待结果',
                failed: '任务进度展示异常',
                resume: '可续跑 {n} 次',
                held: '已暂停派发',
                readOnly: '只读保护',
                top: '回到顶部',
                next: '下一步',
                modelLabel: '执行模型',
                blockerLabel: '卡点原因：',
                objectiveLabel: '本步目标：',
                acceptanceTitle: '验收核对清单',
                plannedAcceptanceTitle: '待核验标准',
                evidenceLabel: '核验依据：',
                artifactsTitle: '核验产物文件',
                artifactVerified: '✓ 已核验',
                artifactInvalid: '✗ 未通过',
                artifactRecorded: '已记录',
                historyTitle: '本会话早期计划（{n} 个）',
                stageDefault: '执行与核验步骤',
                status: {
                    pending: '还没开始',
                    in_progress: '正在做',
                    done: '已完成',
                    blocked: '卡住了',
                    paused: '已暂停',
                },
                domain: {
                    research: '数据调研',
                    deliverable: '网页与报告',
                    engineering: '软件工程',
                },
                complexity: {
                    simple: '轻量任务',
                    standard: '标准任务',
                    complex: '深度复核',
                },
                effort: {
                    low: '低档快手',
                    medium: '中档稳妥',
                    high: '高档细致',
                    max: '最高档深思',
                },
                verifyCode: {
                    toolObserved: '✓ 工具实测已核验',
                    evidenceChecked: '✓ 逐项证据已核验',
                    repairVerified: '✓ 返修复检已通过',
                    verified: '✓ 证据已核验',
                    unverified: '尚未核验',
                },
                dept: {
                    engineering: '工程研发',
                    research: '数据调研',
                    quality: '质量复核',
                    qa: '质量复核',
                    documentation: '文档撰写',
                    writing: '文档撰写',
                    design: '界面设计',
                    product: '产品规划',
                    data: '数据分析',
                    security: '安全审计',
                    operations: '运维保障',
                    marketing: '市场分析',
                    legal: '合规审查',
                    finance: '财务分析',
                },
            },
            en: {
                panel: 'Workplan',
                title: 'Workplan at a glance',
                subtitle: 'Live subtask steps, reasoning tiers, and verified evidence',
                refresh: 'Refresh',
                retry: 'Retry',
                loading: 'Loading workplans…',
                empty: 'No workplans yet',
                emptyHint: 'Start a multi-step task in chat to track real progress and evidence here.',
                error: 'Could not load workplans. Please retry.',
                live: 'Active',
                ended: 'Ended',
                done: 'Done',
                blocked: 'Blocked',
                pending: 'Pending',
                executing: 'Running',
                paused: 'Paused',
                cancelled: 'Cancelled',
                superseded: 'Superseded',
                integrating: 'Finishing',
                planning: 'Planning',
                degraded: 'Degraded',
                total: 'Tasks',
                doneCount: '{done}/{total} completed',
                active: 'Running',
                verified: '✓ Evidence verified',
                unverified: 'Not fully verified',
                usage: 'Effective tokens',
                cacheHit: 'cache {n}',
                requests: 'Requests',
                actual: 'actual',
                estimated: 'estimated',
                more: 'Show step details',
                less: 'Hide step details',
                fullReport: 'Show full subtask report',
                truncated: 'Many sessions exist; showing active and recent workplans.',
                truncatedCount: '{n} earlier workplans are not shown.',
                droppedEvents: '{n} history events were merged or dropped to keep responses fast; the latest state is unaffected.',
                salvaged: '{n} tool evidence items preserved',
                salvagedFiles: '{n} salvaged file hints',
                artifactsOmitted: '{n} more artifacts were not verified (per-run cap)',
                artifactOutside: 'outside working directory',
                budgetExhausted: 'budget exhausted',
                settled: 'settled',
                inflight: 'in-flight reserve',
                noBody: 'No visible output',
                outputRetry: 'Output budget expanded once after truncation',
                turnEmpty: 'No progress for this turn yet',
                toolUpdate: 'Update workplan',
                toolDispatch: 'Dispatch workplan',
                toolModeAsync: 'Async',
                toolModeWait: 'Wait',
                failed: 'Workplan display error',
                resume: '{n} resume left',
                held: 'Dispatch held',
                readOnly: 'Read-only guard',
                top: 'Back to top',
                next: 'Next',
                modelLabel: 'Model',
                blockerLabel: 'Blocked reason: ',
                objectiveLabel: 'Goal: ',
                acceptanceTitle: 'Acceptance checklist',
                plannedAcceptanceTitle: 'Planned checks',
                evidenceLabel: 'Evidence: ',
                artifactsTitle: 'Verified artifacts',
                artifactVerified: '✓ Verified',
                artifactInvalid: '✗ Invalid',
                artifactRecorded: 'Recorded',
                historyTitle: 'Earlier plans in this session ({n})',
                stageDefault: 'Execution & verification',
                status: {
                    pending: 'Pending',
                    in_progress: 'Running',
                    done: 'Done',
                    blocked: 'Blocked',
                    paused: 'Paused',
                },
                domain: {
                    research: 'Data research',
                    deliverable: 'Web & report',
                    engineering: 'Software engineering',
                },
                complexity: {
                    simple: 'Simple',
                    standard: 'Standard',
                    complex: 'Deep review',
                },
                effort: {
                    low: 'Fast (Low)',
                    medium: 'Balanced (Med)',
                    high: 'Thorough (High)',
                    max: 'Deep Think (Max)',
                },
                verifyCode: {
                    toolObserved: '✓ Tool-verified',
                    evidenceChecked: '✓ Evidence-checked',
                    repairVerified: '✓ Repair-verified',
                    verified: '✓ Verified',
                    unverified: 'Not verified yet',
                },
                dept: {
                    engineering: 'Engineering',
                    research: 'Research',
                    quality: 'Quality review',
                    qa: 'Quality review',
                    documentation: 'Documentation',
                    writing: 'Writing',
                    design: 'Design',
                    product: 'Product',
                    data: 'Data',
                    security: 'Security',
                    operations: 'Operations',
                    marketing: 'Marketing',
                    legal: 'Legal',
                    finance: 'Finance',
                },
            },
        };

        const CSS = `
        .dsh-wp {
            --wp-text: var(--dsw-alias-label-primary, var(--dsh-text-primary, #16191d));
            --wp-muted: var(--dsw-alias-label-secondary, var(--dsh-text-secondary, #55606e));
            --wp-subtle: var(--dsw-alias-label-tertiary, #8a94a3);
            --wp-card-bg: var(--dsw-alias-card-fill, var(--dsw-alias-bg-elevated, var(--dsh-bg-primary, #ffffff)));
            --wp-layer-1: var(--dsw-alias-bg-layer-1, var(--dsh-bg-secondary, #f7f8fa));
            --wp-layer-2: var(--dsw-alias-bg-layer-2, var(--dsh-bg-tertiary, #eff2f6));
            --wp-hover: var(--dsw-alias-card-fill-hover, var(--dsh-bg-hover, rgba(127, 138, 156, 0.12)));
            --wp-border: var(--dsw-alias-border-l1, var(--dsh-border, rgba(127, 138, 156, 0.22)));
            --wp-border-strong: var(--dsw-alias-border-l2, var(--dsh-border, rgba(127, 138, 156, 0.34)));
            --wp-accent: var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary, var(--dsh-accent, #3b6cf6)));
            --wp-accent-soft: var(--dsw-alias-state-business-tertiary, rgba(59, 108, 246, 0.12));
            --wp-success: var(--dsw-alias-state-success-primary, #16a34a);
            --wp-success-soft: rgba(22, 163, 74, 0.12);
            --wp-warn: var(--dsw-alias-state-warn-primary, #d97706);
            --wp-warn-soft: rgba(217, 119, 6, 0.12);
            --wp-error: var(--dsw-alias-state-error-primary, var(--dsh-error, #e5484d));
            --wp-error-soft: rgba(229, 72, 77, 0.1);
            color: var(--wp-text);
            font-size: 13px;
            line-height: 1.55;
            box-sizing: border-box;
        }
        @media (prefers-color-scheme: dark) {
            .dsh-wp {
                --wp-text: var(--dsw-alias-label-primary, var(--dsh-text-primary, #e6edf3));
                --wp-muted: var(--dsw-alias-label-secondary, var(--dsh-text-secondary, #9da7b3));
                --wp-subtle: var(--dsw-alias-label-tertiary, #7d8590);
                --wp-card-bg: var(--dsw-alias-card-fill, var(--dsw-alias-bg-elevated, var(--dsh-bg-primary, #161b22)));
                --wp-layer-1: var(--dsw-alias-bg-layer-1, var(--dsh-bg-secondary, #1f242d));
                --wp-layer-2: var(--dsw-alias-bg-layer-2, var(--dsh-bg-tertiary, #2a313c));
                --wp-border: var(--dsw-alias-border-l1, var(--dsh-border, rgba(240, 246, 252, 0.14)));
                --wp-border-strong: var(--dsw-alias-border-l2, var(--dsh-border, rgba(240, 246, 252, 0.24)));
            }
        }
        .dsh-wp *, .dsh-wp *::before, .dsh-wp *::after { box-sizing: border-box; }
        .dsh-wp--dashboard { height: 100%; overflow: auto; padding: 14px 16px 28px; }
        .dsh-wp-container { max-width: 1040px; margin: 0 auto; width: 100%; }
        .dsh-wp--turn { width: 100%; margin: 6px 0; padding: 0; overflow: visible; }
        .dsh-wp-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; margin-bottom: 14px; flex-wrap: wrap; }
        .dsh-wp-title-wrap { min-width: 0; flex: 1 1 200px; }
        .dsh-wp-title { font-weight: 650; font-size: 16px; line-height: 1.35; }
        .dsh-wp-subtitle { color: var(--wp-muted); font-size: 12px; margin-top: 2px; }
        .dsh-wp-actions { display: flex; gap: 8px; align-items: center; flex-shrink: 0; }
        .dsh-wp-btn {
            border: 1px solid var(--wp-border-strong);
            background: var(--wp-layer-1);
            color: var(--wp-text);
            border-radius: 8px;
            padding: 6px 12px;
            font: inherit;
            font-size: 12px;
            font-weight: 500;
            cursor: pointer;
            min-height: 34px;
            transition: background-color 0.15s, border-color 0.15s;
        }
        .dsh-wp-btn:hover { background: var(--wp-hover); }
        .dsh-wp-btn:focus-visible, .dsh-wp-collapse-toggle:focus-visible, .dsh-wp-file-btn:focus-visible {
            outline: 2px solid var(--wp-accent);
            outline-offset: 2px;
        }
        .dsh-wp-banner {
            padding: 11px 13px;
            border-radius: 10px;
            border: 1px solid var(--wp-border);
            background: var(--wp-layer-1);
            margin-bottom: 12px;
        }
        .dsh-wp-banner--error {
            color: var(--wp-error);
            border-color: var(--wp-error);
            background: var(--wp-error-soft);
        }
        .dsh-wp-muted { color: var(--wp-muted); }
        .dsh-wp-summary {
            display: grid;
            grid-template-columns: repeat(4, minmax(0, 1fr));
            gap: 8px;
            margin-bottom: 16px;
        }
        .dsh-wp-stat {
            padding: 10px 12px;
            border: 1px solid var(--wp-border);
            border-radius: 10px;
            background: var(--wp-card-bg);
            min-width: 0;
        }
        .dsh-wp-stat b { display: block; font-size: 19px; line-height: 1.25; font-weight: 650; }
        .dsh-wp-stat--done b { color: var(--wp-success); }
        .dsh-wp-stat--active b { color: var(--wp-accent); }
        .dsh-wp-stat--blocked b { color: var(--wp-error); }
        .dsh-wp-group { margin: 16px 0; }
        .dsh-wp-group-title {
            font-weight: 650;
            font-size: 13px;
            color: var(--wp-muted);
            margin: 8px 0;
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .dsh-wp-card {
            border: 1px solid var(--wp-border);
            border-radius: 12px;
            margin: 8px 0;
            background: var(--wp-card-bg);
            overflow: hidden;
        }
        .dsh-wp-card[data-status="executing"], .dsh-wp-card[data-status="planning"], .dsh-wp-card[data-status="integrating"] {
            border-color: color-mix(in srgb, var(--wp-accent) 45%, var(--wp-border));
        }
        .dsh-wp-card[data-status="done"] {
            border-color: color-mix(in srgb, var(--wp-success) 40%, var(--wp-border));
        }
        .dsh-wp-card[data-status="blocked"] { border-color: var(--wp-error); }
        .dsh-wp-card--history { margin: 6px 0; background: var(--wp-layer-1); border-radius: 10px; }
        .dsh-wp-card-head { padding: 12px 14px; }
        .dsh-wp-card-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
        .dsh-wp-card-title { font-weight: 600; font-size: 14px; word-break: break-word; min-width: 0; flex: 1; }
        .dsh-wp-badges { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-top: 7px; }
        .dsh-wp-meta { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; color: var(--wp-muted); font-size: 12px; margin-top: 7px; }
        .dsh-wp-progress-row { display: flex; align-items: center; gap: 8px; margin-top: 9px; }
        .dsh-wp-progress {
            flex: 1;
            height: 7px;
            background: var(--wp-layer-2);
            border-radius: 99px;
            overflow: hidden;
        }
        .dsh-wp-progress > i {
            display: block;
            height: 100%;
            background: var(--wp-accent);
            border-radius: 99px;
            transition: width 0.22s ease;
        }
        .dsh-wp-card[data-status="done"] .dsh-wp-progress > i { background: var(--wp-success); }
        .dsh-wp-card[data-status="blocked"] .dsh-wp-progress > i { background: var(--wp-error); }
        .dsh-wp-progress-text { font-size: 12px; font-variant-numeric: tabular-nums; color: var(--wp-muted); flex-shrink: 0; }
        .dsh-wp-pill {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            border-radius: 99px;
            padding: 2px 8px;
            background: var(--wp-layer-2);
            color: var(--wp-text);
            font-size: 11px;
            line-height: 1.45;
            font-weight: 500;
            white-space: nowrap;
            max-width: 100%;
        }
        .dsh-wp-pill--live, .dsh-wp-pill--in_progress, .dsh-wp-pill--executing, .dsh-wp-pill--planning, .dsh-wp-pill--integrating {
            background: var(--wp-accent-soft);
            color: var(--wp-accent);
        }
        .dsh-wp-pill--done, .dsh-wp-pill--verified {
            background: var(--wp-success-soft);
            color: var(--wp-success);
        }
        .dsh-wp-pill--blocked {
            background: var(--wp-error-soft);
            color: var(--wp-error);
        }
        .dsh-wp-pill--paused, .dsh-wp-pill--warn, .dsh-wp-pill--degraded {
            background: var(--wp-warn-soft);
            color: var(--wp-warn);
        }
        .dsh-wp-pill--domain {
            border: 1px solid var(--wp-border);
            background: var(--wp-layer-1);
        }
        .dsh-wp-pill--readonly {
            background: var(--wp-warn-soft);
            color: var(--wp-warn);
        }
        .dsh-wp-pill--effort {
            border: 1px solid var(--wp-border);
            background: transparent;
            color: var(--wp-muted);
        }
        .dsh-wp-pill--model {
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            background: var(--wp-layer-1);
            color: var(--wp-muted);
            overflow: hidden;
            text-overflow: ellipsis;
            max-width: 260px;
        }
        .dsh-wp-collapse { border-top: 1px solid var(--wp-border); }
        .dsh-wp-collapse--nested { border: 1px solid var(--wp-border); border-radius: 10px; margin-top: 10px; overflow: hidden; }
        .dsh-wp-collapse-toggle {
            width: 100%;
            border: 0;
            background: var(--wp-layer-1);
            color: inherit;
            font: inherit;
            font-size: 12px;
            font-weight: 500;
            text-align: left;
            padding: 9px 14px;
            cursor: pointer;
            min-height: 38px;
            display: flex;
            align-items: center;
            gap: 6px;
        }
        .dsh-wp-collapse-toggle:hover { background: var(--wp-hover); }
        .dsh-wp-collapse-chevron {
            display: inline-block;
            font-size: 10px;
            color: var(--wp-muted);
            transition: transform 0.16s ease;
            flex-shrink: 0;
        }
        .dsh-wp-collapse--open > .dsh-wp-collapse-toggle .dsh-wp-collapse-chevron { transform: rotate(90deg); }
        .dsh-wp-collapse-panel { border-top: 1px solid var(--wp-border); padding: 10px 14px 12px; }
        .dsh-wp-collapse-panel[hidden] { display: none !important; }
        .dsh-wp-stage { margin: 6px 0 10px; }
        .dsh-wp-stage:last-child { margin-bottom: 0; }
        .dsh-wp-stage-title { font-weight: 600; font-size: 12px; color: var(--wp-muted); margin-bottom: 4px; }
        .dsh-wp-task { padding: 10px 0; border-top: 1px solid var(--wp-border); }
        .dsh-wp-task:first-child { border-top: 0; padding-top: 4px; }
        .dsh-wp-task:last-child { padding-bottom: 2px; }
        .dsh-wp-task-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; flex-wrap: wrap; }
        .dsh-wp-task-name { font-weight: 600; word-break: break-word; min-width: 0; flex: 1 1 180px; display: flex; align-items: baseline; gap: 6px; }
        .dsh-wp-task-id {
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            font-size: 11px;
            padding: 1px 6px;
            border-radius: 5px;
            background: var(--wp-layer-2);
            color: var(--wp-muted);
            flex-shrink: 0;
        }
        .dsh-wp-task-badges { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; margin-top: 6px; }
        .dsh-wp-task-progress { height: 4px; background: var(--wp-layer-2); border-radius: 99px; overflow: hidden; margin-top: 7px; }
        .dsh-wp-task-progress > i { display: block; height: 100%; background: var(--wp-accent); border-radius: 99px; transition: width 0.2s ease; }
        .dsh-wp-task-body { margin-top: 7px; white-space: pre-wrap; word-break: break-word; color: var(--wp-text); }
        .dsh-wp-task-goal { margin-top: 6px; font-size: 12px; color: var(--wp-muted); word-break: break-word; }
        .dsh-wp-error {
            white-space: pre-wrap;
            word-break: break-word;
            color: var(--wp-error);
            background: var(--wp-error-soft);
            border: 1px solid color-mix(in srgb, var(--wp-error) 35%, transparent);
            border-radius: 8px;
            padding: 7px 10px;
            margin-top: 7px;
            font-size: 12px;
        }
        .dsh-wp-box {
            margin-top: 8px;
            padding: 8px 10px;
            border-radius: 8px;
            background: var(--wp-layer-1);
            border: 1px solid var(--wp-border);
        }
        .dsh-wp-box-title { font-size: 11px; font-weight: 600; color: var(--wp-muted); margin-bottom: 5px; }
        .dsh-wp-check { display: flex; align-items: flex-start; gap: 7px; padding: 3px 0; font-size: 12px; }
        .dsh-wp-check-mark { font-weight: 700; flex-shrink: 0; line-height: 1.45; }
        .dsh-wp-check--pass .dsh-wp-check-mark { color: var(--wp-success); }
        .dsh-wp-check--fail .dsh-wp-check-mark { color: var(--wp-error); }
        .dsh-wp-check--pending .dsh-wp-check-mark { color: var(--wp-subtle); }
        .dsh-wp-check-content { min-width: 0; flex: 1; word-break: break-word; }
        .dsh-wp-check-evidence { color: var(--wp-muted); font-size: 11.5px; margin-top: 2px; }
        .dsh-wp-artifact { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 3px 0; font-size: 12px; }
        .dsh-wp-artifact-path {
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            font-size: 11.5px;
            word-break: break-all;
            min-width: 0;
        }
        .dsh-wp-file-btn {
            border: 0;
            background: none;
            padding: 0;
            color: var(--wp-accent);
            cursor: pointer;
            text-align: left;
            text-decoration: underline;
            text-underline-offset: 2px;
        }
        .dsh-wp-tool {
            border: 1px solid var(--wp-border);
            border-radius: 10px;
            padding: 9px 11px;
            margin: 5px 0;
            background: var(--wp-layer-1);
        }
        .dsh-wp-tool[data-status="blocked"] { border-color: var(--wp-error); }
        .dsh-wp-tool-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .dsh-wp-tool-args { margin: 5px 0 0; font-size: 12px; color: var(--wp-muted); white-space: pre-wrap; word-break: break-word; }
        .dsh-wp-tool-out { margin-top: 6px; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
        .dsh-wp-top { position: sticky; bottom: 10px; float: right; z-index: 2; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.12); }
        @media (max-width: 680px) {
            .dsh-wp--dashboard { padding: 10px 10px 24px; }
            .dsh-wp-summary { grid-template-columns: repeat(2, minmax(0, 1fr)); }
            .dsh-wp-card-head { padding: 10px 11px; }
            .dsh-wp-collapse-toggle, .dsh-wp-collapse-panel { padding-left: 11px; padding-right: 11px; }
            .dsh-wp-pill--model { max-width: 190px; }
        }
        @media (max-width: 380px) {
            .dsh-wp-head { flex-direction: column; align-items: stretch; }
            .dsh-wp-card-top { flex-direction: column; }
        }
        @media (prefers-reduced-motion: reduce) {
            .dsh-wp *, .dsh-wp *::before, .dsh-wp *::after { transition: none !important; scroll-behavior: auto !important; }
        }
        `;

        function flattenLocale(value, prefix = '', out = {}) {
            for (const [key, item] of Object.entries(value || {})) {
                const path = prefix ? `${prefix}.${key}` : key;
                if (item && typeof item === 'object' && !Array.isArray(item)) flattenLocale(item, path, out);
                else out[path] = String(item ?? '');
            }
            return out;
        }

        const FLAT_ZH = flattenLocale(LOCALE.zh);
        const FLAT_EN = flattenLocale(LOCALE.en);

        function safeNumber(value, fallback = 0) {
            const number = Number(value);
            return Number.isFinite(number) ? number : fallback;
        }

        function interpolate(template, params) {
            const text = String(template ?? '');
            if (params === undefined || params === null) return text;
            if (typeof params === 'number' || typeof params === 'string') {
                return text.replace(/\{n\}/g, String(params));
            }
            if (typeof params === 'object') {
                return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => (
                    Object.prototype.hasOwnProperty.call(params, key) && params[key] !== undefined && params[key] !== null
                        ? String(params[key])
                        : match
                ));
            }
            return text;
        }

        function wrapTranslator(candidateT, fallbackBoundT) {
            const primary = typeof candidateT === 'function' ? candidateT : fallbackBoundT;
            return function translate(key, params) {
                let value = typeof primary === 'function' ? primary(key, params) : key;
                if ((value === undefined || value === null || value === key) && typeof fallbackBoundT === 'function' && primary !== fallbackBoundT) {
                    value = fallbackBoundT(key, params);
                }
                if (value === undefined || value === null || value === key) {
                    const probe = typeof primary === 'function' ? primary('panel') : '';
                    const table = probe === LOCALE.en.panel ? FLAT_EN : FLAT_ZH;
                    if (Object.prototype.hasOwnProperty.call(table, key)) value = table[key];
                    else if (key.includes('.')) value = key.split('.').pop();
                    else value = key;
                }
                return interpolate(value, params);
            };
        }

        function injectStyles() {
            if (typeof document === 'undefined' || !document.head) return () => {};
            let style = document.getElementById(STYLE_ID);
            if (!style) {
                style = document.createElement('style');
                style.id = STYLE_ID;
                document.head.appendChild(style);
            }
            if (style.textContent !== CSS) style.textContent = CSS;
            const currentRefs = safeNumber(style.dataset ? style.dataset.refs : style.getAttribute?.('data-refs'), 0);
            const nextRefs = Math.max(0, currentRefs) + 1;
            if (style.dataset) style.dataset.refs = String(nextRefs);
            style.setAttribute?.('data-refs', String(nextRefs));
            let disposed = false;
            return () => {
                if (disposed) return;
                disposed = true;
                const active = typeof document !== 'undefined' ? document.getElementById(STYLE_ID) : null;
                if (!active) return;
                const refs = safeNumber(active.dataset ? active.dataset.refs : active.getAttribute?.('data-refs'), 1);
                const remaining = Math.max(0, refs - 1);
                if (remaining <= 0) {
                    active.remove();
                } else {
                    if (active.dataset) active.dataset.refs = String(remaining);
                    active.setAttribute?.('data-refs', String(remaining));
                }
            };
        }

        function phaseOf(plan) {
            const stats = plan?.stats || {};
            const total = safeNumber(stats.total);
            const done = safeNumber(stats.done);
            const phase = plan?.phase === 'ended' && plan?.running
                ? (plan?.suspendedPhase || 'executing')
                : (plan?.phase || 'pending');
            if (['cancelled', 'superseded', 'ended'].includes(phase)) return phase;
            if (total > 0 && done === total && plan?.deliveryReady === true) return 'done';
            if (phase === 'done' && (done < total || plan?.deliveryReady !== true)) return 'blocked';
            return phase;
        }

        function percent(plan) {
            const stats = plan?.stats || {};
            const total = Math.max(0, safeNumber(stats.total));
            if (!total) return null;
            const phase = phaseOf(plan);
            if (phase === 'done') return 100;
            const done = Math.max(0, Math.min(total, safeNumber(stats.done)));
            if (phase === 'blocked') {
                return Math.max(0, Math.min(95, Math.round((done / total) * 100)));
            }
            const statuses = Array.isArray(plan?.statuses) ? plan.statuses : [];
            const partial = statuses.reduce((sum, row) => {
                if (row?.status !== 'in_progress') return sum;
                return sum + Math.max(0, Math.min(95, safeNumber(row.progress, 0))) / 100;
            }, 0);
            return Math.max(0, Math.min(99, Math.round(((done + partial) / total) * 100)));
        }

        function formatCount(value) {
            const num = Math.max(0, Math.round(safeNumber(value, 0)));
            try { return num.toLocaleString(); } catch { return String(num); }
        }

        function formatBytes(bytes) {
            const size = safeNumber(bytes, -1);
            if (size < 0) return '';
            if (size < 1024) return `${size} B`;
            if (size < 1024 * 1024) return `${(size / 1024).toFixed(size >= 10240 ? 0 : 1)} KB`;
            return `${(size / (1024 * 1024)).toFixed(1)} MB`;
        }

        function domainLabel(domain, t) {
            const key = String(domain || '').toLowerCase();
            if (key === 'research') return t('domain.research');
            if (key === 'deliverable') return t('domain.deliverable');
            if (key === 'engineering') return t('domain.engineering');
            return '';
        }

        function effortLabel(effort, t) {
            const key = String(effort || '').toLowerCase();
            if (key === 'low' || key === 'minimal') return t('effort.low');
            if (key === 'medium') return t('effort.medium');
            if (key === 'high') return t('effort.high');
            if (key === 'xhigh' || key === 'max') return t('effort.max');
            return '';
        }

        function verificationInfo(status, t) {
            const raw = String(status?.verification || '').trim();
            const code = raw.toLowerCase();
            if (code === 'tool-observed') return { text: t('verifyCode.toolObserved'), verified: true };
            if (code === 'evidence-checked') return { text: t('verifyCode.evidenceChecked'), verified: true };
            if (code === 'repair-verified') return { text: t('verifyCode.repairVerified'), verified: true };
            if (code === 'verified') return { text: t('verifyCode.verified'), verified: true };
            if (code === 'unverified') return { text: t('verifyCode.unverified'), verified: false };
            if (!raw) {
                if (status?.closure === 'verified') return { text: t('verifyCode.verified'), verified: true };
                if (status?.status === 'done') return { text: t('verifyCode.unverified'), verified: false };
                return null;
            }
            if (/[\u4e00-\u9fff]/.test(raw) || t('panel') === LOCALE.en.panel) {
                return { text: raw, verified: raw.startsWith('✓') };
            }
            return { text: t('verifyCode.unverified'), verified: false };
        }

        function roleLabel(subtask, status, t) {
            const explicit = String(subtask?.role || status?.role || '').trim();
            if (explicit && (/[\u4e00-\u9fff]/.test(explicit) || t('panel') === LOCALE.en.panel)) return explicit;
            const dept = String(subtask?.department || status?.department || '').toLowerCase();
            if (dept && Object.prototype.hasOwnProperty.call(LOCALE.zh.dept, dept)) return t(`dept.${dept}`);
            return explicit;
        }

        function extractTurnNumber(turn, turnIndex) {
            if (typeof turn === 'number' && Number.isFinite(turn)) return turn;
            if (turn && typeof turn === 'object') {
                const candidate = turn.turn ?? turn.turnIndex ?? turn.index ?? turn.number;
                if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
            }
            if (typeof turnIndex === 'number' && Number.isFinite(turnIndex)) return turnIndex;
            return null;
        }

        async function fetchPlans(sessionId, signal) {
            const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
            const response = await fetch(`/dsh-workplan/plans${query}`, {
                headers: { accept: 'application/json' },
                credentials: 'same-origin',
                cache: 'no-store',
                signal,
            });
            if (!response.ok) throw new Error('FETCH_FAILED');
            const payload = await response.json();
            if (!payload || payload.ok !== true) throw new Error('FETCH_FAILED');
            const sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
            return {
                sessions,
                truncated: payload.truncated === true,
                omittedSessions: safeNumber(payload.omittedSessions),
                omittedDetail: payload.omittedDetail === true || sessions.some((item) => item?.omittedDetail === true),
                droppedEvents: safeNumber(payload.droppedEvents),
            };
        }

        const planPolls = new Map();

        function emptyPlansState() {
            return { loading: true, sessions: [], truncated: false, omittedSessions: 0, omittedDetail: false, droppedEvents: 0, error: null, updatedAt: null };
        }

        function usePlans(sessionId) {
            const key = sessionId || '';
            const [state, setState] = useState(() => planPolls.get(key)?.state || emptyPlansState());
            useEffect(() => {
                let entry = planPolls.get(key);
                if (!entry) {
                    entry = { state: emptyPlansState(), listeners: new Set(), timer: null, controller: null, running: false, run: null, onVisible: null };
                    planPolls.set(key, entry);
                }
                const listener = (next) => setState(next);
                entry.listeners.add(listener);
                setState(entry.state);
                if (!entry.run) {
                    entry.run = async () => {
                        if (entry.running || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
                        entry.running = true;
                        const controller = new AbortController();
                        entry.controller = controller;
                        let timedOut = false;
                        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 15000);
                        try {
                            const payload = await fetchPlans(sessionId, controller.signal);
                            if (controller.signal.aborted) return;
                            entry.state = { loading: false, ...payload, error: null, updatedAt: Date.now() };
                        } catch {
                            if (timedOut || !controller.signal.aborted) {
                                entry.state = { ...entry.state, loading: false, error: 'FETCH_FAILED' };
                            }
                        } finally {
                            clearTimeout(timer);
                            entry.running = false;
                            entry.controller = null;
                            entry.listeners.forEach((notify) => notify(entry.state));
                        }
                    };
                    entry.run();
                    entry.timer = setInterval(entry.run, 4000);
                    entry.onVisible = () => {
                        if (typeof document !== 'undefined' && document.visibilityState === 'visible') entry.run();
                    };
                    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
                        document.addEventListener('visibilitychange', entry.onVisible);
                    }
                }
                return () => {
                    entry.listeners.delete(listener);
                    if (!entry.listeners.size) {
                        clearInterval(entry.timer);
                        entry.controller?.abort();
                        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function' && entry.onVisible) {
                            document.removeEventListener('visibilitychange', entry.onVisible);
                        }
                        planPolls.delete(key);
                    }
                };
            }, [key, sessionId]);
            const refresh = useCallback(() => planPolls.get(key)?.run?.(), [key]);
            return [state, refresh];
        }

        function Collapse(props) {
            const { title, meta, children, defaultOpen = false, open: controlled, onOpenChange, id, className = '' } = props || {};
            const [generated] = useState(() => `wp-${Math.random().toString(36).slice(2, 10)}`);
            const [inner, setInner] = useState(Boolean(defaultOpen));
            const open = typeof controlled === 'boolean' ? controlled : inner;
            const panelId = `${id || generated}-panel`;
            const toggle = () => {
                const next = !open;
                if (typeof controlled !== 'boolean') setInner(next);
                onOpenChange?.(next);
            };
            return h('section', { className: `dsh-wp-collapse${open ? ' dsh-wp-collapse--open' : ''}${className ? ` ${className}` : ''}`, 'data-open': open },
                h('button', {
                    type: 'button',
                    className: 'dsh-wp-collapse-toggle',
                    'aria-expanded': open,
                    'aria-controls': panelId,
                    onClick: toggle,
                    onKeyDown: (event) => {
                        if (['Enter', ' ', 'Spacebar'].includes(event.key)) event.stopPropagation();
                    },
                },
                h('span', { className: 'dsh-wp-collapse-chevron', 'aria-hidden': 'true' }, '▶'),
                h('span', null, title),
                meta ? h('span', { className: 'dsh-wp-muted' }, meta) : null),
                h('div', { id: panelId, className: 'dsh-wp-collapse-panel', hidden: !open }, children));
        }

        function AcceptanceList({ status, subtask, phase, t }) {
            const settled = Array.isArray(status?.acceptance) ? status.acceptance.filter(Boolean) : [];
            if (settled.length) {
                return h('div', { className: 'dsh-wp-box' },
                    h('div', { className: 'dsh-wp-box-title' }, t('acceptanceTitle')),
                    settled.map((item, idx) => {
                        const isObject = item && typeof item === 'object';
                        const passed = isObject ? (item.result === 'pass' || item.passed === true || item.ok === true) : phase === 'done';
                        const criterion = isObject ? (item.criterion || item.item || item.title || `#${idx + 1}`) : String(item);
                        const evidence = isObject ? String(item.evidence || item.detail || '').trim() : '';
                        return h('div', { key: idx, className: `dsh-wp-check ${passed ? 'dsh-wp-check--pass' : 'dsh-wp-check--fail'}` },
                            h('span', { className: 'dsh-wp-check-mark', 'aria-hidden': 'true' }, passed ? '✓' : '✗'),
                            h('div', { className: 'dsh-wp-check-content' },
                                h('div', null, criterion),
                                evidence ? h('div', { className: 'dsh-wp-check-evidence' }, `${t('evidenceLabel')}${evidence}`) : null));
                    }));
            }
            const planned = Array.isArray(subtask?.acceptance) ? subtask.acceptance.filter(Boolean) : [];
            if (!planned.length || phase === 'done') return null;
            return h('div', { className: 'dsh-wp-box' },
                h('div', { className: 'dsh-wp-box-title' }, t('plannedAcceptanceTitle')),
                planned.map((criterion, idx) => h('div', { key: idx, className: 'dsh-wp-check dsh-wp-check--pending' },
                    h('span', { className: 'dsh-wp-check-mark', 'aria-hidden': 'true' }, '○'),
                    h('div', { className: 'dsh-wp-check-content' }, String(criterion)))));
        }

        function ArtifactList({ artifacts, omitted, onOpenFile, t }) {
            const list = Array.isArray(artifacts) ? artifacts.filter(Boolean) : [];
            const omittedCount = safeNumber(omitted, 0);
            if (!list.length && omittedCount <= 0) return null;
            return h('div', { className: 'dsh-wp-box' },
                h('div', { className: 'dsh-wp-box-title' }, t('artifactsTitle')),
                list.map((artifact, idx) => {
                    const isObj = artifact && typeof artifact === 'object';
                    const filePath = String(isObj ? (artifact.ref || artifact.path || '') : artifact).trim();
                    if (!filePath) return null;
                    const sizeText = isObj ? formatBytes(artifact.sizeBytes) : '';
                    let badgeText = t('artifactRecorded');
                    let badgeClass = 'dsh-wp-pill';
                    if (isObj && artifact.valid === true) {
                        badgeText = `${t('artifactVerified')}${sizeText ? ` · ${sizeText}` : ''}`;
                        badgeClass = 'dsh-wp-pill dsh-wp-pill--verified';
                    } else if (isObj && artifact.valid === false) {
                        badgeText = `${t('artifactInvalid')}${artifact.reason ? ` · ${artifact.reason}` : ''}`;
                        badgeClass = 'dsh-wp-pill dsh-wp-pill--blocked';
                    } else if (sizeText) {
                        badgeText = sizeText;
                    }
                    if (isObj && artifact.outsideCwd === true) badgeText = `${badgeText} · ${t('artifactOutside')}`;
                    const pathNode = typeof onOpenFile === 'function'
                        ? h('button', { type: 'button', className: 'dsh-wp-artifact-path dsh-wp-file-btn', onClick: () => onOpenFile(filePath) }, filePath)
                        : h('code', { className: 'dsh-wp-artifact-path' }, filePath);
                    return h('div', { key: `${filePath}-${idx}`, className: 'dsh-wp-artifact' },
                        pathNode,
                        h('span', { className: badgeClass }, badgeText));
                }),
                omittedCount > 0
                    ? h('div', { className: 'dsh-wp-muted' }, t('artifactsOmitted', { n: formatCount(omittedCount) }))
                    : null);
        }

        function TaskRow({ subtask, status, onOpenFile, t }) {
            const id = subtask?.id || status?.subtaskId || '';
            const title = subtask?.title || status?.title || '';
            const phase = status?.status || 'pending';
            const rawProgress = safeNumber(status?.progress, 0);
            const activePct = phase === 'in_progress' && rawProgress > 0
                ? Math.max(1, Math.min(99, Math.round(rawProgress)))
                : null;
            const statusText = phase === 'in_progress' && activePct !== null
                ? `${t('status.in_progress')} ${activePct}%`
                : (t(`status.${phase}`) || phase);
            const role = roleLabel(subtask, status, t);
            const effort = effortLabel(status?.effortOverride || subtask?.reasoningEffort, t);
            const verify = verificationInfo(status, t);
            const fullReport = String(status?.report || '').trim();
            const shortSummary = String(status?.summary || '').trim();
            const showFullReport = Boolean(fullReport && fullReport !== shortSummary && fullReport.length > shortSummary.length + 40);

            return h('div', { className: 'dsh-wp-task', 'data-status': phase },
                h('div', { className: 'dsh-wp-task-head' },
                    h('div', { className: 'dsh-wp-task-name' },
                        id ? h('span', { className: 'dsh-wp-task-id' }, id) : null,
                        h('span', null, title)),
                    h('span', { className: `dsh-wp-pill dsh-wp-pill--${phase}` }, statusText)),
                h('div', { className: 'dsh-wp-task-badges' },
                    role ? h('span', { className: 'dsh-wp-pill' }, role) : null,
                    effort ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--effort' }, effort) : null,
                    status?.routedModel ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--model', title: status.routedModel }, status.routedModel) : null,
                    verify ? h('span', { className: `dsh-wp-pill${verify.verified ? ' dsh-wp-pill--verified' : ''}` }, verify.text) : null,
                    safeNumber(status?.outputRetryCount) > 0 ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--warn' }, t('outputRetry')) : null,
                    safeNumber(status?.partial?.evidenceCount) > 0 ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--warn' }, t('salvaged', { n: formatCount(status.partial.evidenceCount) })) : null,
                    Array.isArray(status?.partial?.artifactRefs) && status.partial.artifactRefs.length > 0
                        ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--warn' }, t('salvagedFiles', { n: formatCount(status.partial.artifactRefs.length) }))
                        : null),
                activePct !== null ? h('div', { className: 'dsh-wp-task-progress', 'aria-hidden': 'true' },
                    h('i', { style: { width: `${activePct}%` } })) : null,
                !status?.summary && subtask?.objective && (phase === 'pending' || phase === 'in_progress')
                    ? h('div', { className: 'dsh-wp-task-goal' }, `${t('objectiveLabel')}${subtask.objective}`)
                    : null,
                status?.summary ? h('div', { className: 'dsh-wp-task-body' }, status.summary) : null,
                showFullReport
                    ? h(Collapse, { className: 'dsh-wp-collapse--nested', title: t('fullReport') },
                        h('div', { className: 'dsh-wp-task-body' }, fullReport))
                    : null,
                phase === 'blocked' && status?.error
                    ? h('div', { className: 'dsh-wp-error', role: 'status' }, `${t('blockerLabel')}${status.error}`)
                    : null,
                h(AcceptanceList, { status, subtask, phase, t }),
                h(ArtifactList, { artifacts: status?.artifacts, omitted: safeNumber(status?.artifactsTruncated), onOpenFile, t }));
        }

        function HistorySection({ history, onOpenFile, t }) {
            const [openSection, setOpenSection] = useState(false);
            const [openIds, setOpenIds] = useState({});
            if (!Array.isArray(history) || !history.length) return null;
            return h(Collapse, {
                className: 'dsh-wp-collapse--nested',
                title: t('historyTitle', { n: history.length }),
                open: openSection,
                onOpenChange: setOpenSection,
            }, history.map((earlier, idx) => {
                const key = earlier?.planId || `hist-${idx}`;
                return h(PlanCard, {
                    key,
                    plan: earlier,
                    t,
                    isHistory: true,
                    onOpenFile,
                    open: Boolean(openIds[key]),
                    onOpenChange: (next) => setOpenIds((prev) => ({ ...prev, [key]: next })),
                });
            }));
        }

        function PlanCard({ plan, t, open, onOpenChange, onOpenFile, isHistory = false }) {
            const phase = phaseOf(plan);
            const value = percent(plan);
            const stats = plan?.stats || {};
            const total = safeNumber(stats.total);
            const done = safeNumber(stats.done);
            const domain = domainLabel(plan?.domain, t);
            const complexityKey = String(plan?.complexity || '').toLowerCase();
            const complexity = ['simple', 'standard', 'complex'].includes(complexityKey) ? t(`complexity.${complexityKey}`) : '';
            const remainingResumes = Math.max(1, safeNumber(plan?.resumeLimit, 1) - safeNumber(plan?.resumeCount, 0));
            const stages = Array.isArray(plan?.stages) && plan.stages.length
                ? plan.stages
                : (Array.isArray(plan?.statuses) && plan.statuses.length
                    ? [{ id: 'S1', name: t('stageDefault'), subtasks: plan.statuses.map((row) => ({ id: row.subtaskId, title: row.title, role: row.role, department: row.department, reasoningEffort: row.effortOverride })) }]
                    : []);
            const history = !isHistory && Array.isArray(plan?.history) ? plan.history.filter(Boolean) : [];
            const usageSource = plan?.usage?.source === 'actual' ? t('actual') : t('estimated');
            const billedTokens = safeNumber(plan?.usage?.billedTokens, safeNumber(plan?.usage?.totalTokens, 0));
            const cacheReadTokens = safeNumber(plan?.usage?.cacheReadTokens, 0);
            // 实测 = 已结算部分（只增不减）；在途预留 = 尚未结算的保守估算。
            // 有在途预留时必须拆开显示，否则结算后数字看起来会「倒退」。
            const inflightTokens = Math.max(0, safeNumber(plan?.usage?.estimatedTokens, 0));
            const settledTokens = Math.max(0, billedTokens - inflightTokens);
            const cachePart = cacheReadTokens > 0 ? ` · ${t('cacheHit', { n: formatCount(cacheReadTokens) })}` : '';
            const usageText = inflightTokens > 0
                ? `${t('usage')} ${t('settled')} ${formatCount(settledTokens)} · ${t('inflight')} ${formatCount(inflightTokens)} / ${formatCount(plan?.budget?.maxTotalTokens)}${cachePart}`
                : `${t('usage')} ${formatCount(billedTokens)}/${formatCount(plan?.budget?.maxTotalTokens)}（${usageSource}${cachePart}）`;

            return h('article', {
                id: isHistory ? `dsh-wp-history-${plan.planId || 'item'}` : `dsh-wp-session-${plan.sessionId}`,
                className: `dsh-wp-card${isHistory ? ' dsh-wp-card--history' : ''}`,
                'data-status': phase,
            },
            h('div', { className: 'dsh-wp-card-head' },
                h('div', { className: 'dsh-wp-card-top' },
                    h('div', { className: 'dsh-wp-card-title' }, plan?.title || plan?.planId || t('panel')),
                    h('span', { className: `dsh-wp-pill dsh-wp-pill--${phase}` }, t(phase) || phase)),
                h('div', { className: 'dsh-wp-badges' },
                    domain ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--domain' }, domain) : null,
                    plan?.readOnly === true ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--readonly' }, t('readOnly')) : null,
                    complexity ? h('span', { className: 'dsh-wp-pill' }, complexity) : null,
                    plan?.deliveryReady
                        ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--verified' }, t('verified'))
                        : h('span', { className: 'dsh-wp-pill' }, t('unverified')),
                    plan?.resumeAvailable ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--warn' }, t('resume', { n: remainingResumes })) : null,
                    plan?.dispatchHold ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--paused' }, t('held')) : null),
                h('div', { className: 'dsh-wp-progress-row' },
                    h('div', {
                        className: 'dsh-wp-progress',
                        role: 'progressbar',
                        'aria-valuenow': value ?? 0,
                        'aria-valuemin': 0,
                        'aria-valuemax': 100,
                    }, h('i', { style: { width: `${value ?? 0}%` } })),
                    h('span', { className: 'dsh-wp-progress-text' }, `${t('doneCount', { done, total })}${value !== null ? ` · ${value}%` : ''}`)),
                plan?.usage && plan?.budget
                    ? h('div', { className: 'dsh-wp-meta' },
                        h('span', null, usageText),
                        h('span', null, `${t('requests')} ${formatCount(plan.usage.requests)}/${formatCount(plan.budget.maxRequests)}${plan?.usage?.budgetExhausted === true ? `｜${t('budgetExhausted')}` : ''}`))
                    : null,
                phase === 'blocked' && plan?.error
                    ? h('div', { className: 'dsh-wp-error', role: 'status' }, `${t('blockerLabel')}${plan.error}`)
                    : null),
            stages.length || history.length
                ? h(Collapse, { title: open ? t('less') : t('more'), meta: total ? `(${done}/${total})` : '', open, onOpenChange },
                    stages.map((stage, stageIdx) => h('div', { className: 'dsh-wp-stage', key: stage.id || stageIdx },
                        stages.length > 1 || stage.name ? h('div', { className: 'dsh-wp-stage-title' }, stage.name || stage.id) : null,
                        (stage.subtasks || []).map((subtask) => h(TaskRow, {
                            key: subtask.id,
                            subtask,
                            status: (plan.statuses || []).find((row) => row.subtaskId === subtask.id),
                            onOpenFile,
                            t,
                        })))),
                    h(HistorySection, { history, onOpenFile, t }))
                : null);
        }

        function groupPlans(plans) {
            const groups = { live: [], ended: [], done: [] };
            for (const plan of plans || []) {
                const phase = phaseOf(plan);
                if (phase === 'cancelled' || phase === 'superseded') continue;
                if (phase === 'done') groups.done.push(plan);
                else if (phase === 'ended') groups.ended.push(plan);
                else groups.live.push(plan);
            }
            const rank = { blocked: 0, paused: 1, degraded: 1, executing: 2, integrating: 3, planning: 4, pending: 5 };
            groups.live.sort((a, b) => (rank[phaseOf(a)] ?? 6) - (rank[phaseOf(b)] ?? 6) || safeNumber(b.updatedAt) - safeNumber(a.updatedAt));
            return groups;
        }

        function Dashboard(props) {
            const t = useMemo(() => wrapTranslator(props?.t, props?.fallbackT), [props?.t, props?.fallbackT]);
            const [state, refresh] = usePlans();
            const [openSessionId, setOpenSessionId] = useState(() => {
                try { return localStorage.getItem('dsh-workplan:last-open') || '__auto__'; } catch { return '__auto__'; }
            });
            const [scrollNode, setScrollNode] = useState(null);
            const [showTop, setShowTop] = useState(false);
            const groups = useMemo(() => groupPlans(state.sessions), [state.sessions]);
            const autoSessionId = groups.live[0]?.sessionId || groups.done[0]?.sessionId || groups.ended[0]?.sessionId || null;
            const activeOpenId = openSessionId === '__auto__' ? autoSessionId : openSessionId;

            const changeOpen = (sessionId, next) => {
                const nextId = next ? sessionId : null;
                setOpenSessionId(nextId);
                try {
                    if (nextId) localStorage.setItem('dsh-workplan:last-open', nextId);
                    else localStorage.removeItem('dsh-workplan:last-open');
                } catch { /* memory state is authoritative */ }
            };

            const visiblePlans = [...groups.live, ...groups.ended, ...groups.done];
            const totals = visiblePlans.reduce((sum, plan) => ({
                total: sum.total + safeNumber(plan.stats?.total),
                done: sum.done + safeNumber(plan.stats?.done),
                active: sum.active + safeNumber(plan.stats?.inProgress),
                blocked: sum.blocked + safeNumber(plan.stats?.blocked),
            }), { total: 0, done: 0, active: 0, blocked: 0 });

            return h('div', {
                className: 'dsh-wp dsh-wp--dashboard',
                ref: setScrollNode,
                onScroll: (event) => setShowTop(event.currentTarget.scrollTop > 200),
            },
            h('div', { className: 'dsh-wp-container' },
                h('div', { className: 'dsh-wp-head' },
                    h('div', { className: 'dsh-wp-title-wrap' },
                        h('div', { className: 'dsh-wp-title' }, t('title')),
                        h('div', { className: 'dsh-wp-subtitle' }, t('subtitle'))),
                    h('div', { className: 'dsh-wp-actions' },
                        h('button', { className: 'dsh-wp-btn', type: 'button', onClick: refresh }, t(state.error ? 'retry' : 'refresh')))),
                state.error ? h('div', { className: 'dsh-wp-banner dsh-wp-banner--error', role: 'alert' }, t('error')) : null,
                state.truncated || state.omittedSessions || state.omittedDetail
                    ? h('div', { className: 'dsh-wp-banner' },
                        t('truncated'),
                        safeNumber(state.omittedSessions) > 0
                            ? h('div', { className: 'dsh-wp-muted', style: { marginTop: 4 } }, t('truncatedCount', { n: formatCount(state.omittedSessions) }))
                            : null)
                    : null,
                safeNumber(state.droppedEvents) > 0
                    ? h('div', { className: 'dsh-wp-banner' }, t('droppedEvents', { n: formatCount(state.droppedEvents) }))
                    : null,
                state.loading && !visiblePlans.length ? h('div', { className: 'dsh-wp-muted' }, t('loading')) : null,
                !state.loading && !state.error && !visiblePlans.length
                    ? h('div', { className: 'dsh-wp-banner' },
                        h('div', { style: { fontWeight: 600 } }, t('empty')),
                        h('div', { className: 'dsh-wp-muted', style: { marginTop: 4 } }, t('emptyHint')))
                    : null,
                visiblePlans.length
                    ? h('div', { className: 'dsh-wp-summary' }, [
                        [t('total'), totals.total, ''],
                        [t('done'), totals.done, 'dsh-wp-stat--done'],
                        [t('active'), totals.active, 'dsh-wp-stat--active'],
                        [t('blocked'), totals.blocked, 'dsh-wp-stat--blocked'],
                    ].map(([label, count, mod]) => h('div', { className: `dsh-wp-stat${mod ? ` ${mod}` : ''}`, key: label },
                        h('b', null, formatCount(count)),
                        h('span', { className: 'dsh-wp-muted' }, label))))
                    : null,
                ['live', 'ended', 'done'].map((group) => groups[group].length
                    ? h('section', { className: 'dsh-wp-group', 'data-group': group, key: group },
                        h('div', { className: 'dsh-wp-group-title' }, `${t(group)} (${groups[group].length})`),
                        groups[group].map((plan) => h(PlanCard, {
                            key: plan.planId || plan.sessionId,
                            plan,
                            t,
                            open: activeOpenId === plan.sessionId,
                            onOpenChange: (next) => changeOpen(plan.sessionId, next),
                        })))
                    : null),
                showTop && scrollNode
                    ? h('button', {
                        type: 'button',
                        className: 'dsh-wp-btn dsh-wp-top',
                        onClick: () => scrollNode.scrollTo({ top: 0, behavior: 'smooth' }),
                    }, t('top'))
                    : null));
        }

        function selectTurnPlan(sessions, turn, turnIndex, isLastTurn) {
            const latest = Array.isArray(sessions) ? sessions[0] : null;
            if (!latest) return null;
            const hostTurn = extractTurnNumber(turn, turnIndex);
            if (hostTurn === null) {
                if (isLastTurn === false) return null;
                if (['cancelled', 'superseded'].includes(phaseOf(latest))) return null;
                return latest;
            }
            const candidates = [
                latest,
                ...(Array.isArray(latest.history) ? latest.history.filter(Boolean) : []),
                ...sessions.slice(1).filter((item) => item && item.sessionId === latest.sessionId),
            ];
            const ownedByTurn = candidates.find((item) => {
                const createdTurn = safeNumber(item?.createdTurn, 0);
                return createdTurn > 0 && createdTurn === hostTurn && phaseOf(item) !== 'cancelled';
            });
            if (ownedByTurn) return ownedByTurn;
            const latestTurn = safeNumber(latest.createdTurn, 0);
            if (latestTurn <= 0) {
                if (isLastTurn === false) return null;
                if (isLastTurn === true || hostTurn <= 1) {
                    return ['cancelled', 'superseded'].includes(phaseOf(latest)) ? null : latest;
                }
            }
            return null;
        }

        function TurnCard(props) {
            const { sessionId, turn, turnIndex, isLastTurn, openFile } = props || {};
            const t = useMemo(() => wrapTranslator(props?.t, props?.fallbackT), [props?.t, props?.fallbackT]);
            const [state] = usePlans(sessionId);
            const [userOpen, setUserOpen] = useState(null);
            const plan = selectTurnPlan(state.sessions, turn, turnIndex, isLastTurn);
            if (!plan) return null;
            const defaultOpen = safeNumber(plan.stats?.total, 0) <= 6;
            const open = typeof userOpen === 'boolean' ? userOpen : defaultOpen;
            return h('div', { className: 'dsh-wp dsh-wp--turn' },
                h(PlanCard, {
                    plan,
                    t,
                    open,
                    onOpenChange: setUserOpen,
                    onOpenFile: typeof openFile === 'function' ? openFile : undefined,
                }));
        }

        function argsRaw(props) {
            return props?.phase === 'result' ? props?.block?.call?.argsRaw : props?.block?.argsRaw;
        }

        function resultText(block) {
            const content = block?.result?.content ?? block?.content ?? [];
            if (typeof content === 'string') return content;
            if (!Array.isArray(content)) return '';
            return content.filter((item) => item?.type === 'text').map((item) => item.text || '').join('\n');
        }

        function summarizeToolArgs(kind, raw, t) {
            if (!raw) return '';
            const text = String(raw).trim();
            try {
                const parsed = JSON.parse(text);
                if (!parsed || typeof parsed !== 'object') return text.slice(0, 600);
                if (kind === 'update') {
                    const parts = [];
                    if (parsed.subtaskId) parts.push(String(parsed.subtaskId));
                    if (parsed.status) parts.push(t(`status.${parsed.status}`) || String(parsed.status));
                    if (parsed.note) parts.push(String(parsed.note));
                    if (parsed.instruction) parts.push(String(parsed.instruction));
                    return parts.join(' · ').slice(0, 600);
                }
                const parts = [];
                if (parsed.task) parts.push(String(parsed.task).split('\n')[0]);
                if (parsed.mode) parts.push(parsed.mode === 'wait' ? t('toolModeWait') : t('toolModeAsync'));
                if (parsed.complexity && LOCALE.zh.complexity[parsed.complexity]) parts.push(t(`complexity.${parsed.complexity}`));
                return parts.join(' · ').slice(0, 600);
            } catch {
                return text.slice(0, 600);
            }
        }

        function summarizeToolOutput(raw) {
            if (!raw) return { text: '', failed: false };
            const trimmed = String(raw).trim();
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === 'object') {
                    const failed = parsed.ok === false;
                    const body = parsed.error || parsed.summary || parsed.text || '';
                    if (body) return { text: String(body).slice(0, 1000), failed };
                }
            } catch { /* plain text rendered output */ }
            return { text: trimmed.slice(0, 1000), failed: false };
        }

        function ToolRow({ kind, phase, block, args, t }) {
            const rawOut = phase === 'result' ? resultText(block) : '';
            const parsedOut = summarizeToolOutput(rawOut);
            const failed = block?.isError === true || parsedOut.failed;
            const argsSummary = summarizeToolArgs(kind, args, t);
            return h('div', { className: 'dsh-wp dsh-wp-tool', 'data-status': failed ? 'blocked' : phase },
                h('div', { className: 'dsh-wp-tool-head' },
                    h('b', null, t(kind === 'update' ? 'toolUpdate' : 'toolDispatch')),
                    phase && phase !== 'result' ? h('span', { className: 'dsh-wp-pill dsh-wp-pill--live' }, t('executing')) : null),
                argsSummary ? h('div', { className: 'dsh-wp-tool-args' }, argsSummary) : null,
                parsedOut.text ? h('div', { className: failed ? 'dsh-wp-error' : 'dsh-wp-tool-out' }, parsedOut.text) : null);
        }

        function createToolView(kind, fallbackT) {
            return function WorkplanToolView(props) {
                const t = wrapTranslator(props?.t, fallbackT);
                return h(Boundary, { label: t('failed') },
                    h(ToolRow, { kind, phase: props?.phase || 'start', block: props?.block, args: argsRaw(props), t }));
            };
        }

        function WorkplanIcon() {
            return h('span', { 'aria-hidden': 'true', style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } },
                h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
                    h('rect', { x: 3, y: 4, width: 18, height: 4, rx: 1.5 }),
                    h('rect', { x: 3, y: 10.5, width: 12, height: 4, rx: 1.5 }),
                    h('rect', { x: 3, y: 17, width: 15, height: 4, rx: 1.5 })));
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
                    return h('div', { className: 'dsh-wp dsh-wp-banner dsh-wp-banner--error', role: 'alert' }, this.props.label || '任务进度展示异常');
                }
                return this.props.children;
            }
        }

        function guard(component, label, fallbackT) {
            return function Guarded(props) {
                return h(Boundary, { label }, h(component, { ...props, fallbackT }));
            };
        }

        return {
            inject: ['slots', 'locale'],
            components: { Collapse },
            apply(ctx) {
                ctx.effect(() => injectStyles());
                ctx.effect(() => {
                    const zh = ctx.locale.register(NS, 'zh', flattenLocale(LOCALE.zh));
                    const en = ctx.locale.register(NS, 'en', flattenLocale(LOCALE.en));
                    return () => { zh?.(); en?.(); };
                });
                const boundT = ctx.locale.bind(NS);
                const t = wrapTranslator(boundT, boundT);
                const GuardedDashboard = guard(Dashboard, t('failed'), t);
                const GuardedTurnCard = guard(TurnCard, t('failed'), t);
                ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({ t }) }, GuardedDashboard));
                ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 6, label: () => t('panel'), locale: NS }, WorkplanIcon));
                ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({ name: 'conversation.chat.turnTail', id: 'workplan-turn', order: 30, locale: NS, inject: (sessionId) => ({ sessionId, t }) }, GuardedTurnCard));
                ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'dsh_workplan_update', locale: NS }, createToolView('update', t)));
                ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({ name: 'tool.call.toolview', key: 'dsh_workplan_dispatch', locale: NS }, createToolView('dispatch', t)));
            },
        };
    },
});
