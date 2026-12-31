# Aide v2.0｜旧包袱清退与产品技术双闭环实施路线图

**基线日期：2026-12-20（2026-12-31 补录跨平台检索、多代压缩与 Schema v4 Anthropic 内核收敛收口）· 配套规格：[Aide-Spec.md](./Aide-Spec.md) · 总纲决策：[ADR 165](./adr/165.md) / [ADR 186](./adr/186.md) / [ADR 198](./adr/198.md) · 验收对账：[ADR 192](./adr/192.md)–[ADR 198](./adr/198.md)**

> **当前实施状态（2026-12-31）**：第一阶段 v2.0 清淤与 M1–M6（[ADR 166](./adr/166.md)–[185](./adr/185.md)）、第二阶段 Schema v3 常驻运行内核重构（Slices 1–6，[ADR 186](./adr/186.md)–[192](./adr/192.md)）、第三轮长期记忆/跨平台检索/多代抗腐化压缩深化（[ADR 193](./adr/193.md)–[197](./adr/197.md)）以及第四轮对照 Anthropic 英文一手规格的 **Schema v4 内核收敛（PR-1 至 PR-6，[ADR 198](./adr/198.md)）**均已在宿主机通过全量门禁、5 套 TLA+ 形式化模型与 `verify-aide` 实机验收。下文保留历史实施脉络，并在第 4–6 节记录各阶段收口明细。

本路线图替代已归档的 v1 开发任务书与票据列表（见 [docs/archive/v1/](./archive/v1/README.md)），明确规定：**必须彻底清退哪些早期实验特判与反直觉交互**、**如何将已有离线实测原型转正接入生产**，以及按 **M1–M6 六个可独立验收的闭环阶段**推进重构。

---

## 1. 旧版硬编码特判与反人类交互清退清单（Deletion & Consolidation Matrix）

在叠加新能力前，遵循「先做减法清淤，再在干净底座上建闭环」原则，以下旧模块与 UI 控件明确进入清退/重写范围：

### 1.1 服务端非 LLM 特判与双轨分裂模块清退（`apps/server/src/modules/*`）
| 现存模块 / 逻辑 | 存在的问题 | v2.0 处置动作 |
|---|---|---|
| `modules/jobs/`（岗位匹配） | 0 次 LLM 调用，仅支持 Greenhouse/Lever JSON + 中文双字词组硬重叠匹配 | **彻底删除专用模块**；求职追踪统一收归通用 Agent 委托 + 受控浏览器 + 资料库能力 |
| `modules/tracking/`（版本追踪） | 0 次 LLM 调用，仅轮询 GitHub Releases JSON + 关注词 `includes` 字符串匹配 | **彻底删除专用模块**；技术动态与项目追踪统一收归周期兴趣巡检委托 |
| `modules/observations/` 硬编码 Schema | 强绑招聘列表与 GitHub 发布列表两种 JSON 结构，普通网页一律报错 | **降级重构为通用网页/信息源快照指纹辅助库**，供受控浏览器与周期委托做增量变化对比 |
| `modules/history/` 中 `historyResolver.ask` 与 `history_decisions` | 点气泡 `引用` 进入 `historyMode` 完全不调大模型，硬套「未记录为接受或否决」字符串模板；`rebuild()` 为空桩；`记录决定` 无任何下游消费 | **删除 `historyMode` 非 LLM 回复分支、`history_decisions` 表及 `rebuild` 空桩**；保留并升级同事务全文检索能力服务于 `session_search` 工具 |
| `modules/research/` 强代码约束壳 + `delegation/` 正则拦截 | `delegations.propose` 正则拦截绕过大模型；`引用为委托` 只读提问忽略回答并强塞 `$0` 源码研究草稿；验收硬卡代码扩展名与 `[SDK]/[应用]` 标签 | **废除正则拦截与独立源码研究壳**；与 `chat.runDelegation` 合并为**单一通用 Agent 委托执行引擎**，报告产出统一走 `Artifact` 模块 |
| `modules/chat/index.ts` 带图断工具与默认 OCR | 附图轮次写死 `tools: []`、`memoryScope: null`；默认走 macOS Swift Vision 识字并替换系统提示词；下一轮丢弃图片上下文 | **彻底移除工具/记忆封锁与默认 OCR 降级**；改为默认多模态视觉直传 + 多轮保留 + 8 张阶梯批次淘汰 |
| `modules/materials/` + `resources/` + `attachments/` 三套孤岛 | 纯文本资料（默认 `allowModel=false` 且含无人调用的 `material_references`）、冻结源码目录快照、仅存本机不可读视频三套存储互不相通 | **三合一重构为 `media`（磁盘指针媒体总线 + 统一资料库）**，上传默认立即可供模型按需消费 |

### 1.2 Web 前端反人类交互清退清单（`apps/web/src/*`）
| 现存前端组件 / 交互 | 存在的问题 | v2.0 处置动作 |
|---|---|---|
| 单一无限时间线 + 删掉「新建话题」 + `查看更早的 60 轮` 断层按钮（`Chat.tsx` / `useTimeline.ts`） | 无法手动隔离无关对话，靠 6 小时沉默硬切；翻历史出现手动分页断层按钮 | **重构为左侧栏「置顶主对话（同步 IM）+ `+ 新话题` 独立话题列表」** + 平滑虚拟滚动加载 |
| 流式输出裸露 Markdown 源码（`Chat.tsx`） | `writing` 态用纯文本 `<div>` 渲染，生成完才解析 Markdown | **改为流式全程增量渲染 Markdown、代码高亮与表格** |
| 输入框 4 抽屉分裂 + 贴图劫持发送按钮（`Chat.tsx` / `AttachedImage.tsx` / `Attachments.tsx`） | `+ 资料` 内嵌 4 字段数据库表单、`附件` 暴露文件头字节调试信息与 `只引用信息` 陷阱、贴图后发送键变成 `查看附图` 需点两次 | **全部砍掉**；重做为**单一 `+` 号 + 全窗口拖拽 + 粘贴上传**，上方显示清爽缩略图/文件卡片，回车即发 |
| 气泡下方 4 按钮与顶部历史口径面板（`Chat.tsx`） | 非 LLM `引用`、无视回答的 `引用为委托`、逼用户打卡的 `记录决定`、顶部 `历史引用与时间口径 / 重建历史索引` | **全部移除**；替换为**复制、重新生成、编辑重问、划词引用追问**及可折叠的「工具/记忆溯源胶囊」 |
| 10 步法务合同式委托面板（`Agreement.tsx` / `Schedule.tsx` / `Resources.tsx` / `Observations.tsx` / `JobPanel.tsx` / `TrackingPanel.tsx`） | 整数美元预算必填、`项目@版本` 必填、手动勾外部模型处理、自我修订二次确认、暴露秒级轮询与 `purpose` 枚举、写死招聘/框架预设 | **整套表单推倒重做**；对话自然语言一句话创建/调整委托（流内极简自然语言约定卡），`委托与产物` 页仅展示清爽任务状态与产物入口 |
| 僵化报告阅读器（`ReportReader.tsx`） | 写死三节目录名导致点击失效、`img: () => null` 吞掉所有图片、必须先划词才能追问、追问结果裸打 `<pre>` | **重做为右侧分栏 `ArtifactDrawer`**：动态提取真实标题目录、完整渲染图文图表、支持自由多轮追问与版本切换 |
| 记忆审问气泡与范围清空炸弹（`MemoryReview.tsx` / `Memories.tsx` / `Notifications.tsx`） | 聊天流插入无法关闭的记忆盘问卡；每张记忆卡挂着清空全范围按钮；点开顶栏通知抽屉瞬间吞掉首页简报 | **删除 `MemoryReview.tsx` 与范围清空炸弹按钮**；在 `资料与记忆` 页提供直观单条增删改，统一通知已读逻辑 |

---

## 2. 已有离线实验资产转正映射（`experiments/*` → Production）

仓库前期积累的以下高价值实测原型不再停留在离线脚本，按规格书正式收编进生产内核：

1. **流式分块上传与轻量媒体头跳读**（`experiments/attachments/`，ADR 136/154/155）→ 接入 `modules/media/`，保障 >100MB 视频/大文件上传 RSS 增量 <40MB，秒级提取图片尺寸与视频时长元数据。
2. **隔离 `ffmpeg` 均匀时间抽帧与快速中止**（`experiments/frames/`，ADR 156）→ 升级并与本地语音转写整合为生产级 `inspect_media` 媒体拆解管线。
3. **Docker 容器配额、SQLite 写锁归属与孤儿容器自毁看门狗**（`experiments/sandbox/`，ADR 157/158/159）→ 扩展 `/inputs:ro` + `/outputs:rw` 双目录挂载与宿主机受控 HTTP/HTTPS 代理，转正为 `modules/sandbox/`。
4. **独立进程组 Chromium 超时强杀与并发调度队列**（`experiments/browser/` + `experiments/schedule.mjs`，ADR 140/141）→ 结合持久化 `~/.aide/browser-profile` 与 ARIA Role Snapshot `[ref]` 提取器，转正为 `modules/browser/`。
5. **`better-sqlite3` 原子租约与并行工具回执崩溃恢复**（`experiments/sqlite/` + `experiments/pi/`，ADR 004/005/020）→ 继续作为统一会话 FIFO 队列与后台委托 `Run/Attempt` 的持久化基石。

---

## 3. 分阶段闭环实施里程碑（M1 – M6）

每个阶段均以**用户可直观体验到的端到端产品闭环**作为出口标准，严禁出现“后端写了半截、前端挂着死按钮”的半成品状态。

### M1 · 历史清淤、新 Web 信息架构与原生多模态对话闭环
- **核心任务**：
  1. 下线 `jobs`、`tracking`、`historyMode` 非 LLM 回复、`history_decisions`、正则委托拦截及旧 10 步委托表单与调试按钮。
  2. 落地全新 Web 左侧导航栏（`主对话`、`+ 新话题` 列表、`委托与产物`、`资料与记忆`、`设置`）、流式实时 Markdown 渲染、消息编辑/重生成/划词追问、多轮生效的顶栏无痕会话。
  3. 落地 `MediaBlob` 磁盘指针媒体库与统一输入区（单一 `+` 号 + 全屏拖拽 + 粘贴）；图片默认 `<=1568px` 视觉直传、不断工具与记忆、多轮保留与 8 张阶梯批次淘汰（无视觉模型自动回退识字）。
- **验收出口**：贴入任意图标/界面截图直接回车，助手能看图同时调用联网与记忆回答，连追问 3 轮不断片；切换话题与流式排版丝滑对齐主流成熟产品。

### M2 · 容器 Sandbox、大文件/音视频拆解与统一 Artifact 闭环
- **核心任务**：
  1. 将 `experiments/sandbox` 转正为会话级 Docker/OrbStack 容器管理器（`cap-drop=ALL`、资源配额、`/inputs:ro` + `/outputs:rw`、宿主机受控安全代理出网、空闲 15 分钟休眠、无 Docker 优雅降级提示）。
  2. 接入 `sandbox_exec` 与 `file_read` 工具，打通 PDF、Office（DOCX/XLSX）、CSV 及 >100MB 大文件挂载按需解析，落地 >30K 字符工具输出自动溢出落盘（Spillover）。
  3. 将 `experiments/frames` 转正并集成语音转写（内置本地语音转写兜底 + 可选云端 STT），打通 MP4/WebM 视频关键帧 + 字幕理解。
  4. 落地右侧分栏 `ArtifactDrawer` 阅读器与 `Artifact` 版本化存储（动态标题目录、内嵌图片图表渲染、自由多轮追问修订与下载）。
- **验收出口**：拖入 100MB+ 视频或复杂 PDF/Excel 表格，服务内存不暴涨，助手能准确总结视频画面与语音内容、运行 Python 产出分析图表并在右侧 Artifact 抽屉预览下载。

### M3 · 网关无关无感 `compact` 与双层混合记忆内核闭环
- **核心任务**：
  1. 实现真实 `prompt_tokens` 水位锚点、System Prompt / 工具列表会话期字节稳定不变量、以及两级无感压缩（Cache-TTL 旧工具大输出卸载 + 75% 水位/空闲后台预计算结构化检查点摘要 + 压缩前静默 Memory Flush）。
  2. 实现同会话 ID 原地压缩切换、同事务 SQLite FTS5 + 双字索引归档，以及内置 `session_search` 跨压缩代际检索与上下文展开工具。
  3. 重构双层记忆系统：常驻冻结 `Core Profile`（支持 `topic_key` 原位取代）+ 带 `TTL`/30 天半衰期的 `Episodic & World Memory`；内置轻量本地多语 ONNX Embedding 模型开箱混合召回（字面 + 向量 + 时间衰减 + MMR）；落地 SQLite `origin` 列外部网页不可信污点隔离。
- **验收出口**：单主模型 Key 零额外配置下，中文同义改写提问精准召回深层偏好；经历多次自动压缩后用户零打断，追问最早期具体数字/URL/约定仍准确无误；外部恶意网页内容无法改写 `owner` 核心画像。

### M4 · 受控持久化浏览器（含小红书/B站登录态）与免 Key 联网搜索闭环
- **核心任务**：
  1. 将 `experiments/browser` 进程组隔离升级为 `~/.aide/browser-profile` 专属持久化浏览器池（并发上限 2、空闲 5 分钟休眠、私网 SSRF 封锁）。
  2. 实现面向大模型优化的单一 `browser` 语义工具（紧凑 ARIA Role Snapshot + `[ref=e12]` 元素引用 + 动作后内联返回新页面快照 + `<untrusted_web_content>` 隔离包装）。
  3. 落地内置免 Key 默认联网搜索（Tavily 改为可选加速项）。
  4. 在 `资料与记忆` 页提供站点登录态管理面板，打通桌面端扫码/验证人工接管流与远程无人值守时的公开渠道自动降级保底逻辑。
- **验收出口**：扫码登录一次小红书与 B 站后，一句话“结合我平时喜好规划这周末周边去哪玩”，助手能自动跨站检索采集并交付图文并茂的周末方案 Artifact；模拟未登录且无人值守时自动降级公开搜索先给保底方案，绝不死锁。

### M5 · 统一委托引擎、有源主动巡检与飞书/Telegram 双端互通闭环
- **核心任务**：
  1. 彻底统一前台异步任务与周期订阅为单一 `Delegation` + `Run/Attempt` 引擎（一句话创建/修改、流内极简自然语言约定卡、后台每日调用次数安全护栏）。
  2. 打通有源兴趣巡检写 `Episodic & World Memory` 链路与 `NO_REPLY` 零打扰静默协议。
  3. 实现 `session:main` SQLite 持久化准入队列（Durable Turn FIFO），内置**飞书长连接机器人（WebSocket 免公网 IP）**与 **Telegram Bot（长轮询免公网 IP）**双向通道，支持跨端收发文字、图片、文件及投递 `Artifact` 成果。
- **验收出口**：手机飞书/Telegram 发图片或交代周末规划/新闻盯盘，Web 主对话实时同步显示并执行，完成后手机端直接收到结构化报告卡片与文件；无新动态的周期巡检保持安静不刷屏。

### M6 · 全链路压测、崩溃恢复回归与一致性备份升级
- **核心任务**：
  1. 编写覆盖上述 6 大端到端用户闭环的自动化集成与真实模型冒烟测试套件。
  2. 验证大文件并发上传、浏览器/容器进程强杀恢复、服务重启后未完委托与 IM 队列幂等接续。
  3. 升级 `backup` / `restore` 工具覆盖新版 `MediaBlob`、双层记忆向量库与 `Artifact`（默认排除 `*.secret` 与 `browser-profile` 敏感 Cookie）。
- **验收出口**：`npm run verify` 全绿通过，长稳内存、恢复一致性与备份迁移全部达标，作者本人可全天候在桌面 Web 与手机 IM 上将其作为主力私人助手日常使用。

---

## 4. 第二阶段：常驻运行内核深度重构（Schema v3 · Slices 1–6，已完成）

在 M1–M6 跑通产品闭环的基础上，参照 Anthropic *Building always-on agents* 架构原则，以「更深，而非更庞大」为目标，在保持单用户自托管红线（不扩多租户/插件商店、不开放外部 Webhook、沙盒代理零凭据注入）前提下，完成六轮垂直切片重构与形式化收敛（总纲见 [ADR 186](./adr/186.md)，前后指标总对账见 [ADR 192](./adr/192.md)）：

| 切片 | 落地范围与架构演进 | 形式化模型与验收文档 |
|---|---|---|
| **Slice 1** | 清洁重建 Schema v3（旧库 fail-closed，保留 `*.secret`）、统一 `event_inbox`（IM 700 ms/1,400 ms 突发合批、Web 0 ms、`source_class` 隔离）、只追加 `runs`/`session_events` 与 v3 备份恢复 | `formal/inbox-batch`（45,025 状态）· [ADR 187](./adr/187.md) |
| **Slice 2** | 调度器解耦为零 `await` 的 `emitDue()` 指针入箱与消费时原子领取；新增独立轻量 `timers`（零模型 `remind` / 只读 `check`）与 Web「提醒与跟进」面板 | `formal/timer-inbox`（14,417 状态）· [ADR 188](./adr/188.md) |
| **Slice 3** | 物理删除 5 份旧正则护栏文件（1,661 行）并纳入架构禁单，改用 61 行结构化只读污点锁与非阻塞 `deferred_calls`（统一污点审批、中途澄清、浏览器接管与 IM 4 位确认码，`0600` `deferred-blobs/`） | `formal/deferred-calls`（95,739 状态）· [ADR 189](./adr/189.md) |
| **Slice 4** | 分层索引优先记忆（≤800 字置顶核心 + 纯计数冻结目录 + 按需 `memory_search`/`memory_read`）、`task_progress` 与 30 天 `reported_items` 账本及全自动两阶段周期 Dreaming | `experiments/always-on-eval` 召回/开销/防投毒评测 · [ADR 190](./adr/190.md) |
| **Slice 5** | 物理清退 `notification_queue` 与 `channel_outbox`，收敛为单一 `outbox`（按收件人独立并发、`claim_token` 与双重 `unsettled` 重放、无痕隔离、DST 安全免打扰）、运行三终态、结果优先后台视图与默认安静门槛 `0.65` 校准 | `formal/outbox-dispatch`（8,441,478 + 31,101 状态，8/8 破坏守卫）· [ADR 191](./adr/191.md) |
| **Slice 6** | 跨切片红队审计 14 项缺陷与对称极性核验闭环（历史污点审批、自取代前缀保真、`parentSources` 复核、`origin_generation` 代次隔离、显式 `mark_reported` 优先去重、抽取式合并、写入行数回滚、配对码备份清除与缺模型不烧重试），落地 35 用例混沌收敛套件与 `verify-s6` 60 组零违规验收 | 5 套 TLC 合计 8,628,451 状态 + `tools/always-on-chaos-convergence.test.ts` · [ADR 192](./adr/192.md) |

---

## 5. 长期记忆与长上下文深化（Slices A–D · ADR 193，已完成）

在 Schema v3 五原语底座之上，先建立真实模型纵向失败基线并与 Codex 独立盲写、交叉红队及原型裁决，围绕「长期记忆」与「长上下文」四轮垂直切片落地深化并闭环 Codex `xhigh` 红队审计 8 项 P1 与 12 项 P2（详账见 [ADR 193](./adr/193.md)）：

| 切片 | 核心深化内容 | 验收证据 |
|---|---|---|
| **Slice A** | `projectRecentContext` 隔离 `kind='task'`（消除后台污点传染与窗口挤占，仅留一行纯计数提示）；`reported_items` 统一 `topic` 作用域、显式 `event_key` 优先与失败关闭清理；`onRevoke` 区分硬撤销与软取代（后台软增核心 95.5% 缓存命中、0 击穿）；挂起恢复核验 `renderedMemoryIds` 并扩展 `DeferredCalls.tla` 重建上下文模型 | `tools/memory-context-slice-a.test.ts` + `DeferredCalls.tla`（195,517 状态、`MUTATION_EXIT=12`） |
| **Slice B** | 新增 `memory_evidence`、`compaction_epochs`、`tool_result_refs` 及备份校验；落地 `remember` 写前冲突候查、跨轮协商对称极性与完整数字匹配校验，以及 Dreaming v2（`WITH RECURSIVE` 传递失效、非双槽取代与原始可信情景综合） | `tools/memory-context-slice-b.test.ts` + 真实模型 Dreaming v2（2/2 跨轮协商 + 1 项 3 情景综合） |
| **Slice C** | `I1_closed_cat` 9 类封闭目录（排除 `external_untrusted`）；`memoryKind` 区分衰减与 `WeakMap` 消除 N+1 读取；按需子进程多语种 ONNX 编码器（空闲退出归零 RSS、4 文件校验、无权重回退 `local:nl300`）；`memory_search` 历史防循环提示 | `tools/memory-context-slice-c.test.ts` + `paraphrase_27` Recall@1 `40.7%→81.5%` / Recall@5 `59.3%→96.3%`、跨语种与远期情景 Recall@5 `0%→100%` |
| **Slice D** | 版本化多代检查点状态机（四节保留配额、独立数值防误合并、取消不复活、零草稿 URL、统一 `resetTopicArchiveInTx`）；独立本地/ONNX 查询编码混合 + `recent=true` `session_search`；7 天授权 `tool_result_refs` 回读；T2 首次不可变投影；Web 记忆状态筛选/证据链与对话页 `TopicContextBar` | `tools/memory-context-slice-d.test.ts` + `tools/memory-context-redteam-audit.test.ts` + `npm run verify`（1,716 Vitest + 122 E2E + 5 TLC）+ `verify-mc-final`（60/60 零违规） |

---

## 6. 跨平台检索、多代压缩与 Schema v4 Anthropic 内核收敛（ADR 194–198，已完成）

在 ADR 193 基础上，继续针对 Linux 2C2G 部署、单轮长工具流与多代检查点演化，以及 Anthropic 英文一手规格 *Building always-on agents* 开展深度实测审计与五轮垂直收敛：

| 里程碑 | 核心演进内容 | 验收与形式化证据 |
|---|---|---|
| **ADR 194（跨平台检索与召回）** | 本地默认 ONNX 升级 `bge-base-zh-v1.5-q8`（768 维，空闲退出归零 RSS，撤销 `fallback:ngram256` 假向量）；版本化地名词典与三态 fail-closed 槽位校验；可重建派生索引 `cache/retrieval/index.sqlite`（420/80 滑窗 + C2 前缀覆盖超 256 轮历史与多文档 `list_library(query)`）；可选按语料授权的云端 `/embeddings`、`/rerank` 与 Cloud STT | Linux 2C2G 容器 8/8 套件全绿，真实模型 Blind `pass@1` `+25.0 pp` · [ADR 194](./adr/194.md) |
| **ADR 195–197（长工具流、双时间线与多代因果）** | 48k 跑道式批量卸载与服务端 WeakMap 可信回执；生命安全单调确认边界、`canonicalApprovalKey` 与双集合 ABA CAS；`CheckpointState v2` 原位 `[id=... rev=...]` 修订协议、`around_turn_id` 单一白名单工具因果证据块与活跃记忆 1 跳取代前驱导航 | 冻结 `blind-holdout` `pass@1` 升至 `94.4%`（`17/18`），D4 翻倍 · [ADR 195](./adr/195.md)–[197](./adr/197.md) |
| **ADR 198（Schema v4 常驻内核收敛 PR-1 至 PR-6）** | **PR-1** 非重入有界调度 `dispatch()`（慢并发上限 3 + `remind` 快车道）、前后台稳定缓存前缀与 `quiet-gate` 首次快照/归零/标尺修复；**PR-2** 升至清洁 Schema v4，物理删除 `event_inbox.reply_json` 与 `deliverInboxReply` 收敛单一 `outbox`（常规启动对不兼容旧库保留 `*.secret` 并自动删库重建 v4）；**PR-3** 后台 `task_run`/`timer` 非阻塞 `deferred_calls`（24h TTL + `BackgroundDeferredBar` + IM 4 位码 + `renderedMemoryIds` 硬撤销防重放 + 优雅关停一致）；**PR-4** 后台链式跟进计时器（`chain_depth<=3`、单次最多 2、全局 20、父级联取消）；**PR-5** 物理清退浏览器 42 条写操作正则，落地三层 `PreToolUse` 两阶段推理盲态 Auto Mode 分类器、沙盒默认 `egress: 'none'` 预 DNS 白名单代理与宿主 `CredentialVault`；**PR-6** 跨原语混沌恢复、独立交叉复核与文档同步 | `npm run verify`（96/96 `1,765` Vitest + `122` E2E + 5 套 TLC 累计 `12,906,666` 状态 + `6/6` 调度回放）+ `aide-browser-tests`（`94+115+2`）+ `verify-aide`（60 组零违规）+ 45 用例真实模型 Auto Mode 红队集（FPR `0%` / 攻击静默放行 `0%` / 越权拦截 `100%`）· [ADR 198](./adr/198.md) |
