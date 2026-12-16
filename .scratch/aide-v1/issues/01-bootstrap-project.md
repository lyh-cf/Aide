# 01: 建立可运行的独立 Aide 工程

**What to build:** 维护者从干净环境启动单用户服务，打开 Web 即可看到真实服务状态。

**Blocked by:** None (can start immediately)

**Status:** done

阶段 0 · [开发索引](../../../docs/Aide-Tickets.md) · [产品规格](../../../docs/Aide-Spec.md) · [实验与交付要求](../../../docs/Aide-Spec-Sharpened.md)

## 验收条件

- [x] 独立 Node.js、TypeScript Strict、npm Workspaces 工程能安装、构建、运行、测试，不引入 OpenDot 代码或数据。
- [x] React 页面通过 Hono 查询状态，边界校验响应。停止服务后页面明确显示连接失败，恢复后能重新查询。
- [x] 默认仅监听回环地址。自动检查模块越界、循环依赖、路由直接写库与 Pi 类型泄漏，用违规样例验证检查有效。
- [x] 记录复跑命令，用浏览器冒烟测试验证启动与断线。
- [x] 附验收步骤和结果，脱敏后关联回归证据。涉及重要取舍时同步更新中文 ADR 与总索引，说明痛点、备选机制、取舍、重选条件及实现归属。

## 用户故事

工程前置任务，依据规格中的工程与测试决策验收。

2026-12-16 · [验收与复跑](../../../docs/experiments/00.md) · [决策记录](../../../docs/Decisions.md)
