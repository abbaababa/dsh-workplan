> **10.1.0 is a full rewrite**: this file keeps the English overview; the authoritative version, behavior, evidence protocol and metrics are in [README.md](README.md). Some details below may describe older versions.

# dsh-workplan 10.1.0

Auto-split complex tasks, per-task reasoning, token-saving, auto-run.

复杂任务自动拆成并行子任务，按复杂度分档推理，省 token，答完自动执行。

> **Single source of truth on this machine**: `/Users/open/Documents/Stocks/dsh-workplan` (local tag `v8.0.0`).
> Both the `web` and `headless` DSH profiles symlink to this checkout; the older 3.3.2 copy was moved (not deleted) into `~/.dsh/workplan/archived-versions/`.

A single-layer, evidence-verified workplan planner and executor for DeepSeek Harness (DSH), with domain-aware quality gates, unified request/token budgets, and a live Task progress dashboard.

## What 7.6.0 fixes

- **Repair money is reserved from day one**: the plan budget is split into execution / review / repair / recheck shares, so an executor cannot spend the repair reserve before the review even runs.
- **Repair is gated by affordability**: after a review finds issues, the plugin first checks whether the remaining budget can pay for the repair plus the independent recheck. If not, it pauses at zero cost and tells the user exactly how much more is needed.
- **Two-phase delivery**: one turn may only write the artifact, and the next turn may only write the final answer with every tool denied. Each turn has its own reserved output budget, so the last allowance can no longer be spent on a second file write.
- **Honest overage display**: replayed ledgers are normalized (billed is capped, excess goes to `overageTokens`), so the UI no longer shows `280272/240000`.
- **Blocked edits are named**: if a blocked repair changed files, the completion notice lists those files and marks them unverified.

## What is new in 7.2.0

- **Natural question & clarify-first triggering**: Recognizes analytical domain questions alongside action verbs while filtering system reminders and pure emotional complaints. When the user asks to clarify unclear details first, the root agent gathers answers via `ask_user_question` and automatically launches the merged workplan once answered.
- **Domain-aware planning & read-only guard**: Strips stock/ticker code phrases before matching software keywords, separating `engineering`, `deliverable`, and `research`. Enforces `readOnly: true` when requested and blocks any mutating tool call in quality evaluation.
- **Zero-cost approved `/plan` extraction & tiered reasoning**: Extracts 2–5 numbered markdown steps directly into subtasks with `collect(low)`, `execute(max/high/low)`, `format(high)`, `review(high)`, `repair(max)`, and `recheck(low)`.
- **Host loop compatibility & progress-aware stall guard**: Uses `agent.model.select()` legally in `onPreStep` when available and never mutates `reasoningEffort` inside `onRequest`. Replaces fixed `12/3/4` step caps with a 3-repeat-error stall guard (`WORKPLAN_CHILD_STALL`) and a 36-step safety fuse; `blocked` tasks never display `100%`.
- **Dashboard & TurnCard fixes**: Reference-counted style lifecycle, localized Chinese verification/effort badges, backward 20k-event session scanning, and persistent `TurnCard` visibility after completion.

## Verify and install

Requires Node.js 22+ and DSH 0.2.3-alpha.3.

```bash
npm ci
npm run verify
dsh plugin --profile web add "$(pwd)"
```

License: MIT.
