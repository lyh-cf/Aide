# Aide 开发约定

先读 [docs/Aide-Spec.md](docs/Aide-Spec.md)（通用私人助手产品交互与 Schema v4 常驻内核规格书）、[docs/Aide-Roadmap.md](docs/Aide-Roadmap.md)（清淤与演进路线图）以及总纲决策 [docs/adr/165.md](docs/adr/165.md)、[docs/adr/186.md](docs/adr/186.md)、总对账 [docs/adr/192.md](docs/adr/192.md)、长期记忆与检索/压缩深化 [docs/adr/193.md](docs/adr/193.md)–[docs/adr/197.md](docs/adr/197.md) 与 Schema v4 内核收敛 [docs/adr/198.md](docs/adr/198.md)；早期 v1 三场景文档已归档至 `docs/archive/v1/`，严禁重新引入非 LLM 硬编码特判、防御式填表交互、已退役正则护栏（含旧污点正则与浏览器写操作正则）/旧队列（`reply_json`/`deliverInboxReply` 等，受 `tools/check-architecture.mjs` 禁单保护）、外部 Webhook 入站或沙盒代理凭据注入。保持 OpenDot、Hermes、OpenClaw 参考仓库只读。使用技能前遵循 `~/.codex/rules/skill-usage-must-report-first.mdc`。未经用户明确指示，禁止 Git 暂存、提交和推送；获准提交时，Commit 注释必须使用中文并按改动性质区分前缀：`feat: `（新功能）、`optimize: `（体验、性能或工程配置优化）、`refactor: `（架构或代码重构）、`fix: `（缺陷修复）（纯测试评测可用 `test: `），首行写清核心意图，正文空一行后以 `- ` 分条列出具体变更。

以真实用户视角（Web 端与飞书/Telegram 双向通道）的端到端直觉闭环为第一验收标准，精确故障用应用命令与查询，依赖规则用工程 CLI。每次先复现问题或建立可测基线，再实现最小闭环行为，运行 `npm run verify`。实验使用独立临时目录和脱敏材料。禁止在仓库记录个人原文、令牌或未经授权的真实调用。

`apps/server/src/modules` 下各领域通过 `index.ts` 公开能力。路由集中在 `routes`，只调用应用接口。底层模型循环适配限于 `adapters/pi`，Web 和服务只共享 `packages/contracts` 的 Zod 契约。检查静态依赖之外，还须审查注入的写入能力、沙盒挂载边界（严禁挂载 `$HOME` 或 `*.secret`）与外部不可信内容污点隔离（`origin = 'external_untrusted'`）。

重要架构变更同次更新 [docs/Decisions.md](docs/Decisions.md) 和对应中文 ADR。先写推翻条件再实验，保留失败样本、版本与替代链。未验证的判断不得写成既成结论。
