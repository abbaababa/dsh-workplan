# dsh-workplan 13.1.0

阶段明细默认折叠：每个阶段可点开、记住选择，当前阶段醒目高亮。

Collapsible stage details: collapsed by default, remembered, current stage highlighted.

## 改动 / Changes

- 「分阶段子任务明细」中的每个阶段默认折叠，只显示标题、完成徽章和一行摘要（含迷你进度条）。
- 点标题或摘要行平滑展开 / 收起；提供「全部展开 / 全部收起」。
- 您亲手展开过的阶段会被记住；其余阶段始终默认折叠。
- 正在运行的阶段醒目高亮，不自动展开。
- 支持键盘操作，遵循系统“减少动态效果”设置。

Each stage in the staged sub-task card is collapsed by default, showing its title, completion badge and a one-line summary with a mini progress bar. Click to expand or collapse smoothly, with "Expand all / Collapse all". Stages you expanded yourself are remembered. The running stage is highlighted without auto-expanding. Keyboard access and reduced-motion are supported.

## 验证 / Verification

`npm run check`、`npm test`（203/203）、`npm run build` 通过。动画观感未做真实页面目视验收。
