# Aide 开发约定

先读 docs/Aide-Spec.md、docs/Aide-Spec-Sharpened.md 与目标票，按 docs/Aide-Tickets.md 检查依赖。保持 OpenDot 只读。使用技能前遵循 ~/.codex/rules/skill-usage-must-report-first.mdc。禁止 Git 暂存、提交和推送。

以已确认的 Web 行为为第一测试入口，精确故障用应用命令与查询，依赖规则用工程 CLI。每次先复现一个失败，再实现最小行为，运行 npm run verify。实验使用独立临时目录和脱敏材料。禁止在仓库记录个人原文、令牌或未经授权的真实调用。

apps/server/src/modules 下各领域通过 index.ts 公开能力。路由集中在 routes，只调用应用接口。Pi 限于 adapters/pi，Web 和服务只共享 packages/contracts 的 Zod 契约。检查静态依赖之外，还须审查注入的写入能力和运行时导入。

重要变更同次更新 docs/Decisions.md 和对应中文 ADR。先写推翻条件再实验。保留失败样本、版本与替代链，完成时更新票和复跑证据。未验证的判断不得写成面试成绩。
