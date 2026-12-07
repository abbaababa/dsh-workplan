# dsh-workplan 7.3.1

> **Single source of truth on this machine**: `/Users/open/Documents/Stocks/dsh-workplan` (local tag `v7.3.1-auditfix2`).
> Both the `web` and `headless` DSH profiles symlink to this checkout; the older 3.3.2 copy was moved (not deleted) into `~/.dsh/workplan/archived-versions/`.

A single-layer, evidence-verified workplan planner and executor for DeepSeek Harness (DSH), with domain-aware quality gates, unified request/token budgets, and a live Task progress dashboard.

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
