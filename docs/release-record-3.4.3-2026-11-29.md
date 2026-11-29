# dsh-workplan 3.4.3 发布记录（2026-11-29）

## 版本与代码

| 项目 | 值 |
|---|---|
| 版本 | `3.4.3` |
| 发布提交 | `45827458c1512aa7470bc112e3971f24781ef14f`（`main`） |
| Git tag | `v3.4.3`（annotated，tag 对象 `d5a73e6d58082ea1f65a6d593ad024408f0dfa04`，指向同一提交） |
| 运行态构建指纹 | `13f994da56c92787`（`cat lib/host.js lib/runtime.js lib/plan.js lib/watchdog.js \| shasum -a 256 \| cut -c1-16`） |
| 发布分支 | `main` |
| 说明 | 手机与 MacBook 任务进度界面折叠交互及自适应排版升级版（详见 [CHANGELOG.md](../CHANGELOG.md) 与 [release-notes-3.4.3.md](./release-notes-3.4.3.md)） |

## 本地发布前验证（已完成）

- `npm run check`（`tsc -p tsconfig.json --noEmit`）与 `npm run build`：通过，0 错误。
- 针对性 UI / 合约测试（21 组）：`121 pass / 0 fail / 0 cancelled`。
- 完整测试套件 `npm test`：**1619 例，pass=1616 / fail=0 / cancelled=0 / todo=3**（`exit=0`，含新增 `tests/subtask-collapse.test.ts`）。
- 更改日期后复测：`tests/version-sync.test.js` + `tests/subtask-collapse.test.js`（6/6 通过）。
- 提交后可复现构建校验：`npm run build && git status --porcelain -- lib client.js` 输出为空（clean，`exit=0`）。

## 外部渠道发布状态（已完成并核验）

1. **官方 GitHub 仓库与 Release（`abbaababa/dsh-workplan`）**：
   - 分支 `main`（`4582745`）与 tag `v3.4.3` 已推送。
   - GitHub Actions 流水线：`release`（<https://github.com/abbaababa/dsh-workplan/actions/runs/46231473245>）全作业（`Build (22/26)`、`Test (22/26)`、`Release`）全部成功。
   - GitHub Release 页面：<https://github.com/abbaababa/dsh-workplan/releases/tag/v3.4.3>
   - 附带 Tarball 资产：`dsh-workplan-3.4.3.tgz`（2,235,713 字节，共 189 个文件，`sha256:b2ba959202bef1440dfc862686cb615cd40ea817c8713a7419c2bc3f13a330ba`），下载链接 <https://github.com/abbaababa/dsh-workplan/releases/download/v3.4.3/dsh-workplan-3.4.3.tgz> 实测返回 `HTTP 200`。
2. **npm 官方源（`dsh-workplan@3.4.3`）**：
   - 由 GitHub Actions `release.yml`（Run `46231473245`）以 `npm publish --provenance --access public` 发布，附带 SLSA provenance（Sigstore <https://search.sigstore.dev/?logIndex=4172418290>）。
   - `npm view dsh-workplan@latest version` → `3.4.3`
   - `dist.tarball` → `https://registry.npmjs.org/dsh-workplan/-/dsh-workplan-3.4.3.tgz`
   - `dist.shasum` → `d90183d6a33caa179087b9452e7f0d8759362298`
   - `dist.integrity` → `sha512-vG2rhm0mg9oF9xXoSFfzfHDWk/u3amYjaK+Ash7/AQZM4OPS0UvIw3EifnQT/AssKLK3K99Br6V8zTm+1cHfcw==`
3. **官方索引源与 DSH 插件市场（`awesome-dsh-plugin` / `dsh-plugin-catalog`）**：
   - 已向官方索引仓 `awesome-dsh-plugin/awesome-dsh-plugin` 提交 PR [#19754](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/19754)（仅修改 `data/plugins/abbaababa__dsh-workplan.yml` +3/-3 行：更新 `tarball:` 为 `v3.4.3` 资产链接，并在 `description.en` / `description.zh` 中精简补充 3.4.3 折叠与双端自适应排版能力；状态 `OPEN / MERGEABLE`）。
   - 当前已发布的 `dsh-plugin-catalog@latest` 版本为 `2026.1128.28846`，待上游自动校验合并 PR #19754 并触发目录同步后即可在 DSH 插件市场前端展示 `v3.4.3` 与更新后简介。
4. **本机 DSH 运行环境（`~/.dsh/profiles/web`）**：
   - 已核验 `/Users/open/.dsh/profiles/web/node_modules/dsh-workplan/package.json` 版本解析为 `3.4.3`。
