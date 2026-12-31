# Aide v2.0｜通用私人助手产品交互与技术内核规格书

**设计基线 v2.0（常驻运行内核 Schema v4）· 2026-12-31 修订 · 现行唯一产品与架构权威基线（替代 [v1 归档基线](./archive/v1/README.md)，依据 [ADR 165](./adr/165.md) 与 [ADR 186](./adr/186.md)–[ADR 198](./adr/198.md)）**

[产品定位与原则](#1-产品定位与核心设计原则) · [能力边界](#2-能力边界对比-hermes--openclaw-的精确切口) · [产品信息架构与交互规范](#3-产品信息架构与交互规范ui--ux-闭环) · [五大核心技术架构](#4-五大核心技术架构technical-kernel-闭环) · [统一领域模型](#5-统一领域模型与持久化边界) · [质量与验收标准](#6-端到端闭环验收标准)

---

## 1. 产品定位与核心设计原则

### 1.1 唯一产品定位
Aide 是一个**单用户、自托管、面向真实日常高频使用的通用私人助手（Personal Agent）**。

v2.0 彻底摒弃早期 v1 为「三场景命题演示与面试实验自证」而设计的硬编码特判架构（无大模型参与的岗位匹配、版本追踪、非 LLM 历史引用模板、独立源码研究壳及无下游消费的「记录决定」按钮），并在 Schema v3 常驻运行内核重构（[ADR 186](./adr/186.md)–[192](./adr/192.md)）中进一步遵循「更深，而非更庞大」原则，清退 1,661 行正则护栏与多套割裂队列，把底层事件入箱、跟进计时、非阻塞挂起、索引优先记忆与统一多端派发收敛为正交且可形式化验证的核心机制。

### 1.2 核心设计哲学：默认直觉畅通，护栏退居后台
Aide 运行在用户自己的设备上，连接用户自己配置的模型凭证。系统交互告别「每次操作前填表审问」，全面对齐成熟 AI 助手的产品直觉：

1. **输入即直达**：用户主动拖入、粘贴或上传的图片、视频、音频、文档与资料，默认以最高信噪比模态直接供助手理解、在多轮会话中保持可见、不断开联网/记忆/沙盒工具。
2. **对话即委托与轻跟进**：日常提问即时作答；简单定时提醒或只读核查走独立轻量跟进（`timers`），异步调研与周期兴趣巡检通过自然语言一句话直接创建或调整，取消整数美元预算填表、`项目@版本` 必填与草稿审批门。
3. **前台实时流式，后台结果优先**：Web 前台交互对话保持实时增量 Markdown 流式输出；后台委托、跟进与沙盒任务不推送流式草稿，统一在完成后优先呈现正稿与产物，将执行轨迹默认折叠在下方。
4. **护栏结构化与后台化**：大文件内存防爆、无感上下文压缩、容器资源限额、SSRF 代理拦截、每日后台安全上限全部在后台静默守护；外部不可信内容采用结构化只读污点锁而非脆弱正则，仅在真正需要人工确认、补充关键偏好或浏览器扫码/过人机验证时以非阻塞卡片温和提示。
5. **单 Key 开箱闭环**：仅配置 1 个主对话模型服务密钥，即可跑通对话、看图、免配置联网搜索、本地多语混合语义记忆、视频抽帧与语音转写、轻量跟进与异步委托全部闭环。

---

## 2. 能力边界：对比 Hermes / OpenClaw 的精确切口

参考业界全能型 Agent 平台（Hermes、OpenClaw），其代码膨胀主要来自 25+ 聊天渠道、多租户设备权限、插件商店、IDE 编程套件与多 Agent 看板编排。Aide 严守单用户自托管切口，只做深私人助手真正高频依赖的闭环：

| 维度 | Aide 必须做穿的闭环范围（In-Scope） | 明确不做的防膨胀与安全红线（Out-of-Scope） |
|---|---|---|
| **多模态与资料输入** | 支持图片、视频（MP4/WebM）、音频、PDF、Office（DOCX/XLSX/PPTX）、CSV/JSON、Markdown 与代码大文件（单文件上限 256 MiB，上传与拆解内存平稳） | 不做音视频生成/剪辑工作站；不做多用户共享网盘体系 |
| **外部世界感知（浏览器）** | 内置受控持久化浏览器 + 免配置默认搜索引擎；支持动态网页与小红书、Bilibili 等个人站点扫码登录态采集与远程降级 | **严禁未经用户明确授权自动执行外部不可逆写操作**（通过统一 `PreToolUse` 权限引擎与两阶段 Auto Mode 分类器裁决，物理清退 42 条写操作正则护栏，仅保留结构化密码框守卫）；**严禁破解或绕过任何验证码/人机校验** |
| **执行环境（Sandbox）** | 内置受控 Linux 容器沙盒（Docker / OrbStack），默认零出网（`egress: 'none'`），按需走受控域名白名单或人工审批，处理大文件、表格、文档与音视频并产出图表与报告 | **严禁开放宿主机裸 Shell 与 `$HOME` 读写**；**`sandbox/proxy.ts` 保持纯 SSRF 与域名白名单防火墙，严禁向容器出网注入用户凭据**（宿主侧外部凭据统一隔离在 `<home>/credentials.secret` `CredentialVault`）；缺容器运行时优雅降级，绝不回退宿主机裸跑脚本；不做 IDE 插件 |
| **上下文与长期记忆** | 网关无关的多代抗腐化无感压缩（`compact` / `compaction_epochs`）+ 跨 256 轮/长尾切片混合 `session_search` 与多文档 `list_library(query)` 片段定位；分层索引优先记忆（800 字置顶核心 + 封闭类目冻结目录 `I1_closed_cat` + 跨平台 `bge-base-zh-v1.5-q8` 门控 RRF + 跨平台三态 fail-closed 槽位校验）+ 证据链 `memory_evidence` + Dreaming v2 + `task_progress`/`reported_items` 账本 + 结构化只读污点锁 + 可选云端 `/embeddings` 与 `/rerank`（分语料显式同意、超时 fail-open） | 不依赖单厂商有状态 Thread 接口；不做聊天流记忆审问弹窗；禁止外部网页或模型推断静默篡改 `owner` 核心画像；禁止再引入正则护栏特判；绝不伪造哈希向量参与语义投票 |
| **主动性、轻跟进与委托** | 支持独立轻量跟进提醒（零模型 `remind` / 只读 `check`，支持后台链式跟进 `chain_depth <= 3`）、一次性异步委托、周期主动巡检（`NO_REPLY` + 默认安静门槛校准 + 首次快照豁免 + 跨运行 `reported_items` 去重）与前后台统一非阻塞 `deferred_calls` 人工确认 | **不做无订阅依据的 24×7 无目标自主游荡心跳**；不开放外部 Webhook 入站端点 |
| **触达与交互入口** | 响应式 Web 主工作台 + 免公网 IP 的**飞书机器人（官方长连接）**与 **Telegram Bot（长轮询）**双向互通，经统一 `event_inbox` 与 `outbox` 协同 | 不堆砌 20+ 聊天平台矩阵、不做多 Bot 群聊/人格市场、不做插件商店、不做多 Agent 看板与多租户 |

---

## 3. 产品信息架构与交互规范（UI / UX 闭环）

### 3.1 Web 全局信息架构（四栏左侧导航 + 单层顶栏 + 单一右侧工作分栏）
Web 端采用**左侧可折叠导航栏 + 单层统一顶栏 + 中央工作区 + 右侧按需展开的单一工作分栏（通过 `浏览器 | 产物` 双标签同栏切换，绝不并列双右栏）**：

1. **置顶「主对话（Main Session）」**
   - 唯一常驻私人助手流，与手机端飞书 / Telegram 私聊**双向实时同步**（IM 突发短消息合批入站、后台交付与跟进结果统一汇合）。
2. **`+ 新话题` 与独立话题列表（Side Threads）**
   - 随时新建独立话题围绕专项文档或独立议题深度探讨，与主对话共享资料库与长期记忆但短期上下文彼此隔离；顶栏提供全局「搜索记录」与多轮持续生效的「无痕」开关（开启后不读写个人记忆，派生的后台通知脱敏隐藏标题正文且绝不外发 IM）。
3. **「委托与产物（Delegations & Artifacts）」**
   - **提醒与跟进**：独立展示一次性轻量跟进的触发时间、模式（`准时提醒` / `自动跟进`）、状态徽标与一键取消。
   - **进行中与周期巡检**：展示后台委托约定版本、执行规律、巡检健康状态（含静默检查计数与连续 3 次读取失败提示），操作行收敛为「立即执行」「修改」「暂停 / 恢复」「结束委托」「删除委托」，支持周期交付「有用 / 没用」评价。
   - **产物库（Artifacts）**：集中沉淀所有由后台委托或对话沙盒生成的版本化正式成果；删除来源委托后产物仍持久保留。
4. **「资料与记忆（Library & Memory）」**
   - **统一资料库**：上传（≤256 MiB）、新建与编辑 Markdown 笔记、无损下载与受引用保护（HTTP 409）的删除。
   - **分层个人记忆面板**：分栏展示「核心画像（标出 `/ 800 字` 预算与 `.dream-status` + `立即整理记忆` 按钮）」与「情景与外部线索」，支持状态筛选胶囊（`全部`/`生效中`/`已取代`/`已过期`/`已遗忘`）、类目徽标、来源证据链折叠、`持久留存 / 30天自然衰减` 区分提示，以及单条新增、编辑、提升为核心画像、设置有效截止日、纠偏、遗忘、撤销与单条物理删除。
   - **受控浏览器登录态**：集中管理小红书、Bilibili、知乎、GitHub 及自定义站点登录态，支持一键在右侧实时浏览器分栏扫码登录或清除站点 Cookie。
5. **底部「设置（Settings）」**
   - 九项目录锚点：连接模型、助手身份、双向消息通道（6 位动态配对码 + 飞书/Telegram 表单）、联网搜索（免配置默认 + 可选 Tavily）、检索与精排（如实状态徽标、三语料覆盖率、本机默认 `bge-base-zh-v1.5-q8` + 可选云端 `/embeddings` 与分语料外发同意 + 折叠 `/rerank` 精排与 Cloud STT + 遗忘/删除边界说明）、容器沙盒状态检测、备份与恢复说明、通知与免打扰（含 `默认安静门槛` 预设芯片 `宽松 0.45` / `平衡 0.65` / `严格安静 0.80`），以及脱敏运行诊断（展示运行三终态 `runOutcomes`、分渠道投递 `outboxBySurface`、记忆整理与账本计数 `dreaming`、缓存命中率与 WAL 概况）。

### 3.2 对话输入区与消息流交互规范
- **统一全能输入区**：单一 `+ 添加` 按钮、全窗口拖拽与剪贴板粘贴；选中文件/媒体后展示清爽预览胶囊，按回车立即发出。
- **前台实时流式 vs 后台结果优先**：
  - 前台对话（`kind='chat'`）流式期间实时增量渲染 GFM Markdown、代码高亮与表格，`思考与执行轨迹` 位于正文上方并在结算后自动折叠；支持停止生成、原地编辑重发、重新生成、划词引用追问以及回答下方的「这一轮的记忆」透明溯源与一键撤销。
  - 后台交付（`kind='task'`，含委托、跟进与后台沙盒）运行中仅在顶栏胶囊与简报展示轻量运行态，不刷流式草稿；交付完成后在对话流先呈现完整正稿与产物卡片，下方附默认折叠的执行轨迹。
- **非阻塞交互卡片**：
  - 首轮（`round = 0`）缺少关键约束时渲染 `确认关键偏好` 多题单卡澄清（不预选推荐项，底部输入框全程可用）。
  - 污点高权限审批（`taint_approval`）、中途澄清（`round > 0`）与桌面浏览器人工接管（`browser_takeover`）统一渲染为非阻塞 `待确认操作`（`DeferredCallCard`），挂起期间立即释放话题 Worker，用户可继续发新消息或一键批准/拒绝。
- **平滑时间线分页**：默认挂载最近 60 轮并随上翻自动增量加载（保持阅读锚点不漂移），跨 ≥6 小时插入日期分隔线，支持搜索定位窗口外历史轮次。

### 3.3 统一委托、跟进与产物（Artifact）交互闭环
- **一句话委托与跟进**：干净轮次直接调用 `create_delegation` 或 `set_followup_timer` 生效（时间线内挂载轻量回执卡跳转管理页）；受外部不可信内容或同话题污点历史影响时自动升级为非阻塞 `待确认操作` 卡片，展示清洗后的条款、参数、涉及网址及将被取代的对象，批准后按冻结参数生效。
- **跨端人工接管与远程降级**：桌面 Web 在线遇登录墙或验证码时，通过 `deferred_calls(kind='browser_takeover')` 非阻塞挂起当前轮并在右侧滑出「受控浏览器」分栏（同话题并发浏览自动分配 `:alt:<uuid>` 隔离标签页），人工在 `<canvas>` 完成后点「交还并继续」同页续采（服务重启后提示重开或改用公开搜索）；手机 IM 远程或后台无人值守时立即降级走公开搜索交付保底结果，并在 Web 端登记待重登提醒。
- **统一 Artifact 阅读与跨端交付**：点击产物卡片在右侧非模态分栏展开阅读器，动态生成标题目录、渲染图文表格与受 CSP 隔离的 SVG，支持多轮追问、修订生成 `v2` 并保留旧版及下载；飞书与 Telegram 自动投递富文本摘要与原文件附件。

---

## 4. 五大核心技术架构（Technical Kernel 闭环）

### 4.1 内核一：磁盘指针媒体总线与大文件内存控制（Disk-Pointer Media Bus）
1. **流式分块落盘与内容寻址**：所有来自 Web 或飞书/Telegram 的附件（单文件上限 **256 MiB**）流式落盘并计算 SHA-256，内存 `messages[]` 与 SQLite 严禁内联大文件原始字节，一律持轻量 `MediaRef` 指针；>100 MiB 上传与拆解时 Node RSS 峰值增量控制在几十 MiB 级。
2. **多模态分级消费**：
   - **图像（默认原生视觉 + 最近 3 轮保留 + 无视觉回退）**：缩放后直传大模型多模态接口并完整保留全部工具与记忆；同一话题内最近 **3 轮**（`ACTIVE_MEDIA_TURNS = 3`）媒体在后续追问中保持可见，更早媒体自动归档为文本指针以保护 Prompt Cache（编辑归档轮次重放受 `64 KiB` 预算约束）；纯文本模型返回 HTTP 400/415/422 时同轮自动回退本机 Vision 识字重试。
   - **音视频按需拆解（`inspect_media`）**：入库快速读取容器头分辨率与时长；模型调用 `inspect_media`（支持 `start_sec`）由隔离 `ffmpeg` 抽取 3×3 关键帧拼图并提取 16 kHz 单声道音轨转写；在 Linux 等无本地离线语音转写环境时以结构化状态区分无音轨、音轨提取失败与转写不可用（绝不将提取失败误报为「静音媒体」），并支持在设置页选配云端 Whisper 兼容 `/audio/transcriptions` 接口。
   - **文档与资料库片段检索（`list_library(query)` / `file_read` / Spillover）**：PDF、Office、CSV/TSV、JSON、Markdown 与代码支持后台惰性确定性 C2 上下文滑窗切块（420/80 字，受单文件 ≤2 MiB / ≤500 块与资料库总计 ≤20,000 块硬上限保护，超限标 `partial`），通过 `list_library(query)` 直接语义+词面定位跨文档相关段落及精确偏移（带 `external_untrusted` 污点锁与 Canonical Domain Veto 实时核验），再用 `file_read(offset)` 跳读完整条款或只读挂载至沙盒 `/inputs`；单次工具输出超 `30,000` 字符自动完整落盘 `~/.aide/cache/spillover/`，上下文仅保留预览与指针。

### 4.2 内核二：网关无关的无感上下文压缩（`compact`）与同事务全文回查
1. **Prompt Cache 前缀稳定与真实用量锚点**：会话周期内系统提示（含冻结的 800 字核心画像与封闭类目记忆目录 `I1_closed_cat`）与工具 Schema 保持字节级稳定；记录供应商真实 `prompt_tokens` 锚点并叠加保守增量估算，同时按轮次与尝试分账记录缓存读写 Token。
2. **多代抗腐化结构化压缩与缓存分支复用（[ADR 179](./adr/179.md) / [193](./adr/193.md) / [195](./adr/195.md) / [196](./adr/196.md) / [197](./adr/197.md)）**：轮内工具结果采用 T2 不可变首次投影与跑道式批量卸载（生产默认严守 `48,000` 字符硬上限，已冻结结果不原地改写并整批成功再提交以保持轮内 KV Cache 前缀字节稳定；预算耗尽时一次性将旧非结构化结果压为受控首尾预览并重新冻结跑道，结构化 `FitResult` 严守 ADR 162 完整性，服务端旁路 WeakMap 保活真实 `spillover:`/`result_ref=` 回执且绝不提权伪造指针，挂起持久化回执/页脚与视觉降级状态并预留恢复首包预算，OCR 降级统一纳入预算投影防超限与重复识字），超长输出同步登记 7 天有效 `tool_result_refs` 授权回读索引；活跃上下文达 75%（85% 前台兜底）或通过对话页 `.conversation-scroll` 内轻量 `TopicContextBar` 带聚焦引导（`focus`）手动触发时（自动与手动压缩均严格透传无痕标记 `memoryDisabled`，无痕态零个人记忆读写），在后台静默刷记忆并生成持久化 `compaction_epochs` 检查点（`CheckpointState v2` 原位 `[id=... rev=...]` 修订协议、实体与度量维度冲突隔离、否定取消与多句疑问防误触、镜像目标防旧值回流、无模型确定性取消、密钥轮换全字段脱敏 `supersededTexts`、因果引文优先级与过期旧引文清除、四节保留配额 `20%/40%/25%/15%`、代次与产物/执行轨迹导航索引、零助手草稿 URL、分层首中尾抽样；编辑、停止与异常结算统一调用 `resetTopicArchiveInTx` 失效旧代次与成员绑定）。
3. **同话题原地归档与无盲区切片 `session_search`（[ADR 194](./adr/194.md) / [197](./adr/197.md)）**：折叠消息在 SQLite 标记 `compacted = 1` 与 `compaction_epoch_id` 完整保留并同事务维护 FTS5；同时在可重建派生索引 `~/.aide/cache/retrieval/index.sqlite`（与权威主库隔离，备份恢复自动清理重建）中按 420/80 滑窗与零额外 Token 的确定性 C2 元数据前缀索引历史问答全文（彻底消除早期 `LIMIT 256` 与 `.slice(0, 600)` 长回答尾部盲区），所有候选须通过 Canonical Domain Veto 核验状态、无痕边界、时间截止、代次与脱敏摘要；后台 `kind='task'` 默认不进入前台短期上下文亦不传染前台污点锁，仅以一行纯计数提示引导按需回查；模型按需调用 `session_search` 进行跨话题/归档混合检索（`query` 命中同步附带紧凑关联产物版本指针，保真历史 v1 标题/摘要并指明最新 vN）、按 `recent=true` 纯时间倒序浏览、按 `around_turn_id`（支持 `offset` 读取超 12,000 字尾部，并按执行工具白名单与 7 天 TTL 展开受控当轮产物与工具因果证据块，`timer` 严禁读取产物与沙盒回执、严禁经日志旁路回放记忆/文件/产物原文），或按 `result_ref` 在 7 天内授权回读历史工具溢出输出。

### 4.3 内核三：分层索引优先记忆、证据链与 Dreaming v2、跨运行账本及结构化污点锁
1. **分层索引优先记忆与多语种语义检索引擎（[ADR 190](./adr/190.md) / [193](./adr/193.md)）**：
   - **置顶核心画像（≤800 字冻结预算）与缓存纪律**：仅置顶安全禁忌、高重要度（`>=8`）、姓名与常住地等核心条目；纯新增与后台非撤销软取代保持前台热前缀不击穿，通过增量提示送达，仅硬撤销（遗忘/删除/过期/无痕/设置变更）立即驱逐受影响前缀与含对应 `renderedMemoryIds` 的挂起快照。
   - **封闭类目冻结目录（`I1_closed_cat`）+ 面向 Linux 2C2G 的跨平台混合检索引擎（[ADR 194](./adr/194.md) / [197](./adr/197.md)）**：系统提示仅注入服务端固定类目计数 `记忆目录`（零自由文本、零主题键、严格排除 `external_untrusted`）。模型按需调用 `memory_search` / `memory_read`（支持 `category`/`alt_queries`/`include_history`、无活跃命中时的历史防循环提示，以及活跃命中存在可见取代前驱时的无泄漏导航提示与 `include_history=true` 两阶段主命中优先 1 跳前驱附带，异步精排后先重验实时可见性再截断 `limit`），结合词级中文分词 BM25 + 2-gram 兜底 + 精确编号与按需子进程 ONNX 编码器（Linux/跨平台默认 `bge-base-zh-v1.5-q8` 768 维 CLS + 查询指令前缀，并发=1 优先级队列且在沙盒运行时暂停后台回填，空闲 3 分钟自动退出实现 0 MiB 稳态内存；彻底撤销 `fallback:ngram256` 语义投票，缺模型诚实降级 `lexical_only`），以模型无关的 2 通道门控 RRF + `memoryKind` 区分衰减与 MMR 去重融合打分（作用域置顶加权与相关性准入解耦）。支持按语料显式授权（`memory` 默认开、`history`/`library` 独立勾选，无痕对话永不外发）接入云端 `/embeddings` 与 `/rerank` 精排接口（超时/故障 fail-open 回退一阶段粗排，未精排时附保守拒答校准提示）；跨平台城市/人名实体槽校验内置紧凑版本化词典与三态 fail-closed 机制（消除 Linux 无 Apple NaturalLanguage 时的误取代）。
2. **双时间线演化、可撤销证据链与 Dreaming v2（[ADR 193](./adr/193.md) / [196](./adr/196.md)）**：
   - 统一以 `canonicalFactKey` 驱动核心匹配、预览去重与遗忘抑制，写入校验完整数字单元与实体引入/未来待定居住地防线，前台 `remember` 对非保留自定义 `topicKey` 跨轮/跨代覆盖及高重叠核心返回冲突引导 `replaces` / `allow_coexist`，并在 `memory_evidence` 记录冻结证据引文与可撤销多跳合并触发词溯源；`chat.edit()` 以脱敏 `turn_edited` 事件与 `resolveTurnStatementAt` 精确锚定原话提交时刻并统一驱动 Dreaming/Flush 窗口排序。
   - 生命安全禁忌实行 fail-closed 领域单调策略（无脆弱放行正则，覆盖双向食物词重叠与临床反应），冲突变更一律挂起 `DeferredCallCard` 人工确认并由 `canonicalApprovalKey` 永久防拒后重试；挂起提交执行目标集、冲突安全集与遗忘目标双集合 ABA 修订 CAS（遗留缺失快照 fail-closed，经 `DeferredCalls.tla` `1,529,961` 状态形式化验证）。
   - Dreaming v2 Phase A 确定性过期失效并通过 `WITH RECURSIVE` 传递式 SQL 即时隐藏失去直接或间接支撑的综合记忆（排除合并触发词溯源防误过期 `assistant_inferred` 合并）；Phase B 采用 `maxEpisodic=24` / 60s 有界窗口与批加载遗忘抑制索引，支持非槽位显式 `replacesId` 取代、跨轮因果协商核验（完整数字/全角/中文数词与拒绝第三方转述/延迟商议）以及可信情景归纳。
3. **跨运行状态账本**：
   - **`task_progress`**：按 `delegation`/`topic`/`global` 作用域持久化跨运行任务进度，支持乐观锁 `expected_revision`、粘性污点传播与防污染轮次覆盖 `owner` 进度锁。
   - **`reported_items`**：30 天滚动已告知账本（支持 `delegation`/`topic`/`global` 作用域，跟进检查与前台 `reported_check` 共享 `topic` 作用域，优先显式 `source_url`/`event_key` 去重，`remind`/`on_time` 旁路，去重后复核外部读取失败防误计静默），`claim()` 校验过期清理成功与写入 `.changes === 1` 失败关闭。
4. **结构化只读污点锁、统一 `PreToolUse` 两阶段 Auto Mode 权限引擎与非阻塞 `deferred_calls`（[ADR 189](./adr/189.md) / [192](./adr/192.md) / [193](./adr/193.md) / [198](./adr/198.md)）**：
   - 物理删除全部旧正则护栏（含 5 份早期污点正则与浏览器 42 条写操作正则）并纳入 `check-architecture.mjs` 禁单，以单调污点账本（`taint-lock.ts`）与三层统一 `PreToolUse` 权限引擎（`modules/permissions/`）替代：Tier 1 只读工具与 Tier 2 本地受控写入/离线沙盒 0 ms 直通；Tier 3 外部写/联网沙盒/浏览器交互动作先经确定性单调硬锁（污点公网、非白名单域名、密码框），再经推理盲态两阶段 Auto Mode 分类器（剥离助手思考与工具输出，Stage 1 单 token 初筛 + Stage 2 同前缀 CoT 复审，异常 fail-closed，连续 3 次或单轮 20 次拒绝自动升级人工确认）。
   - `deferred_calls` 统一覆盖前台轮次（`owner_kind='turn'`）与后台委托/跟进（`owner_kind IN ('task_run','timer')`，24 小时 TTL，Web 顶栏 `BackgroundDeferredBar` 与 IM 4 位确认码双向审批）；挂起冻结 `(frozen_system, frozen_tools, frozen_messages)` 并持久化 `renderedMemoryIds`、`memoryRevisions` 与 `parentSources`，若冻结前缀内任一核心记忆在挂起期间被遗忘、删除或过期，则恢复前强制撤销冻结前缀、绝不重放旧文本（已由 `DeferredCalls.tla` `2,277,678` 状态形式化验证）。

### 4.4 内核四：受控浏览器与容器 Sandbox 执行环境
1. **受控持久化浏览器（`~/.aide/browser-profile`）**：单实例 `--headless=new` 持久化 Chromium 上下文（`1280×800` 视口、并发上限 2、空闲 5 分钟休眠、CDP Fetch 请求与响应双阶段阻断私网与元数据 3xx 重定向、崩溃标签页自动恢复）。单一 `browser` 工具返回紧凑 ARIA 语义快照与 `[ref=eN]` 引用，浏览器交互动作（点击/填表/上传）经 `inspectActionTarget` 提取 DOM 事实交由统一 `PreToolUse` 与两阶段 Auto Mode 裁决（仅保留非正则结构化 `inputType === 'password'` 守卫）；桌面接管纳入非阻塞 `deferred_calls(kind='browser_takeover')` 并支持 `:alt:<uuid>` 并发标签隔离，远程无人值守自动降级免登录公开搜索。
2. **Linux 容器 Sandbox（Docker / OrbStack）**：按会话懒启动（`--cap-drop=ALL`、`no-new-privileges`、只读根文件系统、非特权 UID、1 CPU / 1 GiB RAM / `pids.max=64`、空闲 15 分钟休眠及孤儿清理）；仅挂载 `/inputs:ro` 与 `/outputs:rw`，严禁挂载 `$HOME` 或 `*.secret`；每运行实行最小权限出网策略（默认 `egress: 'none'`，按需申请 `allowlist` / `public`），由宿主机纯 SSRF 与域名白名单代理在 DNS 解析前拦截（零凭据注入，外部凭据严格留在宿主 `CredentialVault` `<home>/credentials.secret`）；无 Docker 时优雅提示且其余全部能力可用。

### 4.5 内核五：统一事件入箱、非重入有界调度、链式跟进、单一发件箱与默认安静校准
1. **统一 `event_inbox` 与只追加 `runs`/`session_events`（[ADR 187](./adr/187.md) / [198](./adr/198.md)）**：Web、飞书、Telegram、到期定时指针与沙盒完成事件统一持久化入箱。Web 单轮零等待直接执行；IM 突发短文本按 700 ms 滑窗（上限 1,400 ms）合批并严格按 `source_class` 隔离人类输入与定时器；挂起轮次在 IM 端先于合批匹配 4 位确认码，前台 IM 回复与确认提示统一转入单一 `outbox`（已物理删除 `event_inbox.reply_json`）。每次运行写入 `runs` 与只追加 `session_events`。
2. **非重入有界调度与支持后台链式的独立轻量 `timers`（[ADR 188](./adr/188.md) / [192](./adr/192.md) / [198](./adr/198.md)）**：调度器通过零 `await` 的 `emitDue()` 发射到期指针至 `event_inbox`，由非重入 `dispatch()` 结合 `maxSlowConcurrency = 3` 与零模型 `remind` 快车道消费并原子领取。独立 `timers` 承载 `remind`（零模型准时提醒）与 `check`（只读核查），支持前台建单与后台运行链式自设下一跳跟进（血缘追踪、`chain_depth <= 3`、单次最多 2 个、全局上限 20、粘性污点/无痕继承），编辑原提问或暂停/取消父委托级联取消全部活跃子跟进并中止在途执行。
3. **单一 `outbox`、运行三终态与默认安静校准（[ADR 191](./adr/191.md) / [192](./adr/192.md) / [198](./adr/198.md)）**：物理清退 `notification_queue`、`channel_outbox` 与 `event_inbox.reply_json`/`deliverInboxReply`，全部 Web 通知、前台 IM 回复（`kind='im_reply'`）、延迟审批提示与后台跨端交付收敛为单一 `outbox` 表（`surface IN ('web','feishu','telegram')`，表面不可变、单库所有权与 `claim_token` 围栏、同收件人严格串行防分段交错、分段回执与最终结算双重 `unsettled` 本地重放、按 `(channel, recipientId)` 独立并发通道互不阻塞、禁用通道即时撤回与关停排空、DST 安全非滑动免打扰重算、通知标题与正文密钥脱敏、无痕内容绝不外发 IM）。后台运行统一结算为 `delivered` / `silent` / `deferred`，受 `evaluateQuietGate`（默认 `0.65` + 首次基线快照 `initialSnapshot` 豁免 + `notify=false` 归零 + 同修订评价有界校准，`onTime` 准时提醒与三连败健康告警旁路）与 3 次尝试硬上限约束；无模型恢复副本自动等待配置，不白烧重试次数。

---

## 5. 统一领域模型与持久化边界（Schema v4）

当前架构运行在清洁重建的 **SQLite Schema v4**（`V4_SCHEMA_VERSION = 4`，单库 WAL + `~/.aide/` 受控目录）之上；常规启动遇到不兼容的旧版 v1/v2/v3 库（含已退役表/列或旧 `reply_json`）时自动保留全部 `*.secret`，删除旧 `aide.sqlite*`、`cache/retrieval` 与 `deferred-blobs` 并重建干净的 Schema v4 数据库；对高于 v4 的未知未来版本及 `verifyHome` / `restoreBackup` 核验（`verifyExisting: true`）仍严格 **fail-closed** 拒绝且不修改原文件：

| 持久化表 / 目录 | 核心职责与单一事实来源 |
|---|---|
| **`chat_topics`、`turns`（+ `turns_fts`）、`compaction_epochs` & `tool_result_refs`** | 主对话（`id=1`）与独立话题容器、多代结构化压缩检查点代次与成员绑定、可见消息时间线、无痕与污点标记、同事务 FTS5 全文索引、懒回填语义向量及 7 天授权工具输出回读索引 |
| **`event_inbox`** | Web、飞书、Telegram、到期定时指针、沙盒完成与待确认恢复的统一持久准入队列（合批与 `source_class` 隔离，不含旧 `reply_json` 出站列） |
| **`runs` & `session_events`** | 前台轮次、后台委托与跟进运行的统一执行记录及只追加过程日志（触发器禁改删、512 KiB 安全截断与摘要） |
| **`timers`** | 独立轻量跟进提醒（`remind`/`check`、`origin_generation` 代次隔离、后台链式血缘与 `chain_depth <= 3` 约束、`deferred` 挂起状态、3 次重试上限与父级联清理） |
| **`deferred_calls` & `deferred-blobs/`** | 前台轮次与后台委托/跟进（`owner_kind IN ('turn','task_run','timer')`，后台 24h TTL）统一的非阻塞人工确认、中途澄清与浏览器接管冻结快照（含 `renderedMemoryIds` 硬撤销复核）、单消费者 `claim_attempt`、副作用幂等回执与 `0600` 外置图像块 |
| **`attachments` & `artifacts`（+ versions/followups）** | 磁盘内容寻址媒体与统一资料库（`in_library`）及版本化正式交付物与追问历史 |
| **`memories`（+ `memories_fts`）、`memory_evidence`、`task_progress`、`reported_items`、`dream_runs`** | 分层核心/情景记忆与取代链、来源证据溯源、跨运行进度账本、30 天已告知去重账本（含 `topic` 作用域）及 Dreaming v2 运行与处理水位 |
| **`delegations`、`schedules`、`task_runs`** | 异步委托定义、版本化修订、计划版本与 3 次上限执行尝试（含 `'deferred'` 挂起态与 `attempts < 3` 硬守卫） |
| **`outbox` & `inbox_notifications`** | Web 通知、前台 IM 回复（`kind='im_reply'`）、延迟确认提示与后台跨端交付的唯一可靠出站队列与站内通知视图（含免打扰与默认安静门槛偏好） |
| **`credentials.secret`（`CredentialVault`）** | 宿主侧受保护凭据库（`0600`、`O_NOFOLLOW`、全局 `SECRET_TRIPWIRE` 监控、严禁挂载容器或进入备份） |

**工程、形式化与备份约束**：
- 保持 TypeScript Strict、Node.js 模块化单体、`packages/contracts` Zod 共享契约、`/api/private/progress` 七域增量 SSE、`dependency-cruiser` 与 `check-architecture.mjs` 零违规校验（永久封禁已退役正则护栏、浏览器写操作正则、`reply_json`/`deliverInboxReply`、`extraTools` 抛出限制与旧队列路径）。
- 五套 TLA+ 形式化模型（`scheduler-control`、`inbox-batch`、`timer-inbox`、`deferred-calls`、`outbox-dispatch`）纳入 `npm run verify` 与 [formal/manifest.json](../formal/manifest.json) 指纹锁定。
- 一致性备份（`npm run backup` / `restore`）原子覆盖上述全部 v4 表、磁盘附件、产物与 `deferred-blobs/`（逐文件 SHA-256 校验），硬性排除所有 `*.secret*`（含 `credentials.secret`）、`browser-profile/`、`cache/` 并清除快照中的 `pairing:code` 与 `pairing:failures:*`，恢复前零模型配置时不消耗委托重试次数。

---

## 6. 端到端闭环验收标准

所有能力均从真实用户入口（Web 工作台与飞书/Telegram 双向通道）及隔离临时目录端到端验证：

1. **多模态与大文件直觉闭环**：粘贴任意截图直接回车，助手看图同时调用联网与记忆，最近 3 轮持续可见，纯文本模型自动回退本机识字；上传 >100 MiB 视频或大型 PDF/Excel，服务内存平稳，助手通过抽帧/转写/脚本解析给出准确结论。
2. **长会话无感 `compact` 闭环**：多轮大工具输出触发自动压缩后用户零打断，追问最早轮次精确锚点或细节时通过检查点或 `session_search` 准确答出。
3. **索引优先记忆、Dreaming 与结构化污点锁闭环**：800 字置顶核心与按需 `memory_search` 兼顾高改写召回与低上下文开销；干净轮次自动执行且校验对称极性原话一致；接触外部网页或污染历史后高权限操作自动升级非阻塞确认卡（拒绝零改写、批准保留冻结前缀），Dreaming 自动归并保留取代链且绝不被外部线索污染。
4. **受控浏览器非阻塞接管与远程降级闭环**：桌面端遇登录墙或验证码在右侧分栏非阻塞接管并支持同话题并发对话，交还后同页续采产出 `Artifact`；手机 IM 或后台无人值守自动降级公开搜索交付保底结果。
5. **沙盒安全隔离与优雅降级闭环**：容器无法访问 `$HOME`、`*.secret` 与内网私网，代理零凭据注入，`/outputs` 产物自动回传；停止 Docker/OrbStack 后其余全部能力可用且给出清晰提示。
6. **统一入箱/出箱、轻量跟进与默认安静闭环**：IM 突发短消息自动合批、Web 零等待；轻量跟进独立运行不建重型委托；周期巡检在无变化、低于安静门槛或已告知重复时零打扰静默，支持评价反馈校准，后台交付结果优先，Telegram 阻塞不拖慢 Web 与飞书。
7. **跨原语崩溃恢复、形式化与实机视觉验收闭环**：五原语联合崩溃、备份、恢复与二次重启零重复分段投递、零第 4 次委托尝试、零无痕外泄、零密钥泄露；5 套 TLA+ 与破坏守卫校验、`npm run verify`、宿主机浏览器套件及 `verify-aide`（60 组多视口双主题零违规）全部通过。
