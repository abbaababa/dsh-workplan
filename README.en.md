# dsh-workplan 11.5.0

A general-purpose DeepSeek Harness orchestration plugin for complex tasks:
`understand → requirements → dataflow topology → fresh-start guard → hot-resume on 429 → terminal-sink assembly → cross-artifact judge → strict reconciliation`.

## What's new in 11.5.0

1. **429 / Transient Hot-Resume & Strict Merge Repair (`scheduler.ts`)**: Both regular leaves and `runMergeRepairPass` retry congestion with AIMD backoff and `continueChild` (`subagents.sendMessage`), keeping KV Cache hot and ensuring child sessions finish `completed` (`✓`); merge repair never accepts crashed/errored subagents.
2. **DAG Terminal-Sink Assembly & Corruption Guard (`assemble.ts`)**: Excludes intra-package lanes already consumed by downstream lanes from duplicate merging, deduplicates overlapping HTML headings/bodies when injecting fragments, and runs 0-Token `detectDeliverableCorruption` for invalid JSON or double-concatenated HTML.
3. **Semantic Fact Subsumption & Repairable Conflicts (`merge.ts` / `scheduler.ts`)**: Recognizes token-boundary refinements (e.g., `"002555"` $\subset$ `"002555 三七互娱"`) without false deadlocks while routing genuine numeric/date/entity conflicts through merge repair into final judge review.
4. **Strict Monotonic Reconciliation (`service.ts`)**: Distinguishes host file writes from `present`-only tool calls; previously failed/blocked plans only reconcile after a genuine post-failure rewrite passes structure and typed checks, syncing `verify.passed` and `report.status`.
5. **Lane Path Sync (`plan.ts`)**: Rewrites structured `acceptance[].check.path` whenever `materializeLanes` derives or deduplicates a lane deliverable path.
6. **Retains 11.4.0 Core**: RAW dependency wiring, `.workplan-runs/<planId>/` sandbox + `tools.guard`, 0-Token artifact manifests, and stratified whole-doc judging.

1. **DSH `0.3.0-rc.1` Lifecycle Reconciliation & Stale Cleanup**: Listens to `tools/result` (`present` / file writes), `agent/turn-stopping`, and `agent/disposed` to auto-reconcile completed plans delivered in main chat and clear stale running ghosts. Separates offline stale plans in UI with one-click archive/cleanup.
2. **File-Grounded Adaptive Judge**: Safely reads actual HTML/JSON/CSV/Markdown deliverables from disk into compact structural excerpts before semantic judging, eliminating false rejections.
3. **Cross-Format 0-Token Assembler & Gap Clearing**: Deterministically transcodes `.csv`/`.tsv`/`.md` lane outputs into valid `.json` with zero LLM cost and clears resolved `assembled.gaps` after merge repair.
4. **Monotonic Watermark Metering & Elastic Dual-Track Budget**: Eliminates token double-counting on `continueChild` hot continuations, lowers `cacheRead` weight to `0.02x`, scales budgets with node count, and never blocks 0-Token local merges on budget or request limits.
5. **Synchronous Pre-Flight Gates & Replan Memory Inheritance**: Validates budget floors, pre-checks `resume` feasibility synchronously, preserves user answers on `replan`, and injects anti-wander workspace recon into child briefs.
6. **Unified Progress Accounting**: Aligns store index, status view, notice prompt, and frontend progress bar to include merge nodes consistently.

## Verification

```bash
npm install
npm run check
npm run build
npm test
```

MIT License.
