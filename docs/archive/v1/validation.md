# Aide 首版验收记录

2026-12-17 · [开发索引](Aide-Tickets.md) · [决策索引](Decisions.md) · [ADR 036](adr/036.md) · [ADR 037](adr/037.md) · [ADR 038](adr/038.md) · [ADR 040](adr/040.md) · [ADR 041](adr/041.md)

2026-12-17 最终门禁：`npm run verify` 通过 136 项 Vitest、58 项 Chromium、依赖检查 74 个模块 / 223 条依赖且 0 违规；`verify-aide` 五大旅程与 48 次视口布局检查（320px–1280px）零横向溢出、零页面异常。

## 场景与自动化证据

| 场景 | 证据 | 结果 |
|---|---|---|
| A1 五岗位中断 | `tools/jobs-replay.test.ts`、`docs/experiments/33-results.json` | 分析 2 个后 SIGKILL；重启补齐 3 个；5 匹配；3 通知仅投递一次 |
| A2 来源异常 | `tools/observations.test.ts`、`e2e/continuous.spec.ts` | 部分/失败保留旧基准，不误下线，其他来源继续，重复 ID 去重，标点不产生更新并显示未变/无法核实区间 |
| A3 用户变化 | `tools/jobs.test.ts`、`tools/jobs-replay.test.ts` | 单项反馈不扩散；简历/城市变化重评并保留历史理由 |
| B1 跨进程研究 | `tools/recovery.test.ts`、`e2e/research.spec.ts` | 关闭网页后继续、重启恢复、预算不重置，旧结果不能覆盖 |
| B2 报告返工 | `tools/rework.test.ts`、`e2e/research.spec.ts` | 追问不建版本，返工保留原版并核对 v1/v2 |
| C1 报告追踪 | `e2e/continuous.spec.ts`、`docs/experiments/34-results.json` | 无关更新安静，重要更新通知旧结论/新证据，继续研究创建草稿；真实 GitHub 两轮覆盖 5/5、重复 0 |
| 真实招聘来源 | `docs/experiments/32-results.json`、`npm run bench:jobs-real` | Stripe Greenhouse 737/737 带链接岗位 complete（1154ms）；脱敏简历本地匹配 27 个、710 个不匹配（313ms）；来源请求不含简历 |
| 全项目 empirical fuzz | `docs/adr/037.md`、`experiments/empirical/real-model-smoke.ts`、各组回归 | 四个隔离子 Agent 从登录页用真实浏览器与真实 DeepSeek 模型做模糊测试；修复 20 余项状态、外键、授权、安全与体验缺陷；真实源码研究验收 complete（4 条引用、5 次调用、版本下载摘要一致） |
| 产品形态重构与 `verify-aide` 模糊测试 | `docs/adr/038.md`、`.agents/skills/verify-aide/`、`e2e/product-ux.spec.ts` | 双栏工作台、顶栏消息抽屉与手动外观切换；网页可配置模型服务地址（同地址复用密钥、跨地址隔离密钥与资料接收方、拦截 IPv6 映射元数据地址）；保存反馈视口内坐标断言（`y=355px` 对比修复前 `y=2834px`）；`verify-aide` 五大旅程与 142 项对抗模糊测试 0 异常、360–1440px 零横向溢出 |
| 三场景零环境变量闭环与胶囊工作台打磨 | `docs/adr/041.md`、`tools/product-polish.test.ts`、`e2e/acceptance-polish.spec.ts` | 网页配置 `callMaxUsd`、浏览器整目录只读快照上传、流式 `finish_reason`/`usage` 尾块兼容、`grep_sources` 跨文件检索、报告原生 Markdown 渲染与 ±2 行高亮核验、胶囊式 Agent Composer（消除裸露复选框）、晨间三问简报卡、报告内一键建立场景 C 追踪、公开源 URL 归一与自然语言历史决定自动回查 |

## 界面与主题

| 矩阵 | 测试 |
|---|---|
| 桌面浅色：对话、委托控制、待办、报告阅读与返工 | 全量 58 项 Chromium（默认浅色桌面，含 `e2e/acceptance-polish.spec.ts`、`e2e/product-ux.spec.ts`） |
| 移动深色：报告阅读、下载、委托控制与验收 | `e2e/research.spec.ts`（390px、dark） |
| 移动深色/浅色：对话、历史、待决定、取消/删除、设置 | `e2e/responsive.spec.ts`（390px，主题切换，无横向溢出） |

## 真实模型 empirical 终检

| 检查 | 结果 |
|---|---|
| 首次建号页、真实模型配置、退出后错误/正确登录 | 通过；模型 `DeepSeek-V4.1-Flash`，`https://pre-tokens.hellobike.cn/v1`；密钥表单清空，服务日志和仓库无密钥 |
| 真实短对话 | 通过；从登录页重新登录后返回 `EMPIRICAL_OK` |
| 真实后台源码研究 `sample@1` | 通过；验收 `complete`、4 条可核验引用、1 个版本、5 次模型请求；直接下载该版本报告的 SHA-256 与登记摘要一致 |
| 真实模型限制 | 调用成本由供应商实际账单决定，本项目只记录保守估算上界；这些是开发者实证样本，不是真实用户使用指标 |

## 真实使用指标

| 指标 | 样本量 | 状态 | 说明 |
|---|---:|---|---|
| 真实用户介入次数（主动改目标 vs 纠错） | 0 | 未验证 | 无外部真实使用记录；不以自动化操作次数代替 |
| 无效提醒 | 0 个真实用户样本 | 未验证（模拟 0 重复） | 模拟与真实 GitHub 轮询无重复，不能证明真实用户价值 |
| 人工核验耗时 | 0 | 未验证 | 未让真实用户计时 |
| 实际模型费用 | 开发者实测，0 个真实用户样本 | 未验证（真实账单未知） | 已做小规模真实模型验证、对话与研究；供应商账单未取得，不能当作真实用户成本 |
| 真实招聘/发布上游长期覆盖 | 0 个长期样本 | 未验证 | 仅完成两次公开 GitHub 轮询；长期传播延迟未知 |

## 43 条用户故事逐项复核

| # | 用户故事 | 实现票 | 回归证据 |
|---:|---|---|---|
| 1 | 作为自托管用户，我希望初始化个人账户并验证自己的模型服务，以便不必先配置所有资料就能开始工作。 | [07](../.scratch/aide-v1/issues/07-assistant-setup.md) | e2e/status.spec.ts |
| 2 | 作为用户，我希望设置助手名称、头像和对我的称呼，以便长期面对同一位助手。 | [07](../.scratch/aide-v1/issues/07-assistant-setup.md) | e2e/status.spec.ts |
| 3 | 作为用户，我希望直接提出普通问题，以便无需为一次问答建立委托。 | [08](../.scratch/aide-v1/issues/08-conversation.md) | e2e/chat.spec.ts |
| 4 | 作为用户，我希望通过“以后帮我关注它”把对话转成委托，以便沿用已经说清的背景。 | [09](../.scratch/aide-v1/issues/09-agreement.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) | e2e/agreement.spec.ts；tools/scheduler.test.ts；tools/jobs.test.ts · e2e/continuous.spec.ts · docs/experiments/34-results.json |
| 5 | 作为用户，我希望助手讲清能覆盖的来源、成本与限制，以便决定是否启动高成本或长期工作。 | [06](../.scratch/aide-v1/issues/06-source-coverage.md)、[09](../.scratch/aide-v1/issues/09-agreement.md)、[18](../.scratch/aide-v1/issues/18-budgets.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md) | experiments/sources/coverage.test.ts；e2e/agreement.spec.ts；tools/research.test.ts；tools/scheduler.test.ts |
| 6 | 作为用户，我希望查看和修改目标、约束、预算、交付物及终止条件，以便双方对完成标准有共同理解。 | [09](../.scratch/aide-v1/issues/09-agreement.md)、[16](../.scratch/aide-v1/issues/16-revisions.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md) | e2e/agreement.spec.ts；tools/scheduler.test.ts |
| 7 | 作为用户，我希望引用一条消息、一项委托或一份报告，以便多项工作并行时仍能准确指代。 | [09](../.scratch/aide-v1/issues/09-agreement.md)、[22](../.scratch/aide-v1/issues/22-report-rework.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) | e2e/agreement.spec.ts；tools/rework.test.ts · e2e/research.spec.ts；tools/history.test.ts · e2e/history.spec.ts；tools/jobs.test.ts · e2e/continuous.spec.ts · docs/experiments/34-results.json |
| 8 | 作为用户，我希望开始新话题并搜索旧记录，以便切换关注点时保留既有工作。 | [08](../.scratch/aide-v1/issues/08-conversation.md)、[26](../.scratch/aide-v1/issues/26-retrieval-experiment.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md) | e2e/chat.spec.ts；e2e/memory.spec.ts · e2e/chat.spec.ts；tools/history.test.ts · e2e/history.spec.ts |
| 9 | 作为用户，我希望在重要操作指向不明时得到确认，以免误停、误删或误改其他工作。 | [09](../.scratch/aide-v1/issues/09-agreement.md)、[15](../.scratch/aide-v1/issues/15-control.md)、[16](../.scratch/aide-v1/issues/16-revisions.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md) | e2e/agreement.spec.ts；e2e/research.spec.ts；tools/history.test.ts · e2e/history.spec.ts |
| 10 | 作为用户，我希望关闭网页后工作仍能推进，以便睡前交代、次日验收。 | [11](../.scratch/aide-v1/issues/11-background-research.md)、[12](../.scratch/aide-v1/issues/12-progress.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md) | e2e/research.spec.ts；e2e/research.spec.ts · tools/research.test.ts；tools/recovery.test.ts |
| 11 | 作为用户，我希望多项委托能独立推进且主对话始终可用，以便研究期间继续提问。 | [20](../.scratch/aide-v1/issues/20-concurrency.md) | tools/concurrency.test.ts |
| 12 | 作为研究者，我希望助手根据中间发现调整研究路径，以便不必预先写出每一步。 | [11](../.scratch/aide-v1/issues/11-background-research.md)、[21](../.scratch/aide-v1/issues/21-context-compaction.md) | e2e/research.spec.ts；tools/context.test.ts |
| 13 | 作为研究者，我希望看到已完成事项、当前工作和关键发现，以便快速判断进度是否可信。 | [12](../.scratch/aide-v1/issues/12-progress.md)、[20](../.scratch/aide-v1/issues/20-concurrency.md) | e2e/research.spec.ts · tools/research.test.ts；tools/concurrency.test.ts |
| 14 | 作为用户，我希望中途补充要求并查看变更历史，以便理解旧结果当时依据了什么。 | [16](../.scratch/aide-v1/issues/16-revisions.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md)、[21](../.scratch/aide-v1/issues/21-context-compaction.md)、[22](../.scratch/aide-v1/issues/22-report-rework.md) | e2e/agreement.spec.ts；tools/recovery.test.ts；tools/context.test.ts；tools/rework.test.ts · e2e/research.spec.ts |
| 15 | 作为用户，我希望暂停、恢复、取消和删除各自有清晰效果，以便真正控制后续工作及资料保留。 | [15](../.scratch/aide-v1/issues/15-control.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md) | e2e/research.spec.ts；tools/recovery.test.ts；tools/scheduler.test.ts |
| 16 | 作为用户，我希望助手只在我的介入能改变结果或关键承诺无法兑现时打扰我，以便减少监督。 | [14](../.scratch/aide-v1/issues/14-report-acceptance.md)、[17](../.scratch/aide-v1/issues/17-waiting-input.md)、[30](../.scratch/aide-v1/issues/30-observation-recovery.md)、[31](../.scratch/aide-v1/issues/31-notifications.md) | e2e/research.spec.ts；tools/observations.test.ts；tools/observations.test.ts · e2e/continuous.spec.ts |
| 17 | 作为用户，我希望等待补充资料的工作在服务重启后仍能接续，以便不必重新交代。 | [17](../.scratch/aide-v1/issues/17-waiting-input.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md) | e2e/research.spec.ts；tools/recovery.test.ts |
| 18 | 作为用户，我希望看到预算和已消耗资源，以便限制无人值守任务的开销。 | [11](../.scratch/aide-v1/issues/11-background-research.md)、[18](../.scratch/aide-v1/issues/18-budgets.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md) | e2e/research.spec.ts；tools/research.test.ts；tools/recovery.test.ts |
| 19 | 作为研究者，我希望报告区分来源事实、我的陈述和模型判断，以便独立核验结论。 | [13](../.scratch/aide-v1/issues/13-report.md)、[14](../.scratch/aide-v1/issues/14-report-acceptance.md) | e2e/research.spec.ts |
| 20 | 作为研究者，我希望从报告定位到原始证据及其版本，以便确认关键判断没有脱离上下文。 | [13](../.scratch/aide-v1/issues/13-report.md)、[14](../.scratch/aide-v1/issues/14-report-acceptance.md)、[21](../.scratch/aide-v1/issues/21-context-compaction.md) | e2e/research.spec.ts；tools/context.test.ts |
| 21 | 作为用户，我希望缺失资料和未满足要求被明确列出，以便决定补充材料还是接受部分结果。 | [14](../.scratch/aide-v1/issues/14-report-acceptance.md)、[17](../.scratch/aide-v1/issues/17-waiting-input.md) | e2e/research.spec.ts |
| 22 | 作为用户，我希望在专门的阅读视图中查看目录、表格、代码与引用并下载报告，以便阅读长成果。 | [13](../.scratch/aide-v1/issues/13-report.md) | e2e/research.spec.ts |
| 23 | 作为用户，我希望选中一段报告继续追问或要求修订，以便保留原版并对照变化。 | [22](../.scratch/aide-v1/issues/22-report-rework.md) | tools/rework.test.ts · e2e/research.spec.ts |
| 24 | 作为求职者，我希望上传简历或提供文字背景，以便助手按实际经历筛选岗位。 | [23](../.scratch/aide-v1/issues/23-resource-versions.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md) | tools/materials.test.ts · e2e/materials.spec.ts；tools/jobs.test.ts · e2e/continuous.spec.ts |
| 25 | 作为求职者，我希望持续匹配引用当前简历，历史复盘引用当时版本，以便解释推荐差异。 | [23](../.scratch/aide-v1/issues/23-resource-versions.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) | tools/materials.test.ts · e2e/materials.spec.ts；tools/history.test.ts · e2e/history.spec.ts；tools/jobs.test.ts · e2e/continuous.spec.ts；tools/jobs-replay.test.ts · docs/experiments/33-results.json |
| 26 | 作为求职者，我希望“这个不感兴趣”只影响当前岗位，以免助手误判我的职业方向。 | [24](../.scratch/aide-v1/issues/24-memory-scope.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) | tools/memory.test.ts；tools/jobs-replay.test.ts · docs/experiments/33-results.json |
| 27 | 作为求职者，我希望明确修改城市或偏好后重评受影响的在招岗位，以免漏掉旧岗位中的新机会。 | [33](../.scratch/aide-v1/issues/33-job-replay.md) | tools/jobs-replay.test.ts · docs/experiments/33-results.json |
| 28 | 作为开发者，我希望在已有报告上建立版本追踪，以便助手能解释新发布对原设计的影响。 | [34](../.scratch/aide-v1/issues/34-research-tracking.md) | tools/jobs.test.ts · e2e/continuous.spec.ts · docs/experiments/34-results.json |
| 29 | 作为用户，我希望知道首次检查是否包含已有信息，以免把历史发布误当作新事件。 | [28](../.scratch/aide-v1/issues/28-scheduling.md)、[29](../.scratch/aide-v1/issues/29-observations.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) | tools/scheduler.test.ts；tools/observations.test.ts · e2e/continuous.spec.ts；tools/jobs.test.ts · e2e/continuous.spec.ts；tools/jobs.test.ts · e2e/continuous.spec.ts · docs/experiments/34-results.json |
| 30 | 作为用户，我希望看到每个来源的最近检查时间、覆盖和异常，以便区分没有变化与未能检查。 | [06](../.scratch/aide-v1/issues/06-source-coverage.md)、[29](../.scratch/aide-v1/issues/29-observations.md)、[30](../.scratch/aide-v1/issues/30-observation-recovery.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) | experiments/sources/coverage.test.ts；tools/observations.test.ts · e2e/continuous.spec.ts；tools/observations.test.ts；tools/jobs-replay.test.ts · docs/experiments/33-results.json |
| 31 | 作为用户，我希望恢复服务后补齐能恢复的缺口，并明确哪些时段无法核实，以便判断结果可信度。 | [30](../.scratch/aide-v1/issues/30-observation-recovery.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) | tools/observations.test.ts；tools/jobs-replay.test.ts · docs/experiments/33-results.json |
| 32 | 作为用户，我希望只收到有实质价值的变化，同时能主动查看其他候选，以便控制漏报与打扰之间的取舍。 | [29](../.scratch/aide-v1/issues/29-observations.md)、[31](../.scratch/aide-v1/issues/31-notifications.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) | tools/observations.test.ts · e2e/continuous.spec.ts；tools/jobs.test.ts · e2e/continuous.spec.ts；tools/jobs-replay.test.ts · docs/experiments/33-results.json；tools/jobs.test.ts · e2e/continuous.spec.ts · docs/experiments/34-results.json |
| 33 | 作为用户，我希望合并通知、设置免打扰或要求定期摘要，以便按自己的节奏处理信息。 | [31](../.scratch/aide-v1/issues/31-notifications.md) | tools/observations.test.ts · e2e/continuous.spec.ts |
| 34 | 作为用户，我希望约定到期或主动停止追踪，以免阶段性目标结束后继续消耗资源。 | [15](../.scratch/aide-v1/issues/15-control.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md)、[30](../.scratch/aide-v1/issues/30-observation-recovery.md) | e2e/research.spec.ts；tools/scheduler.test.ts；tools/observations.test.ts |
| 35 | 作为用户，我希望助手记住明确、稳定的偏好，识别临时要求，以免一次例外改变所有工作。 | [24](../.scratch/aide-v1/issues/24-memory-scope.md)、[25](../.scratch/aide-v1/issues/25-forgetting.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) | tools/memory.test.ts；tools/forgetting.test.ts · e2e/memory.spec.ts；tools/jobs-replay.test.ts · docs/experiments/33-results.json |
| 36 | 作为用户，我希望查看记忆原文依据、纠正错误和要求遗忘，以便控制助手如何理解我。 | [24](../.scratch/aide-v1/issues/24-memory-scope.md)、[25](../.scratch/aide-v1/issues/25-forgetting.md)、[26](../.scratch/aide-v1/issues/26-retrieval-experiment.md)、[35](../.scratch/aide-v1/issues/35-backup-diagnostics.md) | tools/memory.test.ts；tools/forgetting.test.ts · e2e/memory.spec.ts；e2e/memory.spec.ts · e2e/chat.spec.ts；tools/backup.test.ts |
| 37 | 作为用户，我希望临时交流能禁止记忆写入，以免他人的资料被当成我的个人背景。 | [25](../.scratch/aide-v1/issues/25-forgetting.md) | tools/forgetting.test.ts · e2e/memory.spec.ts |
| 38 | 作为用户，我希望历史回忆给出可查的依据，缺少证据时明确说明，以免将过去的建议误认为最终决定。 | [26](../.scratch/aide-v1/issues/26-retrieval-experiment.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) | e2e/memory.spec.ts · e2e/chat.spec.ts；tools/history.test.ts · e2e/history.spec.ts；tools/jobs.test.ts · e2e/continuous.spec.ts · docs/experiments/34-results.json |
| 39 | 作为用户，我希望按本次、委托或明确用途授权资料，并随时撤销，以便控制访问范围。 | [10](../.scratch/aide-v1/issues/10-resource-access.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md)、[23](../.scratch/aide-v1/issues/23-resource-versions.md)、[25](../.scratch/aide-v1/issues/25-forgetting.md)、[26](../.scratch/aide-v1/issues/26-retrieval-experiment.md)、[35](../.scratch/aide-v1/issues/35-backup-diagnostics.md) | e2e/access.spec.ts；tools/recovery.test.ts；tools/materials.test.ts · e2e/materials.spec.ts；tools/forgetting.test.ts · e2e/memory.spec.ts；e2e/memory.spec.ts · e2e/chat.spec.ts；tools/backup.test.ts |
| 40 | 作为用户，我希望知道哪些资料会传给外部模型，以便决定是否允许处理。 | [07](../.scratch/aide-v1/issues/07-assistant-setup.md)、[10](../.scratch/aide-v1/issues/10-resource-access.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md)、[23](../.scratch/aide-v1/issues/23-resource-versions.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md) | e2e/status.spec.ts；e2e/access.spec.ts；tools/recovery.test.ts；tools/materials.test.ts · e2e/materials.spec.ts；tools/jobs.test.ts · e2e/continuous.spec.ts |
| 41 | 作为用户，我希望原始文件保持只读，以便助手的任何修订都不破坏原件。 | [10](../.scratch/aide-v1/issues/10-resource-access.md)、[11](../.scratch/aide-v1/issues/11-background-research.md)、[23](../.scratch/aide-v1/issues/23-resource-versions.md) | e2e/access.spec.ts；e2e/research.spec.ts；tools/materials.test.ts · e2e/materials.spec.ts |
| 42 | 作为用户，我希望备份和恢复账户内的重要工作与成果，以便迁移设备后继续使用。 | [35](../.scratch/aide-v1/issues/35-backup-diagnostics.md) | tools/backup.test.ts |
| 43 | 作为维护者，我希望按需查看执行尝试、用量、上下文组成和恢复记录，以便定位故障且不暴露无关隐私。 | [12](../.scratch/aide-v1/issues/12-progress.md)、[18](../.scratch/aide-v1/issues/18-budgets.md)、[21](../.scratch/aide-v1/issues/21-context-compaction.md)、[35](../.scratch/aide-v1/issues/35-backup-diagnostics.md) | e2e/research.spec.ts · tools/research.test.ts；tools/research.test.ts；tools/context.test.ts；tools/backup.test.ts |

## 技术贡献与失败边界

- Pi 原生承担模型/工具循环与恢复能力（ADR 004–005、021）；应用侧承担权限、状态所有权、幂等提交、报告验收、删除/遗忘、调度、观察、通知、岗位匹配与恢复校验。
- 真实失败修复证据：延迟提取绕过遗忘、重试布尔字段类型回归、E02 开发集污染留出时间窗、A1 岗位评估整批事务导致无法中途恢复、继续研究后聊天查询未刷新，以及本轮从登录页实证发现的全空白密码、会话误报、历史回灌、临时记忆绕过、删除外键、观察源 SSRF、调度快照竞态、报告引用漏解析、预算绕过和通知摘要丢动作等。
- 仍未知：真实模型语义质量、真实 embedding 质量、真实用户价值与介入/核验耗时、长期上游传播、供应商实际费用、真实设备迁移、DNS rebinding 理论窗口与真实 HTML 变体覆盖。不得把上述模拟或开发者实证结果写成真实用户成绩。
- 本轮全项目 empirical、产品形态重构验证与形式化证据见 [ADR 037](adr/037.md)、[ADR 038](adr/038.md)、[ADR 028](adr/028.md)、[产品验收技能](../.agents/skills/verify-aide/SKILL.md) 与 [项目形式化技能](../.agents/skills/aide-scheduler-control/SKILL.md)。

## 复跑

```sh
npm run verify
./.agents/skills/verify-aide/scripts/control-aide.mjs launch --run-id local-check --evidence-dir /tmp/aide-proof
./.agents/skills/verify-aide/scripts/control-aide.mjs doctor --run-id local-check
./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id local-check --feature all
./.agents/skills/verify-aide/scripts/control-aide.mjs cleanup --run-id local-check
npm run formal:scheduler-control
# 修复后回放脚本退出 1 表示缺陷不再复现
npm run formal:scheduler-control:repro
# 真实模型会调用外部服务并可能计费；密钥从本机文件运行时读取
AIDE_FUZZ_MODEL_KEY_FILE=/path/to/model.key npx tsx experiments/empirical/real-model-smoke.ts
npm run bench:retrieval
npm run bench:jobs
npm run bench:tracking
npm run bench:jobs-real
npx vitest run tools/observations.test.ts tools/backup.test.ts
```
