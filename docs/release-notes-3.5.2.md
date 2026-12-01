说一句话，它自动拆成小任务、派给多个 AI 分头做完，逐项验收并留下证据，随时回看。

Say one sentence: it splits the work into small tasks, gives them to several AIs, checks every result and keeps the evidence so you can review anytime.

---

## 这一版修好了什么（3.5.2）

- **你选的推理档不再被偷偷降级**：以前在界面里选了「最强档」，实际跑起来会被悄悄换成「最低档」，白花钱又不准。现在无论用哪个大模型，规划都严格按你选的档执行。
- **两层子任务各按自己的难度选档**：部门负责人和专家子任务不再继承你的档位，简单活干得快、复杂活想得深。
- **档位表补全**：常用的四档全部可用，不再出现「想选高档却没有这个档」。

## 怎么装（一分钟）

```
dsh plugin --profile web add dsh-workplan@3.5.2
```

装好后在 DSH 里正常提需求即可，不需要额外配置。

## 三个入口

- GitHub 发行版：https://github.com/abbaababa/dsh-workplan/releases/tag/v3.5.2
- npm 索引源：https://www.npmjs.com/package/dsh-workplan/v/3.5.2
- 插件目录（索引源仓库）：https://github.com/awesome-dsh-plugin/awesome-dsh-plugin

## 完整性

本版 zip 包由仓库 CI 从 tag `v3.5.2` 的源码构建并测试后产出，附带 npm 构建来源证明（provenance），可复查。
