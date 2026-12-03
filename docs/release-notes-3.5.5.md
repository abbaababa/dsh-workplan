# dsh-workplan v3.5.5 (2026-12-03)

## Highlights / 本版亮点

- **Full OpenRouter `:free` & `openrouter/free` Adaptation (`src/openrouter-free.ts`, `src/host.ts`, `src/runtime.ts`)**:
  - Expanded model recognition across `:free` & `openrouter/free` (including `gemma-4` system-role folding, `lfm-3-1.7b` lightweight/no-tools handling, and flagship `nemotron-3-ultra-550b` / `nemotron-3.5-super-vl` classification), automatic serial subtask execution (`concurrency = 1`), and automatic `noToolsDirect` tool-surface hiding when a model lacks function calling.
  - Process-wide read-only `llm/stream` guard (`observeOpenRouterFreeStream`): enforces atomic RPM pacing & shared 429 cooldown across BOTH root planning and multi-turn child tool loops without ever mutating deep-frozen DSH `options` (0 overhead synchronous passthrough for non-free models) and learns `noSystemRole` / `noReasoningEffort` / `noToolCalling` quirks live.
  - Lightweight top-level ~200-token incremental plan patching (`extractTopLevelPatchKeys` / `mergeTopLevelPlanPatch`) and `extractJsonWithMeta` truncation detection.
- **Complexity × Output-Window Adaptive Planning & Evidence Crash Fix (`src/openrouter-free.ts`, `src/test-time-boost.ts`, `src/plan.ts`)**:
  - `buildCompactFreePlannerSystemPrompt` scales by task complexity and model output limit: unlocks 2–4 stages & 3–6 atomic subtasks (with dedicated verification/synthesis stage) for complex `heavy` tasks on large-output models while staying ultra-compact (`<=60`-char fields) on 4K-output routers; preserves 1 KV-cached refinement pass (Triplet or Best-of-2) on `heavy` complex tasks.
  - Added string-aware `extractBalancedJsonObjects` + lossless `normalizeEvidencePayload` in `src/plan.ts`, eliminating trailing-commentary / extra-brace JSON crashes while preserving strict anti-hollow and artifact quality gates.
- **Extreme Token Economy (`src/caps.ts`, `src/plan.ts`, `src/runtime.ts`)**:
  - Added `compactDirectPrompt` mode (`compactDirectChildPromptEnabled`, default ON in `balanced` / `ultra-lean` & OpenRouter free): reduces direct single-session child prompts by **54.9%** (`5,243 -> 2,363` chars measured) and compact free planner system prompts by **51.4%–52.3%**, while maintaining **100% byte-identical cross-sibling KV prefix invariance**.

## Verification

- `tsc --noEmit` & `dist/` + `lib/` + `client.js` clean build (`0` errors)
- Full suite (`node scripts/run-tests.mjs`): **`1659 tests, 1656 pass, 0 fail, 0 cancelled, 3 pre-existing todo, exit 0`**
