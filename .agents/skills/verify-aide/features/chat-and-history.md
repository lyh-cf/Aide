# Chat and temporal history

用户在「主对话」通过统一的「+ 添加」入口、粘贴或拖放发送文档、音视频与图片，查看流式 GFM Markdown 回答，原地重新生成或编辑提问，划词引用回答片段；主对话跨长时间间隔自动插入日期分隔线并延续上下文，需要隔离上下文时一键开启「新话题」独立话题，也可开启跨轮次持久的「无痕」模式，或直接用自然语言让助手回查历史记录并定位原消息。

## Sub-features

- `unified-file-and-media-input` 输入栏左侧统一的 `getByLabel('添加文件')`（「+ 添加」）、输入框剪贴板粘贴与 `.chat-workspace` 拖放共用同一套导入通道。附加 Markdown、PDF、Office、CSV、JSON、SVG 或代码文本时，输入区上方显示 `region "本条消息的文档"`，发送后将磁盘指针传给模型由 `file_read` 按需分页读取，用户提问气泡不暴露内部 `attachment_id=` 字段。附加音视频时显示 `region "本条消息的附件"`，支持「下载原件」与「从消息移除附件」，服务端提供 `/video-header` 元数据读取与 `/delete` 物理删除。
- `vision-image-and-ocr-fallback` 附加图片时显示 `region "本条消息的图片"`，渲染缩略图 `img[alt="所选图片预览"]` 与单一移除按钮「从消息移除图片」。发送默认走多模态视觉模式（`mode: "vision"`），缩放图像直接进入模型 `image_url` 上下文且保持全部对话工具可用，已发送消息气泡内联渲染缩略图 `img.turn-image-thumb`。若目标模型不支持视觉输入并返回 HTTP 400 / 415 / 422，Aide 在同一轮自动调用本机 Vision 识字（`apps/server/dist/image-input text`）并通过 `[图片本地识字回退]` 外部围栏文本重试（后续同模型轮次再以 `图片识别文字` 历史形态沿用），无需用户手动切模式。同一话题内最近至多 3 轮历史附图在后续追问轮次持续对模型可见（更早附图转归档），无需手动重附图片。
- `markdown-and-inplace-turn-actions` `Shift+Enter` 换行，`Enter` 发送（新准入返回 202、同编号幂等重放 204、未知话题 404、冲突 409、模型未配置或非法输入 422、关停拒绝 503；主对话 Web 准入先同步冲刷已就绪 IM 批次并记录统一 `event_inbox`，按 `admissionSeq` 仅订阅一个活跃轮 SSE 流，执行与结算同事务写入 `runs` 与只追加 `session_events`）。回答按 GFM Markdown 渲染标题、列表与代码块；前台瞬时 429/502/503/529 在首增量前有界重试，中断重跑按回执复用已创建产物。已完成轮次在用户侧 `.user-actions` 提供「编辑提问」（展开「编辑提问内容」并点击「发送修改」原地重跑），在回答下方无填充背景的 `.answer-actions`（较早轮次在桌面端默认透明隐藏，鼠标悬停或键盘聚焦时显现）提供 `复制`（`aria-label="复制回答"`）与「重新生成」；等待恢复的 IM 中断轮显示「停止恢复」并禁用普通编辑/重生成。在已结算回答正文划选文字（不含草稿，上限 1500 字）浮出 `引用这段`（`aria-label="引用所选内容"`），点击后按 `> ` 引文格式填入输入框开头并聚焦。
- `main-continuity-and-side-threads` 「主对话」作为连续时间线，距离上一轮达到或超过 6 小时的新消息上方会插入 `.topic-divider` 日期时刻分隔线（「M月D日 HH:MM」），同时保留主对话近期上下文不断裂。点击左侧栏「新话题」则创建短期上下文完全隔离的独立话题（单层顶栏标出 `.topic-context-pill`「独立话题 · 独立上下文」，不重复渲染「返回主对话」按钮，首轮「上文 0 轮」），侧栏 `region "独立话题列表"` 支持内联点击「重命名话题」、填写「重命名话题输入」并点击「保存」，顶栏标题随即同步。
- `persistent-incognito` 单层顶栏的「无痕」胶囊开关（`checkbox "临时交流（禁止写入记忆）"`）开启后为输入区加上 `.composer-incognito` 状态并将无附件时的占位符切换为「无痕交流 · 保留历史，不读写个人记忆…」（已附加文件或图片时优先显示附件提示），在当前挂载会话的后续多轮对话中持续保持开启（刷新页面后默认复位关闭），每轮标记「临时交流」、不进入模型历史检索（全部轮次均采用 24 小时制 `HH:MM` 时间戳）；无痕来源产生的后台委托、跟进与沙盒完成通知在统一 `outbox` 中严禁推送至 IM，Web 端仅展示脱敏占位标题与正文（不泄露文件名、产物或正文摘要），直到用户显式取消勾选或重载页面才退出无痕。
- `outcome-first-background-and-sandbox-notices` 前台 `kind='chat'` 保持实时流式且 `思考与执行轨迹` 位于正文上方；后台交付 `kind='task'`（委托、跟进与后台沙盒完成）实行结果优先，运行中不推送流式草稿，顶栏 `.activity-pulse-pill` 与 `AwayBrief` 共享委托与跟进运行态投影（仅委托运行时显示「N 项委托后台执行中」，含跟进时显示「N 项后台执行中」，隐藏无痕与独立话题标题），交付完成后在 `ChatTurnView` 先展示正稿与产物卡片，再于下方附默认折叠的执行轨迹；后台沙盒结算同事务入队统一 `outbox(surface='web', kind='sandbox')` 进入站内通知与简报。
- `live-browser-card-and-split-panel` 模型调用 `browser` 访问常规无拦截页面时，右侧分栏默认保持收起，对话流内渲染 `.browser-card` 卡片与「打开浏览器」按钮；点击「打开浏览器」按需展开右侧非模态 `complementary "受控浏览器"` 分栏并订阅 `/api/private/browser/live` 绘制实时 `<canvas>` 画面（卡片同步显示「已在右侧分栏打开」；CDP Fetch 在请求/响应双阶段逐跳阻断向私网与 `169.254.169.254` 的 3xx 重定向并支持崩溃标签页自动替换恢复）。若访问页面命中扫码登录墙或人机验证码中间页，桌面 Web 活跃轮通过非阻塞 `deferred_calls(kind='browser_takeover')` 挂起（`turns.state='done'`、不阻塞同话题后续提问，并发浏览自动使用 `:alt:<uuid>` 隔离标签页），同时 `BrowserCard` 保持活跃并自动展开右侧「受控浏览器」分栏、高亮「接管」按钮（不抢输入框焦点）；人工在 `<canvas>` 上点击或拖拽过关并点「交还并继续」后原地续跑同一轮，服务重启导致原浏览会话失效时卡片提供「重新打开页面继续」与「改用公开搜索」。
- `deferred-taint-and-nonblocking-gates` 废除旧版 5 个污点正则护栏文件、浏览器 42 条写操作正则与 `forget_memory` 关键词正则，以结构化只读污点锁、统一三层 `PreToolUse` 两阶段 Auto Mode 权限引擎与通用持久化 `deferred_calls` 承载前后台非阻塞挂起（前台渲染为 `region "待确认操作"`，后台 `task_run`/`timer` 24h TTL 挂起展示在顶部 `BackgroundDeferredBar`，均走 `POST /api/private/chat/deferred/:id/resolve`）：① `taint_approval`（区分外部历史污点 `externalHistoryTainted` 与本轮直传附件：凡接触外部不可信内容、外部污染历史、跨轮附件历史、拟覆盖/取代既有记忆的写入，或 Tier 3 外部写/联网沙盒/浏览器写操作经 Auto Mode 判定需确认时，均挂起展示清洗后的参数预览与目标事实，点击「批准并执行」原地续跑，点击「拒绝」拦截同轮重复尝试；仅无外部污点的本轮直传图片且不覆盖已有记忆、引文经 `factGroundedInQuote` 核验一致时允许直接新增，已有相同有效记忆提前短路不重复弹卡，受污染无主题无取代的 `episodic` 隔离为 `external_untrusted` 上限 3 条；干净轮次 `forget_memory` 仅做纯澄清预设结构性拦截；后台委托与跟进运行同样支持非阻塞挂起待确认而非静默丢弃）；② 中途 `clarification`（`round > 0` 干净无媒体的 `ask_user` 挂起在原轮次，支持「提交回答」/「拒绝」，区别于首轮 `round = 0` 新开回复轮的 `region "确认关键偏好"`）；③ `browser_takeover`。挂起快照冻结 `system/tools/messages` 并按 `frozen_prefix_hash` 校验前缀保真（内联图像外置为 `0600` 的 `<home>/deferred-blobs/<sha256>.bin`），同批剩余未执行工具返回取消回执避免破坏工具配对；前后台均在 `sources_json` 持久化 `renderedMemoryIds`、`memoryRevisions` 与 `parentSources`（跨多次挂起合并检索引用与摘要、媒体 ID 及产物 `currentVersion`/`head`/`attachmentId`），恢复前逐项复核，若挂起期间检索轮次/话题被删改或核心记忆被遗忘/删除/过期则改走新鲜上下文收尾（绝不重放旧冻结前缀），而被批准的 `remember` 自身取代且仍为 `superseded` 的核心目标豁免缓存失效以保留原冻结前缀，批准 `forget_memory` 则强制重建上下文并返回脱敏回执；停止、编辑或过期取消挂起时同步撤回单一 `outbox` 中未送出的确认提示。
- `index-first-memory-and-ledgers` 前台系统提示采用 ≤800 字置顶核心画像（安全禁忌、`importance >= 8`、姓名与常住地优先）与会话内冻结的**封闭类目分布 `记忆目录`**（仅含服务端固定类目名与整数计数，零自由文本/主题键且严格排除 `external_untrusted`，阻断目录注入），后台交付 `kind='task'` 默认不进入主对话短期上下文亦不传染前台污点锁，仅以一行纯计数导航提示按需引导 `session_search`；模型按需调用 `memory_search` / `memory_read`（混合 BM25 + 向量 + `memoryKind` 区分衰减 + MMR，支持 `category`/`alt_queries`/`include_history` 与历史防循环提示，命中结果自动纳入 `⟦记忆：id⟧` 引用，遇 `external_untrusted` 自动套 `<untrusted_memory_content>` 围栏并锁定写权限），并通过 `task_progress_*` 与 `reported_check` 读写持久化状态账本。
- `web-budget-and-natural-history` `fetch_page` 读取超过 2 MiB 的网页时只保留前段并明确告知后文未读取。轮内工具结果采用 T2 不可变首次投影（生产默认沿用 `48,000` 字符总预算，已冻结结果不原地改写以保持轮内 KV Cache 字节稳定，保留图像块，仅在预算耗尽时回退 `clearOldToolResults`，溢出同步登记 7 天有效 `tool_result_refs` 并在 `file_read` 校验话题/无痕/代次权限）。用户在对话中按自然语言询问过往讨论或近期跨话题事项时，模型调用 `session_search`（FTS5 + 双字 + 独立本地/ONNX 懒回填语义向量混合检索，支持 `recent=true` 纯时间倒序跨话题浏览、`around_turn_id` 窗口展开与 `result_ref` 授权回读历史工具溢出输出）定位已保存或已压缩归档的原文；多代压缩持久化 `compaction_epochs`（保留四节独立配额 20/40/25/15%、精确成员绑定、代次索引、独立数值防误合并与分层首中尾抽样；编辑、停止与异常结算统一调用 `resetTopicArchiveInTx` 失效旧代次），长会话在 `.conversation-scroll` 内按需挂载 `TopicContextBar`（随 `chat` 进度 SSE 自动刷新）查看检查点代次并支持带聚焦引导的手动压缩（`GET /topics/:id/epochs`、`POST /topics/:id/compact`）。
- `timeline-auto-pagination-and-budget` 初次挂载最近 60 轮（外加置顶的进行中、待恢复、澄清与委托来源轮），上翻再加载 60 轮并维持阅读位置。共享 `/api/private/progress` SSE 推送七领域 JSON 计数快照并在重连时保留基线仅刷新变化领域，最新页刷新与旧页异步刷新解耦（失败时分别提示「无法刷新对话，请重试」或「早期对话刷新失败，已保留上次内容」并提供「重新刷新对话」）。搜索或跨话题通知跳转通过 `?around=` 定位窗口外原文时，`locating` 在异步加载期间保持为真（`seeking` 守卫），防止分页观察器或「了解你」卡片在跳转落地前抢走滚动位置。活跃上下文在上下文预算内保留完整回答（超预算时可裁剪较早轮次或截断超长末轮），压缩后由检查点和检索维持连续性；修改归档轮次时最多重放其前 20 轮且受 64 KiB 预算约束。
- `lightweight-followup-timers` 前台干净轮次支持通过 `set_followup_timer` / `list_timers` / `cancel_timer` 安排独立于重型委托的一次性轻量跟进（`remind` 零模型准时提醒或 `check` 只读核查，按 `(origin_turn_id, origin_generation, effect_index)` 代次隔离幂等与单轮 3 项名额、全局最多 20 项存活、24 小时滚动上限 30 次、失败最多重试 3 次，通知标题与正文均经密钥脱敏），受外部污点或污染历史影响时转为非阻塞 `region "待确认操作"`（冻结绝对 `fireAt` 与参数，用户批准后校验 `.changes === 1` 才提交，拒绝不写库）。编辑原提问时取消其全部活跃态跟进（`pending`/`running`/`retry`）并在提交后中止在途执行、新代次重新分配 3 条名额；原问题未改动的崩溃重放则推进 `origin_generation` 沿用已提交跟进与原定 `fire_at`；删除独立话题时中止对应执行并级联清理；无痕轮次创建的跟进关闭记忆与历史回查、隐藏通知标题正文且不同步给 IM。

## How to get to it (user POV)

- 登录后默认进入或点击左侧主导航「主对话」（`#chat`）。
- 点击左侧栏顶部的「新话题」创建并进入独立话题，在侧栏「独立话题列表」切换或重命名话题，点「主对话」回到主时间线。

## Driving it with control-aide.mjs

Preconditions:

- 脚本自动调用 `ensureAuthenticatedAndConfigured` 完成建号或登录并配置 `verify-model-b`，随后切到「主对话」。

脚本依次执行:

- **文档指针与视频附件。** 用 `getByLabel('添加文件')` 上传 `网关限流纪要.md`，核对 `region "本条消息的文档"` 在视口内；发送提问后等待替身调用 `file_read` 返回含 `DOC_BUCKET_2026` 的摘要，确认提问气泡未泄露 `attachment_id=`。再读取 `experiments/attachments/green.webm` 并以 `合成视频.webm` 上传，在 1280 与 `390×844` 下核对 `region "本条消息的附件"` 在视口内（`390×844` 核对横向溢出），截图 `video-390.png`；点击「下载原件」逐字节比对样本，核对 `/video-header` 返回 `192×108`，移除附件并调用 `/delete` 后确认原件与文件头接口均返回 404。
- **快捷键、Markdown、原地重生成与编辑、悬停操作栏与划词引用。** 用 `Shift+Enter` 输入两行文本发送，等待渲染 `h3`「架构建议」与 `pre code`；点「重新生成」核对在同一轮次 ID 上原地完成；点「编辑提问」修改为含网关限流条件的问题并点「发送修改」，核对同一轮次 ID 原地更新。移开鼠标核对较早一轮 `.answer-actions` 的 `opacity` 为 0、悬停后变为 1，且「复制回答」背景透明。划选 `h3` 点击「引用所选内容」，截图 `selection-quote.png`，核对输入框填入 `> 架构建议` 后清空草稿。
- **主对话跨时段连续性与独立话题隔离。** 将隔离库 `topic = 1` 已有轮次的 `created` 往前拨 7 小时并重载，发送「上文还剩几轮」，核对新增一条「M月D日 HH:MM」分隔线且替身仍收到非零上文轮数。接着点击「新话题」，核对 `.topic-context-pill`「独立话题」出现，发送「上文还剩几轮」得到「上文 0 轮」；在「独立话题列表」将该话题重命名为「网关架构独立讨论」，核对侧栏与顶栏标题同步更新，再点「主对话」切回。
- **持久多轮无痕模式。** 勾选「临时交流（禁止写入记忆）」，核对 `.chat-composer.composer-incognito` 激活且输入框占位符含「无痕交流」；连发两轮消息，断言第一轮发送后复选框依然保持勾选、两轮均带「临时交流」徽标且第二轮时间为 24 小时制 `HH:MM`，最后显式取消勾选。
- **受控浏览器实时分栏、网页读取边界、工具预算、思考轨迹与澄清卡及历史回查。** 发送「用受控浏览器查看公开巡检样本」，断言常规浏览不自动弹出右栏、点击对话内「打开浏览器」后右侧 `complementary "受控浏览器"` 展开并在 `<canvas>` 绘制实时画面且卡片显示「已在右侧分栏打开」，随后点击「关闭受控浏览器」收起。发送「核对合成报道的读取范围」核对 `fetch_page` 2 MiB 截断答复在视口内并截图 `page-coverage.png`。确保联网搜索已启用后，发送「核对工具结果总量」验证两次搜索结果配对及 48000 码元预算。发送「核对超限搜索反馈」后切到设置页核对「最近一次搜索失败：搜索响应超过 2 MiB」在视口内并截图 `search-limit.png`。切回主对话发送「回查之前关于网关限流的讨论」，核对已自动折叠的 `思考与执行轨迹`，展开验证「工具调用」中 `session_search` 已完成且原文包含 `DOC_BUCKET_2026`；随后驱动开放请求验证 `region "确认关键偏好"` 澄清卡（推荐项不预选、点选并提交「确认并继续」后原位回显「已确认」且正文不混入过渡旁白）。在「搜索记录」搜索原提问，点击「定位消息」核对焦点落回目标轮，再定位编辑后的回答。
- **长时间线自动分页与原文完整性。** 在 `topic = 1` 临时插入 240 轮合成记录并重载，核对初次只挂载 60 轮。将 `.conversation-scroll` 滚到 `scrollTop = 0` 触发 `IntersectionObserver` 自动展开到 120 轮，阅读锚点偏移不超过 4 像素。搜索「早期合成记录·松鼠」并点「定位消息」，核对窗口外旧消息获焦进入视口、总挂载轮数不超过 180，截图 `timeline-window.png`，并校验分页、搜索与定位请求计数均为正而全量请求为零。将第 239 轮回答替换为带「松塔凭证」的中英文长文，核对模型请求和数据库原文与输入逐字节相同，再清理合成轮次与压缩游标。
- **多模态截图提问、自动识字回退与多轮清单。** 调用 `image-chat.mjs`（非 macOS 环境显式标记 `verified-unreachable`）驱动 6 轮跨视口随机会议编号图片视觉问答、1 轮 `ocr-fallback-model` HTTP 400 自动转本机 Vision 识字回退问答，以及 28 行清单的 `390` 与深色 `320` 预览、重载后不重附图的跨轮行号追问与「这次不附清单」历史可见性验证。
- **执行命令。** `./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id <id> --feature chat-and-history`

脚本不覆盖、需要时手动核对:

- 生成进行中点击「停止回答」的中断状态提示、超过 16000 字时的输入字数上限拦截，以及待恢复 IM 中断轮上的「停止恢复」按钮与编辑/重生成禁用态（由 `tools/durable-admission.test.ts` 与 `tools/always-on-inbox-session-log.test.ts` 覆盖）。
- 音视频附件由模型调用 `inspect_media`（支持 `start_sec` 指定起始秒偏移）抽取 3×3 关键帧拼图与从起始位置起最多 120 秒音轨转写（由专项 e2e 与单元测试覆盖）。
- 轻量跟进提醒的同轮多建、列表取消与跨话题跳转（由 `e2e/timers.spec.ts` 与 `tools/always-on-timers.test.ts` 覆盖），非阻塞 `region "待确认操作"` 的中途澄清、污点记忆/委托审批与浏览器重启续跑（由 `e2e/deferred-calls.spec.ts`、`e2e/browser-live-panel.spec.ts` 与 `tools/always-on-deferred-taint.test.ts` 覆盖），以及 800 字超额画像溢出、延迟向量、挂起 `parentSources`/`contentRevision` 失效重算与五原语联合混沌收敛（由 `tools/always-on-memory-dreaming.test.ts`、`tools/memory-embeddings.test.ts` 与 `tools/always-on-chaos-convergence.test.ts` 覆盖）。
- 侧栏独立话题直接点击删除按钮后的即时移除（仅删除当前活跃话题时切回主对话，并中止该话题在途跟进计时器；仍有关联未清理委托时按 HTTP 409 拒绝删除）。

## Gotchas

- 时间线实验与历史附图实验分别使用可复现的合成样本。核对当前附件时仅检查本轮输入，避免将历史附图归档标记误判为当前文件名泄露。
- 合成长时间线跑完「核对合成历史文本预算」后会异步触发话题后台压缩，清理 `finally` 块先等待 350ms 再删除合成轮次并将 `chat_topics` 的压缩字段清零，防止残留的 `checkpoint_summary` 混入后续旅程。
- v2.0 的「无痕」开关是跨轮持久态，不会在发送一轮后自动关闭；脚本验证完两轮无痕后必须显式调用 `uncheck()`，否则后续 `materials-and-memory` 旅程无法读取或写入个人记忆。
