# Personal materials and scoped memory

用户在「资料与记忆」统一管理个人资料库中的文件、Markdown 笔记与双层个人记忆（核心画像与情景线索），并在「主对话」完成首次三问引导、查看每轮回答引用的记忆来源、即时纠正或撤销新增记忆。无痕交流期间暂停读写个人记忆；后台周期巡检成功读取来源且静默结束（含 `NO_REPLY`、`notify_user(false)`、低于默认安静门槛或重复条目降级）时，通过 `settleSilentMemories` 保留工具轮记录的情景线索（若当次全部外部来源读取失败结算为 `read_failed` 则回滚未核实线索）；交付时 `reported_items` 原子认领优先严格采用显式暂存键，仅在未调用 `mark_reported` 时回退 URL 或标题键。

## Sub-features

- `personal-library-files-and-notes` 「资料与记忆」下的「个人资料库」支持上传不超过 256 MiB 的文件、新建 Markdown 笔记、内联编辑显示标题与备注、按字节无损下载原件与彻底删除（仍被产物版本或待结算沙盒引用的原件受 HTTP 409 保护不可直接删除）；「移出资料库」仅撤销资料库检索可见性，已有对话轮次引用的附件原件仍可访问。
- `three-question-onboarding` 主对话首次「了解你」三问引导依次将第一题职业/身份写入「核心画像」、第二题近期关注写入「情景与外部线索」、第三题沟通偏好追加到「设置 → 助手身份 → 回答要求」；点击「让 <助手名> 提议一项」按钮只将后台委托提议草稿填入输入框并聚焦，不自动发送，重载后引导保持已关闭。
- `answer-memory-citations-and-undo` 回答下方的「这一轮的记忆」折叠条（按非零分类展示可见摘要如「记忆：用到 X · 新增 Y」，`aria-label="这一轮的记忆"`）列出本轮候选记忆中由模型实际标注引用的条目（正文不暴露内部引用标记）、新增条目与遗忘条目，支持当场「更正」「忘掉」「恢复」并在「记忆历史」复查；模型调用 `remember` 新增记忆后支持在回答下方一键撤销与恢复。
- `dual-tier-memory-lifecycle` 「个人记忆」采用索引优先架构，区分长期稳定的「核心画像」（前台冻结置顶上限 `800` 字，安全禁忌、高重要度、姓名与常住地优先，其余核心与情景由 `memory_search`/`memory_read` 按需混合语义检索并支持 `⟦记忆：id⟧` 引用）与 30 天半衰期衰减的「情景与外部线索」（支持显式设置本地「有效至」限期日期）。记忆写入遵循结构化污点锁与知情同意否决（`memoryOptOut`）：干净轮次须同时满足本轮用户直述句逐字核验 `quote` 与 `factGroundedInQuote` 事实/槽值/极性一致性校验方可按 `owner` 写入（已有相同有效记忆或受抑制事实提前短路不弹确认卡）；当轮或同话题未压缩历史接触过外部不可信内容（`externalHistoryTainted`）、历史附件或经 `memory_search`/`memory_read` 读入 `external_untrusted` 线索时（仅无外部污点的本轮直传图片且不覆盖已有记忆、引文一致时允许直接新增），高权限核心画像写入、覆盖（`replaces` / `topic_key`）与 `forget_memory` 均不会静默落库，而是挂起为非阻塞 `region "待确认操作"`（展示拟写入内容与将被取代的既有记忆，用户批准时校验快照未漂移及实际写入行数 `.changes === 1` 后才提交，批准 `remember` 自身取代的核心目标保留原冻结前缀，拒绝零写入；后台无人值守运行直接硬拦截），未带 `replaces`/`topic_key` 的普通 `episodic` 线索则自动隔离为 `external_untrusted` 且单轮上限 3 条；旧版正则 `owner-directive` 与 `forget_memory` 关键词正则已彻底移除（干净轮次 `forget_memory` 仅结构性拦截纯澄清预设回复）。个人记忆卡片头部提供 `.dream-status` 与 `button "立即整理记忆"`（`GET/POST /api/private/memories/dream`，空闲后台默认每 6 小时自动执行），分确定性清理（过期归档、同源同范围精确标准化去重保留更紧期限与 `supersededBy` 链、确定性单槽位提升）与受控模型整理（推理期间不持写锁、前台繁忙自动让行、情景合并严格采用抽取式保留来源原句并逐条核对实质事实词重叠、核心更新逐句核验原话/极性/版本/`memory_suppressions`、严格排除 `external_untrusted` 与污点/历史污点/凭据阻断/无痕轮次，所有记忆、`task_progress` 与整理水位写入均校验 `.changes === 1`，遇静默忽略即整事务回滚并将统计回退至已提交阶段结算为 `interrupted`）。情景条目支持一键提升为核心画像，生效（`active`）条目支持编辑、纠正与遗忘，遗忘后可通过底部操作提示撤销或从历史恢复（保留原 `validUntil`，已过期或被再次取代的旧记录受恢复约束不可越过较新版本），所有记录支持单条物理删除而不影响同组其余生效记忆。异步向量写回按 `contentRevision` 与模型标识条件更新（避免乱序编辑覆盖），前台查询向量按需在 `memory_search` 时单飞触发并合批回填（`batchSize = 64`），开库启动支持 `memories_fts` 语义对账修复。

## How to get to it (user POV)

- 点击左侧主导航「资料与记忆」（`#library`）进入个人资料库、个人记忆与受控浏览器站点管理。
- 在「主对话」完成首次「了解你」三问引导，或在任意有用到/新增记忆的回答下方展开「这一轮的记忆」直接查看与操作。

## Driving it with control-aide.mjs

Preconditions:

- 脚本自动完成登录与模型配置，并通过私有接口清理前序测试残留的合成记忆、重置引导状态（仅在隔离验证实例中执行）。

脚本依次执行:

- **资料库上传、新建编辑笔记与删除。** 打开「资料与记忆」上传 `candidate-profile.md`，核对卡片可见、`inLibrary = true` 且下载字节与原件完全一致；点击「新建笔记」填入标题、Markdown 正文与备注保存，随后编辑显示名称与备注，核对界面与私有接口一致并截图 `library-note.png`；点击「删除」确认移除后核对原件接口返回 404。
- **三问引导与草稿填入。** 切回「主对话」完成「了解你」三问，分别在「核心画像」「情景与外部线索」与「设置 → 回答要求」核对落库结果；点击提议按钮确认草稿填入输入框且未自动发送，清空并重载页面确认引导不再复现。
- **回答记忆引用、按需 `memory_search` 情景检索与 `remember` 撤销恢复。** 发送提问后展开「这一轮的记忆」，核对核心画像引用条目可见、正文无内部标记、桌面纵向可见与移动端横向溢出（1px 容差），依次执行忘掉、恢复、再次忘掉并在「记忆历史」复查；接着发送「我最近最关心的事是什么？」验证模型经 `memory_search` 按需检索情景记忆并将「我最近最关心：下个月的面试」挂载到「这一轮的记忆」；再触发模型调用 `remember`（在 `--feature all` 存在未压缩污点历史时先在 `region "待确认操作"` 点击「批准并执行」确认写入），在回答下方撤销并恢复该新增记忆，复查接口状态依次为 `forgotten` 与 `active`。
- **800 字核心预算、手动记忆整理（Dreaming）、情景提升、限期记忆与单条删除。** 回到「资料与记忆」核对 `/ 800 字` 核心预算显示，点击 `button "立即整理记忆"` 断言 `.dream-status` 更新为 `上次已整理`、`GET /api/private/memories/dream` 返回 `lastStatus === 'completed'` 且 `totalCompleted >= 1`，并验证 `POST /api/private/memories/dream` 拒绝未知字段（HTTP 400）；随后手动添加情景记忆并提升至「核心画像」；添加带「有效至」日期的限期记忆，核对日期框清空且失效日期可见，依次执行编辑、纠正、遗忘并在底部「操作提示」撤销（确认 `validUntil` 保持原值）；点击「删除此条」确认目标记录物理删除而兄弟记录保持 `active`，截图 `materials-and-memory.png`。
- **执行命令。** `./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id <id> --feature materials-and-memory`

脚本不覆盖、需要时手动核对:

- 跨本地午夜的限期记忆自动过期（由 `e2e/memory-expiry.spec.ts` 覆盖）、后台静默巡检情景线索沉淀及 `read_failed` 回滚边界（由 `tools/delegation-boundaries.test.ts` 与 `tools/delegation-patrol-integrity.test.ts` 覆盖），以及 Dreaming 并发编辑 TOCTOU、抽取式合并与 `.changes === 1` 写失败回滚、否定句防伪造、`memory_suppressions` 防复活与 `external_untrusted` 拒绝边界（由 `tools/always-on-memory-dreaming.test.ts` 与 `tools/always-on-chaos-convergence.test.ts` 覆盖）。

## Gotchas

- 同页存在多条记忆卡片与编辑表单，定位「编辑」「保存编辑」「删除此条」时必须先按所属区域（如「核心画像」「情景与外部线索」「记忆历史」）与具体卡片文本限定范围。
- 若首次展开点击「这一轮的记忆」折叠条失败，脚本会自动写出 `citation-failure.json` 与 `citation-failure.png` 以便排查记忆检索注入状态。
