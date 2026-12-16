# AGENTS.md

两个插件通过 Cordis 扩展 dsh。通用插件应能独立于具体业务预设安装和运行。

- `packages/session-revision/` 负责 SQLite 持久化、同 ID 恢复和 Web 历史同步。外部状态通过 `participants.js` 接入。涉及 dsh 客户端内部接口的适配集中在 `client.js`。
- `packages/swipe/` 负责历史编辑、整轮重新生成和候选切换。切换已有候选时不得重跑模型或工具，后续请求只能看到选中的历史。

## 按改动选择检查

- `pnpm test` 运行持久化测试。默认使用已构建的 `~/deepseek-harness`，可用 `DSH_CHECKOUT` 指定其他路径。
- 改动 Web 交互或历史同步时，使用隔离的 `DSH_HOME` 在浏览器中检查相关操作和刷新后的会话状态。
- 只为长期决策编写 [Agent Notes](.agents/notes/README.md)。改动笔记或验证脚本后运行 `npm run verify`。归档和推送前分别参照[归档流程](.agents/skills/archive-agent-notes/SKILL.md)和[检查指南](.agents/skills/pre-push-checks/SKILL.md)。
