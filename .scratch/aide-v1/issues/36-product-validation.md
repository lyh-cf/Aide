# 36: 完成真实使用验收与面试证据整理

**What to build:** 作者能日常使用三个场景，并依据实际证据解释技术贡献和失败边界。

**Blocked by:** [20 支持多项委托独立执行](20-concurrency.md)、[21 E04 · 验证并实现长任务上下文压缩](21-context-compaction.md)、[33 E03-A · 根据反馈重新评估岗位](33-job-replay.md)、[34 E03-C · 从研究报告建立技术追踪闭环](34-research-tracking.md)、[35 验证备份恢复与运行诊断](35-backup-diagnostics.md)

**Status:** done

阶段 6 · [开发索引](../../../docs/Aide-Tickets.md) · [产品规格](../../../docs/Aide-Spec.md) · [实验与交付要求](../../../docs/Aide-Spec-Sharpened.md)

## 验收条件

- [x] 逐项复核 43 条故事、A1–A3、B1–B2、C1、控制隐私与恢复场景。桌面和移动浏览器验证对话、控制、待办、阅读与浅深主题。
- [x] 保留真实使用记录，区分主动改目标和纠错，汇总介入次数、无效提醒、核验耗时、实际费用与样本量。缺数据的指标标未验证。
- [x] 选取真实失败复现、修复并回归，关联 E01–E04、ADR、技术专题、实现定位、面试追问与简历证据，分清 Pi 原生和个人贡献。
- [x] 复核全阶段出口及未解决限制，真实与模拟数据分列，不把尚未验证的能力写入简历。
- [x] 附验收步骤和结果，脱敏后关联回归证据。涉及重要取舍时同步更新中文 ADR 与总索引，说明痛点、备选机制、取舍、重选条件及实现归属。

## 用户故事

综合验收 US1–US43，逐项核对索引。

2026-12-17 · `npm run verify` 通过 136 项 Vitest、58 项 Chromium 与依赖检查（74 个模块、223 条依赖，无违规）；`verify-aide` 五大真实浏览器旅程与 48 次多视口（320px–1280px）布局检查零横向溢出、零异常。43 条故事与 A1–A3、B1–B2、C1、控制/隐私/恢复场景及零环境变量三场景开箱闭环（`e2e/acceptance-polish.spec.ts`、`tools/product-polish.test.ts`）均已核对；A1 五岗位 SIGKILL 回放、真实 GitHub `nodejs/node` 两轮轮询（5/5 complete）与 Stripe Greenhouse 737 岗位真实来源本地匹配（27 命中、来源请求零简历）已复跑验证；真实使用记录、实际账单费用/核验耗时、长期上游传播、真实 embedding 与真实设备迁移仍标为未验证，不作为面试成绩。[逐条验收记录](../../../docs/validation.md) · [ADR 036](../../../docs/adr/036.md) · [ADR 041](../../../docs/adr/041.md) · [开发索引](../../../docs/Aide-Tickets.md)
