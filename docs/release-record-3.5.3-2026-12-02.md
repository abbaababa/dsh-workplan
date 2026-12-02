# Release Record: dsh-workplan v3.5.3 (2026-12-02)

## 1. Git & Build Identity
- **Version**: `3.5.3` (`package.json`, `package-lock.json`, `src/host.ts` `PLUGIN_VERSION`, `CHANGELOG.md`, `README*`, `tests/fixtures/tool-surface.json` 全量同步)
- **Release Commit**: `875c65d36b666305a7420a7db37179cb2bda96c9`
- **Git Tag**: `v3.5.3`
- **Typecheck & Build**: `tsc --noEmit` 0 errors; `tsc` + `lib/*.js` + `client.js` reproducible
- **Full Test Suite (`node scripts/run-tests.mjs`)**: `1646` tests — `pass=1643`, `fail=0`, `cancelled=0`, `todo=3` (`exit=0`)

## 2. Official GitHub Channel
- **Repository**: <https://github.com/abbaababa/dsh-workplan> (repo description updated to v3.5.3 summary)
- **Actions Release Run**: <https://github.com/abbaababa/dsh-workplan/actions/runs/46785698909> (`Build 22/26` + `Test 22/26` + `Release` all green)
- **GitHub Release**: <https://github.com/abbaababa/dsh-workplan/releases/tag/v3.5.3>
- **Release Tarball Asset**: <https://github.com/abbaababa/dsh-workplan/releases/download/v3.5.3/dsh-workplan-3.5.3.tgz>
  - Size: `2,465,709` bytes
  - SHA-256: `7f31c33ef65018def1670256d40be27f25543aca80dde5a3ae0626c36de39754`
  - HTTP check: `200`

## 3. Official npm Channel
- **Package**: `dsh-workplan@3.5.3` (`dist-tags.latest = 3.5.3`)
- **npm Tarball**: `https://registry.npmjs.org/dsh-workplan/-/dsh-workplan-3.5.3.tgz`
- **npm Shasum**: `14d2272e937c65ff9a731da11f5d623eb128722f`
- **Integrity**: `sha512-IsUeRnbpwhooHNAQ1Tq851kWYM8rtI7Ch/kWCbZT+Cht3o3/pOzHfnBEsg5gRbyISNb94d9+xkKEpMOIPXPSGQ==`
- **SLSA Provenance Transparency Log**: `https://search.sigstore.dev/?logIndex=4204863214`

## 4. Live Execution Screenshots (User Uploaded)
- `screenshots.json` (repo root manifest for `awesome-dsh-plugin` storefront crawler)
- Overview dashboard: `docs/screenshots/task-progress-overview.png` (`https://raw.githubusercontent.com/abbaababa/dsh-workplan/main/docs/screenshots/task-progress-overview.png`, HTTP 200)
- Progress cards: `docs/screenshots/task-progress-cards.png` (`https://raw.githubusercontent.com/abbaababa/dsh-workplan/main/docs/screenshots/task-progress-cards.png`, HTTP 200)

## 5. Official Index Source (`awesome-dsh-plugin`) & DSH Plugin Market (`dsh-plugin-catalog`)
- **Catalog Update PR**: <https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/20390> (`OPEN`, `MERGEABLE`)
  - Updates `data/plugins/abbaababa__dsh-workplan.yml` tarball to `v3.5.3` and refreshes bilingual plain-language `en`/`zh` descriptions.
- **Current `dsh-plugin-catalog@latest` at release time**: `2026.1201.30268` (upstream auto-rebuilds market index after PR merge & polling).
