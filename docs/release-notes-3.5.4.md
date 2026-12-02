# dsh-workplan v3.5.4 (2026-12-02)

## Highlights / 本版亮点

- **Weak-Model Test-Time Boost & Inference Scaling Engine (`src/test-time-boost.ts`)**:
  - **Verifier-Coupled +1 Effort Escalation (`escalateEffortOnVerifierFailure`)**: Zero extra cost on clean first passes; automatically steps up +1 family effort rung only when a deterministic verifier actually rejects a planner or subtask output (`balanced` default ON; honors `ultra-lean` / `full` locks & `DSH_WORKPLAN_VERIFIER_ESCALATION`).
  - **Programmatic Plan Scorer & KV-Cached Best-of-2 Monotonic Selection (`scorePlanVerifiability` / `selectBetterPlanCandidate`)**: Deterministic 0–100 verifiability audit across acceptance concreteness, artifact/method clarity, causal cleanliness, anchor alignment, and weak-model atomicity; triggers bounded Candidate-2 KV-cached refinement for weak/small models (`<65` score, avoiding double calls with Triplet patches) and keeps strictly higher-scoring plans only.
  - **On-Policy Correction & Disk Artifact Self-Repair (`ARTIFACT_INVALID` / `buildOnPolicyCorrectionDirective`)**: Detects stub-only drafts and truncated HTML before failing dead; grants 1 bounded in-place repair pass with pinpointed diagnostics and distills verifier-grounded corrective retrospectives into lessons.
  - **Dynamic-Tail RAT Micro-Protocol & Session-Local In-Context TTRL**: Injects concise Read→Edit→Verify→Cite guidance + concrete file/command probes for weak models and live session failure guardrails strictly in `buildChildPrompt`'s dynamic tail (100% byte-identical static KV prefix & Node-0 anchor); `dsh_workplan_verify` adds non-breaking `verifierHints` and `artifactAudit`.
- **Concise ≤ 169-Char Bilingual Summaries**: Updated `package.json`, `locale/zh.json`, `locale/en.json`, GitHub repo description, and `awesome-dsh-plugin` catalog entry.

## Verification

- `tsc --noEmit` & `dist/` + `lib/` + `client.js` clean build (`0` errors)
- Full suite (`node scripts/run-tests.mjs`): all tests passing (`0` failures, `0` cancelled)
