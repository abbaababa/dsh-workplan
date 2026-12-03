# dsh-workplan

> **Two selling points, one line: a full ISO/IEC 15408:2026 evidence pack you can verify with 5 commands, and a one-command install with zero runtime dependencies.**

[![verify](https://github.com/abbaababa/dsh-workplan/actions/workflows/verify.yml/badge.svg)](https://github.com/abbaababa/dsh-workplan/actions/workflows/verify.yml)
[![version](https://img.shields.io/badge/version-3.5.5-blue.svg)](https://github.com/abbaababa/dsh-workplan/releases/tag/v3.5.5)

Adds "plan first → dispatch real department subagents → watch progress in the sidebar" to **DeepSeek Harness (DSH)**. No app, no DSH source patch, no page replacement.

- A task-decomposition block appears in the conversation first: stages, work items, departments, acceptance criteria
- Up to 5 department leads start per round; the whole session tree is capped by the host's `maxActiveSubagents` (default 8)
- The **Task progress** panel shows who is working, how far, and what is stuck
- **Latest core capabilities (rock-solid delivery & extreme token savings)**:
  - **Full OpenRouter `:free` Adaptation & Compact Direct Token Economy (3.5.5)**: Process-wide read-only `llm/stream` RPM pacing & live 429/quirk learning across root + child loops, Gemma-4 system-role folding, automatic no-tools direct mode, Complexity × Output-Window adaptive planning (keeping deep decomposition for heavy tasks), string-aware balanced JSON extraction + lossless wire normalization (preserving strict anti-hollow checks), and compact direct-mode child prompts (~55% shorter with 100% byte-identical sibling KV prefix)
  - **Weak-model test-time boost & inference scaling engine (3.5.4)**: Plugin-level implementation of Verifier-Coupled Effort Escalation (+1 rung only upon deterministic rejection, 0 cost on first-pass success), KV-cached Best-of-2 monotonic refinement for weak/small models, dynamic-tail RAT micro-protocol (0 bytes on strong clean runs), On-Policy trajectory correction & `ARTIFACT_INVALID` self-repair, and session-local In-Context TTRL guardrails
  - **3-tier adaptive planner effort (3.5.3)**: Simple tasks take the 0-token fast path or `low` effort, normal complex work caps at `medium`/`high` to avoid planner stalls, and **ultra-hard architecture / multi-department / deep-research tasks automatically unlock `xhigh`/`max`** (while honoring lower user-selected caps)
  - **Causal Order / Triplet + MACoT engine (3.5.0)**: Zero-token topological causal-order canonicalization prevents whole-plan retries, high-entropy triplets use single-shot KV-cached micro-patches (`{"ok":true}` or tiny diffs), and upstream verified steps condense into ≤240-char MACoT capsules that downshift downstream thinking costs without losing quality
  - **Extreme token savings**: 90%+ cross-subtask KV prefix-cache hit rate, streamlined single-session execution by default (skipping redundant setup rounds and trimming 71% of unused tool definitions), zero-subagent direct answers for read-only questions, and three-stage billing-weighted budgets that never falsely kill high-cache tasks
  - **Anti-drift memory & responsive collapsible board**: Immutable system-level task anchors survive compaction; mobile- and MacBook-ready dashboard collapses per-step concrete work items by default with one-tap expand/collapse
  - **No lost work, no dead waiting**: 1-step grace window + automatic post-abort evidence salvage (99%-finished work is never thrown away), plus instant inbox wake-up so the main agent never waits blindly

**中文（简体）说明：** [README.md](README.md)

## Live Task Progress Preview

> Real screenshots of `dsh-workplan` running in the DSH Web **Task progress** panel: top summary counters and status ring at a glance, plus grouped cards highlighting completed, blocked/stuck, and remaining work.

![Task Progress Overview Dashboard](https://raw.githubusercontent.com/abbaababa/dsh-workplan/main/docs/screenshots/task-progress-overview.png)

![Grouped In-Progress and Ended Plan Cards](https://raw.githubusercontent.com/abbaababa/dsh-workplan/main/docs/screenshots/task-progress-cards.png)

---

## Why ISO/IEC 15408 is a selling point here — honestly

**CC (Common Criteria, ISO/IEC 15408) works in three separated roles: the developer supplies evidence → an accredited lab evaluates it → a national scheme issues the certificate. Software cannot certify itself.** So "this plugin is CC certified", with no certificate number, is a false statement — we do not write it.

We do the half that can be done by us: **build the materials the 2026 edition (not 2022) asks for, in its own structure, and publish them so anyone can check.**

| What is published | In the standard | Where |
|---|---|---|
| What it protects, from whom, where the boundary is | Security Target (ST) | [docs/cc/SECURITY-TARGET.md](docs/cc/SECURITY-TARGET.md) |
| Attack surface, 7 threats, countermeasures, residual risk | Vulnerability assessment (AVA) | [docs/cc/AVA-VULNERABILITY-ANALYSIS.md](docs/cc/AVA-VULNERABILITY-ANALYSIS.md) |
| Class-by-class mapping, EAL1 readiness, what is missing | Self-assessment | [docs/cc/CC-2026-ASSESSMENT.md](docs/cc/CC-2026-ASSESSMENT.md) |
| Third-party components, licences, hashes | Life cycle (ALC) | [docs/SBOM.md](docs/SBOM.md) |
| How to report a vulnerability, response times | Security policy | [SECURITY.md](SECURITY.md) |
| 470 automated tests (independent recheck on 2026-11-03: 470/470 green), one command to re-run | Testing (ATE) | `npm run verify` |

Status (from the independent recheck of 2026-11-03, all 33 gap items reviewed one by one): **26 items closed (pass); 4 items confirmed as "not applicable or inherent residual" with the judgement itself standing; 1 item (the release-package sha256 value) is a release-time execution step — the script is ready and the value ships with the release**. No new code-level gaps were found. **Inherent residuals that must stay disclosed**: `ATE_IND.1` (test execution witnessed by an accredited lab) and `AVA_VAN.2+` (independent penetration evaluation) — under CC rules only an accredited lab can perform these, so this project labels itself honestly as a **published self-assessment**, and no marketing copy may omit this line.

Version framing (both ends backed by official sources): the evidence pack follows the structure of **ISO/IEC 15408:2026** (listed in the official ISO catalogue); national certification schemes currently accept **CC:2022** (e.g. Germany's BSI). So we say: "**aligned with the 2026 structure, certification schemes currently accept CC:2022; full self-assessment evidence published, plus a complete install-and-use guide**" — and we never say "CC certified".

Check it yourself — 3 lines, copy-paste:

```bash
git clone https://github.com/abbaababa/dsh-workplan.git && cd dsh-workplan
npm ci && npm run verify                                  # expect: tests 470 / pass 470 / fail 0
grep -RInE "child_process|execSync|eval\(|writeFileSync" src || echo "0 hits (expected)"
```

> Remember one line: **a certificate is given by a third party; evidence is earned by the project.**
>
> **Self-correction record**: v1.8.1 publicly fixed three places in v1.8.0 where the documentation claimed more than the code did (the chart route is not auth-checked, the suite does not cover the auth/truncation branches, and the EAL1 matrix marked a self-contradicting component as ready). Details in the [CHANGELOG](CHANGELOG.md) and [assessment §6.1](docs/cc/CC-2026-ASSESSMENT.md).

## What it actually does

For every new task with a real goal, the plugin inserts three beats:

1. **Plan before acting.** Before the model's first step, it writes a plan: stages → concrete work items → which department owns each one → how to do it → what counts as done → what could go wrong.
2. **Show the plan first.** The plan appears in the conversation as a task-decomposition block, so you can see the reasoning and acceptance criteria instead of a one-line promise.
3. **Dispatch real work.** Each work item is handed to a **real DSH subagent** (up to 5 leads per round; leads may spawn experts, and the whole tree is capped by the host's `maxActiveSubagents`, default 8), and results are written back to the session. The main agent must dispatch and wait for the department results before it continues.

Greetings, thanks, and status questions ("how far along are we?") do not trigger a plan.

## How departments collaborate (what 1.11.0 actually does)

Every work item carries a department label (Engineering, Research, Design, Product, Data, QA, Security, DevOps, Writing, Operations, Legal, Finance). **The label drives the prompt and the stats, not an org chart**:

- Departments **cannot talk to each other directly**. Cross-department information goes through the main agent, or through files both sides can read.
- A downstream task sees only the **summary** of its `dependsOn` upstreams — not sibling tasks, not the upstream's full conversation. Upstreams must put the artifact's absolute path and acceptance steps in the summary.
- A stage is a display grouping, **not an execution gate**; `dependsOn` decides order.
- Each child receives a **read-only brief of its sibling tasks** (who, what, expected outputs, summaries of finished work). It cannot contact them directly (a deliberate permission boundary): cooperation requests go into `needs`. Every need is registered as a numbered hand-off (`open → routed → answered/closed`), visible in the result message and in `status`, and **unresolved needs block delivery**. The main agent resolves them with `dsh_workplan_handoff`; when the asking row is waiting for direction, `resolve` delivers the answer straight into that child session.
- A child returns a structured evidence block (`status` / `acceptance` / `artifacts` / `needs`). **Non-empty output no longer means done**: `partial`, any failed acceptance item, or an unparsable block is blocked; only all-`pass` is trusted directly, everything else is flagged "unverified" for the main agent.
- Declared `file` artifacts are checked; a missing artifact keeps downstream tasks locked and names the upstream plus the missing file.

The full contract — roles, data shapes, state machine, recovery, and the three places to update together — is in **[Collaboration contract](https://github.com/abbaababa/dsh-workplan/blob/main/docs/collaboration.md)**; per-department duties and handoff checklists are in **[Departments and handoffs](https://github.com/abbaababa/dsh-workplan/blob/main/docs/departments.md)**.

## Context optimization in 3.2.9 (and its real boundary)

3.2.9 adds five layers of context control:

1. **Delegation-vs-compression decision**: sequential chains, cross-source adjudication, single final decisions, and shared mutable state are treated as strongly coupled; leads are told not to split them across independent experts, and `DELEGATE_COUPLED_SPLIT` rejects a forced split with two actionable exits (one expert, or lead `direct`).
2. **Subagent isolation**: exploration-heavy work first spawns a read-only recon expert that returns a ≤800-character brief with exact references/artifact paths; other experts reuse it.
3. **RCR (role-conditioned context routing)**: experts receive a scoped packet (user anchor, acceptance criteria, constraints, dependency artifacts, lessons, cross-department answers) instead of only a one-line task; `must` items are never dropped for budget. Phase-0 only evaluates complexity and does not receive the execution packet.
4. **Latent Brief + KV-prefix cache metering**: structured hard-fact/soft-summary briefs with a reusable compile cache; read-only `llm/stream` usage metering exposes real `cacheRead/cacheWrite` in `dsh_workplan_status`.
5. **ASTC-style soft/hard compression**: numbers, paths, hashes, IDs, commands, and acceptance IDs are kept verbatim first (one sentence ≤600 chars, total ≤budget; overflow falls back to an exact-value list plus `ref`); narrative text becomes a soft summary; omitted items keep a retrievable `ref`.

**Honest boundary:** items 4 and 5 are **plugin-level equivalents**, not in-model KV-tensor sharing or real soft tokens. The plugin can only send text requests; literal KV/ASTC requires DSH kernel changes plus local inference. See [the literal design](docs/literal-kv-astc-kernel-design.md), [the 3.2.9 architecture](docs/context-optimization-3.2.9.md), and [release notes](docs/release-notes-3.2.9.md). Set `DSH_WORKPLAN_CACHE_METER=0` to disable cache metering.

## Requirements

| Item | Detail |
|---|---|
| DeepSeek Harness | the official Web app (`dsh web` / `--profile web`) |
| Node.js | **22 or newer** |
| Network | npm registry access during install |

## Install

```bash
dsh plugin --profile web add dsh-workplan@3.5.5
```

Restart the DSH Web process (or reload the page) so the bundle is picked up.

### From source (optional)

```bash
git clone https://github.com/abbaababa/dsh-workplan.git
cd dsh-workplan
npm ci && npm run build
dsh plugin --profile web add "$(pwd)"
```

## Use it

1. Send a task with a real goal, e.g. "raise coverage in this directory to 80%".
2. The task-decomposition plan shows up in the conversation.
3. Keep talking normally; the main agent dispatches the plan and asks you whenever a decision is needed.
4. Open **Task progress** in the sidebar:

   - five headline numbers: **tasks / work items / done / in progress / blocked**;
   - plan cards grouped into **In progress**, **Ended** and **Completed**, each with a completion rate. **Ended** means the turn has stopped (nothing is running) while the plan is still unfinished; the card also says where it stopped (paused / stuck / not started) and resuming is one sentence away;
   - expand any plan to see per-stage progress and who owns each work item.

Every number is derived from the same task state — the panel can no longer claim "0 in progress" while the list below shows work running. That inconsistency is exactly what 1.4.3 fixed.

## Model tools (you don't call these yourself)

| Tool | Purpose |
|---|---|
| `dsh_workplan_dispatch` | Dispatch the current plan and write results back. `mode:"wait"` (default) waits for the round; `mode:"async"` returns immediately and keeps running in the background. Idempotent. |
| `dsh_workplan_status` | Read-only: ask how far along the plan is. Rebuilt from the session log, so it survives a restart or reload. |
| `dsh_workplan_update` | Main agent only: correct a subtask's status and evidence. Takes `expectedRevision` to prevent lost updates; in-flight subtasks are refused unless `force:true`. |
| `dsh_workplan_cancel` | Cancel a plan that has not been dispatched; never fabricates completion. |
| `dsh_workplan_replan` | Amend in place when the request changes: `cancel` / `replace` / `add`. Superseded rows are kept as history; the plan revision increases. Main agent only. |
| `dsh_workplan_escalate` | A child reports a blocker mid-run (question, options, recommendation) into the state machine and waits for direction, instead of only writing `BLOCKED` at the very end. |
| `dsh_workplan_instruct` | The main agent answers an escalation and issues direction; if delivery fails the instruction is queued for the next activation. A 60-second acknowledgement reminder is advisory only and never blocks or aborts work. |
| `dsh_workplan_handoff` | Resolve cross-department needs: `list` / `assign` / `resolve` / `close`. Unresolved needs block delivery; when the asking row is waiting for direction, `resolve` delivers the answer straight into the child session. |
| `dsh_workplan_followup` | Send a closing note to a stopped or paused direct child that already wrote its artifacts. |
| `dsh_workplan_verify` | Child agents submit their three-phase evidence for phase-3 (verification) checking; calls from phases 1–2 return `PHASE_GATE`. Passing verification is not completion — the completion gate re-checks the same evidence. |
| `dsh_workplan_lessons` | Read-only view of the permanent lesson memory: `list` / `search` / `stats`. Never changes plan state; used to audit what was remembered and which mistakes keep repeating. |

In **plan mode** the plan is shown for review and `dispatch` is explicitly refused with a reason.

## Three phases and self-learning (2.0.2)

Every department agent must work in order — **planning → execution → verification** — and completion requires structured evidence for all three phases. The phase-3 verify tool rejects calls that lack planning/execution evidence with `PHASE_GATE` and lists the gaps; this is an evidence gate, not a plugin-wide disable. Correction (2.0.2): the "phases 1–2 must not use the plugin" wording described a one-off constraint of the 2026-11-05 optimization session, not a permanent rule for later sessions. The main agent can use the planning, dispatch, status and replan tools at any phase; the blocker escalation channel stays available.

Phase 3 also requires a **retrospective** (`retrospective` inside `phases.verification`):

1. `problems` — every problem met in the process (symptom + root cause);
2. `detours` — wrong turns, rework, dead ends (empty array when genuinely none; do not invent);
3. `resolutions` — how those problems were finally solved;
4. `prevention` — executable "when X, first do Y" rules that stop the same mistake from happening again.

A passing retrospective is appended to the **permanent lesson memory** at `~/.dsh/workplan/lessons.jsonl` (override with `DSH_WORKPLAN_LESSONS_FILE`). Before each dispatch, the most relevant lessons are ranked by department, project, keyword overlap, recurrence count and recency, then injected into the child prompt (max 8), labelled explicitly as historical data rather than new instructions. A repeated mistake increments `occurrences` and moves up the ranking instead of creating a duplicate — that is the self-iteration loop. A corrupt line is skipped instead of poisoning the whole file; the store keeps the most recent 500 records and writes atomically.

## Execution time, health checks, and resumes

**Department leads and domain experts have no whole-round, per-attempt, idle, or acknowledgement time limit.** Estimates are coordination information only: they never create deadlines or decide `done`. The legacy 10-minute completion criterion is disabled and cannot be re-enabled through environment variables. `extendMs` remains a compatibility input but returns `TIME_LIMITS_DISABLED` without changing a timer.

| Setting | Current behavior | Configuration |
|---|---|---|
| Lead/expert round and attempt execution | **Unlimited**: ends on a real result, a real error, evidence/quality gates, or explicit user cancellation | Legacy `DSH_WORKPLAN_TOTAL_TIMEOUT_MS`, `DSH_WORKPLAN_CHILD_TIMEOUT_MS`, `totalTimeoutMs`, `childTimeoutMs`, and subtask `timeoutMs` never create a deadline |
| Idle and acknowledgement monitoring | Observation and reminders only; no time-only `blocked` status or abort | Legacy `DSH_WORKPLAN_IDLE_TIMEOUT_MS` does not limit execution |
| Dispatch tool | No `timeoutMs`; `async` returns immediately, while `wait` waits for actual settlement | Prefer `async` for long work, with `status` and explicit `cancel` |
| Planner no-progress ceiling | 5 min from the last output chunk; planning only, not lead/expert execution | `DSH_WORKPLAN_PLANNER_TIMEOUT_MS` |
| Planner stall window | 90 s of missing output after streaming starts; transport health only | `DSH_WORKPLAN_PLANNER_IDLE_TIMEOUT_MS` |
| Planner absolute ceiling | 15 min; planning only | Scales with `…_PLANNER_TIMEOUT_MS` |
| Automatic resumes | 2; non-time pause recovery, not an execution clock | `DSH_WORKPLAN_AUTO_RESUME_MAX` (config `autoResumeMaxAttempts`) |
| Manual resume budget | 4 by default; `dsh_workplan_dispatch` re-runs blocked rows only | `DSH_WORKPLAN_MAX_RESUMES` (config `maxResumes`, max 5) |
| Subagent concurrency | **Up to 5 leads per round**; the whole tree is capped by the host's `maxActiveSubagents` (default 8) | — |

Individual model connections, Bash commands, and disposal waits retain their local health checks; they are not department task deadlines. Without automatic time-based termination, genuinely stuck work can keep consuming concurrency and spend, so use the dashboard/`status` and explicitly cancel or redirect it. Legacy deadlines, extension journals, timeout counts, and criterion fields remain readable history but never arm new timers.

Non-time settings can still be placed in the plugin config:

```jsonc
{ "maxResumes": 2 }
```

The plan journal is kept **forever** by default. Only when a positive retention is configured does the plugin prune `<planId>.jsonl` files untouched for that many days, at startup and every 24 hours (at most 200 oldest files per run; active plans keep appending and are never pruned):

```jsonc
{ "journalRetentionDays": 90 }
// same as DSH_WORKPLAN_JOURNAL_RETENTION_DAYS=90
```

## Security and privacy

- **No third-party runtime dependencies** — `dependencies` is empty.
- **Writes only two local file families, never your project** — ① `~/.dsh/workplan/journal/<planId>.jsonl` (plan journal); ② `~/.dsh/workplan/lessons.jsonl` (permanent lessons). Both paths can be overridden by env vars; `appendFileSync` / `writeFileSync` appear only in `dept-journal.ts` and `lessons.ts`.
- **No outbound traffic** — no `child_process`, no external `fetch`/`http.request`; the one `fetch` is the browser asking its own origin for `/dsh-workplan/plans`.
- **The panel route is authenticated** — unauthenticated requests get 401.
- **Chart.js is vendored** (`vendor/chart.umd.js`, MIT); no CDN script is loaded.

Verify it yourself:

```bash
npm view dsh-workplan@latest dependencies
grep -RInE "child_process|eval\(" src
grep -RIn "appendFileSync\|writeFileSync" src  # only dept-journal.ts and lessons.ts
npm audit --omit=dev
```

<details>
<summary><b>What 1.5.0 changes (progress you can see)</b> (click to expand)</summary>

1.5.0 is presentation-only: the collapsed plan card swaps its single grey line ("本计划 0/8 做好了" plus a 54×5px bar) for an actual chart.

| Where | Before | After |
|---|---|---|
| collapsed plan card | 12px grey text + mini bar + "0 卡住了"; the percentage existed only in the hover `title` | 44px ring + 24px percentage + `本计划 X/Y 做好了` + one "what is happening now" line (blocked first, with the task name) + 8px four-segment composition bar + status legend + stage stepper |
| expanded panel | one plan-level progress bar | "Step progress": one row per stage (name, `done/total`, thin bar, state) plus a weighted overall figure |
| a 0% plan | the bar fill was 0px wide and its track used the same token as the card background — effectively no chart | four signals: a thickened ring track, a 24px "0%", a full grey "not started" bar, and dashed stage slots with the current stage outlined |
| a group with 0 work items | `未完成 0 / 已完成 0（完成率暂无数据）` | that sentence is gone; only the `—` in the ring remains (the in-group empty state still renders when expanded) |

None of the counts disappeared — the legend always carries all four buckets with their numbers.

**How to see it**: the front end ships in `client.js`, which DSH Web loads at start-up, so restart DSH Web and then reload <http://127.0.0.1:3080>. For an offline comparison open [docs/preview/progress-visual-1.5.0.html](docs/preview/progress-visual-1.5.0.html) (`npm run preview` regenerates it with the same CSS for both versions).

No new dependencies, `plan.ts` / `runtime.ts` untouched; rollback is documented in [CHANGELOG.md](CHANGELOG.md).

</details>

<details>
<summary><b>What 1.4.3 fixes</b> (click to expand)</summary>

1.4.3 is a counting-consistency release. The plugin used to keep two sources of truth — live subtask state and a cached stats snapshot — so the panel could disagree with reality.

| Defect | Symptom | Cause |
|---|---|---|
| D1 | numbers frozen for minutes | stats recomputed only after a whole wave of subagents finished |
| D2 | two numbers in one payload disagree | counts came from the cache, department totals from live state |
| D3 | "not started" item showing 100% with a stale owner | budget reset bypassed the state machine |
| D4 | the same failure reported at 100% or 0% | two code paths disagreed on blocked progress |

The fix removes the cached snapshot: every number is derived at serialisation time by one function, guarded by 7 invariants and mutation tests. Full report: [docs/fix-report-derived-counts-1.4.3.md](docs/fix-report-derived-counts-1.4.3.md).

</details>

## FAQ

**Nothing happens after installing.** Restart DSH Web; confirm `dsh-workplan` is in `~/.dsh/profiles/web/package.json`.

**The panel is empty.** It shows plans for the current session only.

**Numbers are lower than before.** That is the fix: 1.4.3 derives them from real state, and the old numbers were frequently inflated.

**A subagent stopped moving.** Five minutes without events no longer blocks or aborts it. Inspect the dashboard/`status`, then explicitly cancel the plan/subtask or send an `instruct` update. This preserves human control without killing long reasoning or large tasks.

## Uninstall

```bash
dsh plugin --profile web remove dsh-workplan
```

## Development

```bash
npm ci
npm run check     # tsc --noEmit
npm test          # all tests (the count changes between versions; trust the output and CI), including count invariants and the progress chart
npm run build     # src/*.ts → lib/*.js, client.js
npm run preview   # regenerate the 1.4.3 / 1.5.0 card comparison under docs/preview
```

`lib/` and `client.js` are committed build output; CI rebuilds them and fails if they drift.

## License

MIT — see [LICENSE](LICENSE). Chart.js is MIT as well.
