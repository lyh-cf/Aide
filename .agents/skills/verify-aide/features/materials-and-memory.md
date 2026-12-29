# Personal materials and scoped memory

用户在「资料与记忆」统一管理个人资料库中的文件、Markdown 笔记与双层个人记忆（核心画像与情景线索），并在「主对话」完成首次三问引导、查看每轮回答引用的记忆来源、即时纠正或撤销新增记忆。无痕交流期间暂停读写个人记忆；后台周期巡检成功读取来源且静默结束（含 `NO_REPLY`、`notify_user(false)`、低于默认安静门槛或重复条目降级）时，通过 `settleSilentMemories` 保留工具轮记录的情景线索（若当次全部外部来源读取失败结算为 `read_failed` 则回滚未核实线索）；交付时 `reported_items` 原子认领优先严格采用显式暂存键，仅在未调用 `mark_reported` 时回退 URL 或标题键。

## Sub-features

- `personal-library-files-and-notes` 「资料与记忆」下的「个人资料库」支持上传不超过 256 MiB 的文件、新建 Markdown 笔记、内联编辑显示标题与备注、按字节无损下载原件与彻底删除（仍被产物版本或待结算沙盒引用的原件受 HTTP 409 保护不可直接删除）；「移出资料库」仅撤销资料库检索可见性，已有对话轮次引用的附件原件仍可访问。
- `three-question-onboarding` 主对话首次「了解你」三问引导依次将第一题职业/身份写入「核心画像」、第二题近期关注写入「情景与外部线索」、第三题沟通偏好追加到「设置 → 助手身份 → 回答要求」；点击「让 <助手名> 提议一项」按钮只将后台委托提议草稿填入输入框并聚焦，不自动发送，重载后引导保持已关闭。
- `answer-memory-citations-and-undo` 回答下方的「这一轮的记忆」折叠条（按非零分类展示可见摘要如「记忆：用到 X · 新增 Y」，`aria-label="这一轮的记忆"`）列出本轮候选记忆中由模型实际标注引用的条目（正文不暴露内部引用标记）、新增条目与遗忘条目，支持当场「更正」「忘掉」「恢复」并在「记忆历史」复查；模型调用 `remember` 新增记忆后支持在回答下方一键撤销与恢复。
- `dual-tier-memory-lifecycle` 「个人记忆」采用索引优先架构，区分长期稳定的「核心画像」（前台冻结置顶上限 `800` 字，安全禁忌、高重要度、姓名与常住地优先，其余核心与情景通过封闭类目分布 `记忆目录` 与 `memory_search`/`memory_read` 按需混合语义检索，支持 `category`/`alt_queries`/`include_history`、无活跃命中时的历史防循环提示与 `⟦记忆：id⟧` 引用）与区分 `memoryKind`（`durable` 持久留存 + 有界加性新鲜度 vs `ephemeral` 30 天自然衰减）的「情景与外部线索」（支持显式设置本地「有效至」限期日期）。本地多语种语义编码器支持按需子进程加载 `paraphrase-multilingual-MiniLM-L12-v2-q8`（空闲 3 分钟自动退出实现 0 MiB 稳态常驻内存），无本地权重时无缝回退内置 `local:nl300`（`supersede.ts` 实体槽核验始终解耦直连 `local:nl300`）。记忆写入遵循结构化污点锁、数值一致核验（`numbersMatchEvidence`）、前台写入前核心冲突提示（引导 `replaces` 或 `allow_coexist`）、证据链持久化（`memory_evidence`）与知情同意否决（`memoryOptOut`）：干净轮次须同时满足本轮用户直述句逐字核验 `quote` 与 `factGroundedInQuote` 事实/槽值/数值/极性一致性校验方可按 `owner` 写入；当轮或同话题未压缩历史接触过外部不可信内容（`externalHistoryTainted`）等污点时高权限修改统一挂起为非阻塞 `region "待确认操作"`（硬撤销 `forget`/`delete`/过期同步失效含对应 `renderedMemoryIds` 的冻结前缀，非撤销新增或后台软取代保持前台热前缀不击穿）。个人记忆卡片头部提供 `.dream-status` 与 `button "立即整理记忆"`（`GET/POST /api/private/memories/dream`）触发 Dreaming v2（Phase A 确定性失效过期记录及失去支撑的综合结论，Phase B 支持非双槽核心取代、跨轮协商双证据核验与 `>=2` 条可信情景归纳为 `assistant_inferred` 并保留原始情景不动，任一支撑情景遗忘或编辑即刻对模型不可见）。界面支持按状态筛选（`全部`/`生效中`/`已取代`/`已过期`/`已遗忘`）、类目徽标、可展开来源证据链、`改回这条`/`恢复` 一键撤回、提升、限期、编辑、纠正、遗忘、撤销与单条物理删除。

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
- **800 字核心预算、手动记忆整理（Dreaming）、状态筛选与话题检查点接口、情景提升、限期记忆与单条删除。** 回到「资料与记忆」核对 `/ 800 字` 核心预算显示，点击 `button "立即整理记忆"` 断言 `.dream-status` 更新为 `上次已整理`、`GET /api/private/memories/dream` 返回 `lastStatus === 'completed'` 且 `totalCompleted >= 1`，并验证 `POST /api/private/memories/dream` 拒绝未知字段（HTTP 400）；核对 `group "按状态筛选记忆"` 切换「已遗忘」与「全部」筛选行为，以及 `GET /api/private/chat/topics/1/epochs` 返回 200 与 `POST /api/private/chat/topics/1/compact` 拒绝未知字段（HTTP 400）；随后手动添加情景记忆并提升至「核心画像」；添加带「有效至」日期的限期记忆，核对日期框清空且失效日期可见，依次执行编辑、纠正、遗忘并在底部「操作提示」撤销（确认 `validUntil` 保持原值）；点击「删除此条」确认目标记录物理删除而兄弟记录保持 `active`，截图 `materials-and-memory.png`。
- **执行命令。** `./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id <id> --feature materials-and-memory`

脚本不覆盖、需要时手动核对:

- 跨本地午夜的限期记忆自动过期（由 `e2e/memory-expiry.spec.ts` 覆盖）、后台静默巡检情景线索沉淀及 `read_failed` 回滚边界（由 `tools/delegation-boundaries.test.ts` 与 `tools/delegation-patrol-integrity.test.ts` 覆盖），以及 Dreaming 并发编辑 TOCTOU、抽取式合并与 `.changes === 1` 写失败回滚、否定句防伪造、`memory_suppressions` 防复活与 `external_untrusted` 拒绝边界（由 `tools/always-on-memory-dreaming.test.ts` 与 `tools/always-on-chaos-convergence.test.ts` 覆盖）。

## Gotchas

- 同页存在多条记忆卡片与编辑表单，定位「编辑」「保存编辑」「删除此条」时必须先按所属区域（如「核心画像」「情景与外部线索」「记忆历史」）与具体卡片文本限定范围。
- 若首次展开点击「这一轮的记忆」折叠条失败，脚本会自动写出 `citation-failure.json` 与 `citation-failure.png` 以便排查记忆检索注入状态。
