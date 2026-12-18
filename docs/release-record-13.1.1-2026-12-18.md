# dsh-workplan 13.1.1 发布记录（2026-12-18）

## 身份

- tag：`v13.1.1`
- tag commit：`6e8ff3ae42255da72727fbeb54880bfbea883abb`
- 功能修复 commit：`f0c86da`
- GitHub Release：https://github.com/abbaababa/dsh-workplan/releases/tag/v13.1.1
- Release 资产：`dsh-workplan-13.1.1.tgz`（540,657 字节）
- Release 工作流：https://github.com/abbaababa/dsh-workplan/actions/runs/50239621453 （success）

## npm 官方索引源

- 版本：`13.1.1`，`dist-tags.latest = 13.1.1`
- shasum：`973283aa5d5700f18b9497ddbb31139c008c1a76`
- integrity：`sha512-t80PwFGghSD4NAmPnUDdPcj77XItTb0F+zV9dbKQUTyqM2AEh6BOu5NbCCyEJTRcfDx61fb482qBQIPEpRJIuQ==`
- tarball：https://registry.npmjs.org/dsh-workplan/-/dsh-workplan-13.1.1.tgz
- 发布方式：GitHub Actions release.yml，`npm publish --provenance --access public`

## 验证

- 本地 / CI：`npm run verify` 208/208 通过，0 失败、0 跳过；类型检查、构建、真实 DSH 激活测试与 npm 打包均通过。
- GitHub Release：非草稿、非预发布，资产下载校验 HTTP 200。
- npm：`npm view dsh-workplan@latest version` 返回 13.1.1，`npm view dsh-workplan@13.1.1 version dist.tarball` 可读。

## 插件市场 / 目录

- 市场索引：https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json
- 提交上游的资料更新 PR：https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/24106 （OPEN，check 由上游运行中）
- 已在该 PR 留言，请维护者合并后触发 `build-site` 的 `workflow_dispatch`（`probe_all: true`）。
- 截至本记录写入时，目录包 `dsh-plugin-catalog@latest` 为 `2026.1217.36412`，其中 dsh-workplan 仍展示缓存的 `11.5.0`；上游定时全量探针运行 `50209568129` 仍在进行中。目录更新与合并由上游权限和调度决定，本仓库无法直接发布。
