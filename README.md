# dsh-plugins

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供两个会话插件，适用于 dsh `^0.4.0-alpha.2`。

- **Session Revision** 在同一会话 ID 下保存和恢复不同版本的对话。其他插件可以注册需要同步恢复的状态，也可以登记提示来源，使这些来源注入的消息随整轮对话一起保存并可重放。
- **Swipe** 依赖 Session Revision。在 Web 中可以重新生成最新一轮、切换候选回复，或编辑任意历史用户消息并从该轮重新生成。最新记录来自已登记的提示来源时，最新的人类回复仍可重新生成或切换候选，操作前会确认将丢弃其后的内容。

## 安装

Session Revision 会将当前 profile 的会话存储切换到 `$DSH_HOME/data/session-revision/` 下的 SQLite 数据库。原有 JSONL 文件会保留，旧会话不会自动迁移。可以归档会话，暂不支持永久删除。

在仓库根目录运行以下命令，然后重启 dsh Web。

```sh
dsh plugin --profile web add link:./packages/session-revision link:./packages/swipe
```

重新生成会再次执行整轮对话，可能重新调用工具。切换已有候选不会请求模型或重跑工具。编辑历史消息会从当前对话中移除后续内容，已发出的网络请求等外部操作无法撤销。

## 许可证

本仓库采用 [MIT + NO CLAUDE License 1.0](LICENSE)（SPDX：`LicenseRef-MITNC-1.0`），授予除 Anthropic, PBC 及其关联方之外的任何人 MIT 式权利，并保留针对其的文本与数据挖掘权利。该许可证属于 source-available，并非 OSI 认可的开源许可证。
