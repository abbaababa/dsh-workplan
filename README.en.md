# dsh-workplan 12.1.0

Universal Cognitive Exoskeleton plugin for **DeepSeek Harness `0.3.0-rc.1` / `0.3.0-rc.2`** (both versions locally verified; 79/79 automated tests pass):

- **Lossless Requirement Fusion + Understanding-First Clarification**: Captures `ask_user_question`, `answer_to_pending_question`, and chat follow-ups into one `RequirementLedger`; before full planning, judges by four criteria whether the user must be asked first. Asks only when needed; otherwise proceeds with documented assumptions.
- **Universal 5-Axis Factor Discovery + Cohesive Units**: Drivers, external variables, risks/counterexamples, evidence gaps, delivery quality; 3–8 cohesive steps; compute-to-code for numeric/structural checks.
- **Assertion-Level Semantic Final Review + Evidence Ledger**: Reads the full deliverable, extracts key assertions (numbers/facts/reasoning/conclusions) with source excerpts (including long tails), and records a tri-state: semantic audited / structure-only / unverified. Sub-steps may submit claims and evidence (source, time, fingerprint, method, status); status is adjudicated centrally and cross-source consistency is checked.
- **Plan Isolation + Safe Delivery Publish**: New plans work in a per-plan workspace by default; finished deliverables are published back with no silent overwrite (conflicts are reported). Legacy plans migrate with new features explicitly disabled to preserve old behavior; backup/rollback/idempotency supported.
- **Dual Budget Gates (tokens + USD hard cap)**: 800k token default and US$2.00 per-complex-task USD default (`usdLimitPerTask`). Pre-checks before dispatch/repair/warm-resume/final review reserve worst-case cost; warn at 80%, pause at limit; unknown prices use a conservative upper bound marked `estimated`; over-budget runs are never auto-marked "done".
- **User Model First + Authorized Model Switching**: User-selected model and effort ceiling are preserved; subtasks choose effort within the ceiling with reasons; free-tier 429 backup switching is off by default (`allowFreeBackupSwitch=false`: the free sidekick adds no cost unless enabled); once authorized it switches with before/after models and authorization source logged; sidekick role routing is off by default; cross-family audit is not implemented.
- **Stable Prefix + Reference Context**: Static discipline first; long requirements are written to `requirements.md` in the plan workspace and referenced by fingerprint/path/index; short requirements stay inline.
- **Reader-Friendly Dashboard**: Shows model, effort ceiling, main/critic effort, per-step effort and reasons, token/USD budgets, final-review tri-state and summary; misleading copy removed.

See README.md (Chinese) for settings defaults, commands, and honest limitations.
