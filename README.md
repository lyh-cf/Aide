# Aide

单用户、自托管、面向真实日常高频使用的通用私人助手（Personal Agent）。

[产品与技术内核规格书 v2.0](docs/Aide-Spec.md) · [实施路线图](docs/Aide-Roadmap.md) · [常驻内核总纲 ADR 186](docs/adr/186.md) · [重构总对账 ADR 192](docs/adr/192.md) · [记忆与上下文深化 ADR 193](docs/adr/193.md) · [Linux 检索与召回升级 ADR 194](docs/adr/194.md) · [架构决策索引](docs/Decisions.md) · [v1 历史归档](docs/archive/v1/README.md)

Aide 遵循「默认直觉畅通，护栏退居后台」与「单 Key 开箱闭环」原则，保持单用户自托管边界（不扩多租户、不开放外部 Webhook 入站、沙盒代理零凭据注入）。用户只需配置 1 个主对话模型密钥，即可在桌面响应式 Web 工作台与手机端飞书 / Telegram 私聊之间双向协同，开箱使用原生多模态视觉、256 MiB 大文档与音视频拆解、Docker / OrbStack 隔离容器沙盒、无感上下文压缩与全文回查、分层索引优先记忆与自动整理、非阻塞人工确认与结构化只读污点锁、受控持久化浏览器、免配置联网搜索、轻量跟进提醒以及默认安静的主动巡检。

---

## 环境与快速启动

在项目根目录使用 **Node.js >= 22.19.0**（推荐 `22.23.2`）与 **npm 10**；推荐 Linux 云服务器最低配置 **2 vCPU / 2 GiB RAM**（无 Swift 亦可完整运行全套跨平台记忆、历史、资料库检索与实体槽校验）；macOS 主机按需编译本机辅助组件需要系统 Swift 编译器，音视频关键帧拆解使用系统 `ffmpeg`，容器沙盒按需连接本机 OrbStack 或 Docker，运行 TLA+ 形式化检查需要 Java 11 或更高版本。

```sh
# 1. 安装依赖与浏览器内核
npm ci
npx playwright install chromium

# 2. 构建共享契约、服务端、本机辅助工具与 Web 前端资源
npm run build

# 3. 运行单元/集成测试与模块边界检查
npm test

# 4. 启动 Aide 服务（默认监听 http://127.0.0.1:3765）
npm start

# （可选）注册为本机开机自启常驻后台服务（macOS LaunchAgent / Linux systemd --user）
npm run service -- install
```

常用开发、形式化验证与自托管运维命令：
- `npm run build`：编译 TypeScript 工程引用、本机辅助二进制、Vite 前端产物（`apps/web/dist`）并执行结构架构检查。
- `npm run check`：检查模块依赖边界（`dependency-cruiser`）、实验代码类型、服务端写入边界、禁单路径与 [形式化指纹清单](formal/manifest.json)。
- `npm test`：运行全量 Vitest 测试套件与 `npm run check`（默认不调用真实付费模型）。
- 五套 TLA+ 形式化模型校验（首次运行自动下载并校验官方 TLC v1.7.4）：
  - `npm run formal:scheduler-control` 与 `npm run formal:scheduler-control:repro`（调度控制与 6 场景回放）
  - `npm run formal:inbox-batch`（统一收件箱合批与类别隔离）
  - `npm run formal:timer-inbox`（到期指针发射与轻量跟进消费）
  - `npm run formal:deferred-calls`（非阻塞挂起、批准幂等与恢复围栏）
  - `npm run formal:outbox-dispatch`（加 `-- --mutations` 可运行 8 项破坏守卫反例校验）
- `npm run smoke`：在临时端口与隔离数据目录上使用 Chromium 运行 Playwright 端到端冒烟套件。
- `npm run verify`：依次执行 `npm run build`、`npm test`、上述全部 5 套 `formal:*` 检查与 `npm run smoke`。
- `npx tsx experiments/always-on-eval/run.ts 7`：在隔离临时目录复跑常驻内核五阶段行为评测（IM 合批、到期发射与零模型提醒、污点隔离与前缀保真、索引记忆与 Dreaming、默认安静校准与多端隔离）。
- `npm run service -- <install|restart|status|print|uninstall>`：安装、无损热重启、巡检或卸载本机用户态常驻服务（日志默认写入 `~/.aide/logs/server.log`，自动过滤明文密钥变量）。

环境变量（可参考 [.env.example](.env.example) 复制为 `~/.aide/aide.env` 或本地 `.env` 按需设置）：
- `PORT`：指定 HTTP 监听端口（默认 `3765`，仅绑定本机回环 `127.0.0.1`）。
- `AIDE_HOME`：指定私有数据目录（默认 `~/.aide`，切勿指向 Web 静态目录或公共目录）。
- `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`：需要经代理访问外网模型、网页与搜索接口时配置。
- `AIDE_DREAM_INTERVAL_MS`：后台空闲记忆整理（Dreaming）的调度周期，默认 6 小时。
- `AIDE_ONNX_MODEL_DIR` / `AIDE_ONNX_IDLE_MS` / `AIDE_ONNX_OFFLINE` / `AIDE_ONNX_MIRROR_HOST`：本地按需子进程 ONNX 语义向量缓存目录（默认 `~/.aide/models`，跨平台默认模型 `Xenova/bge-base-zh-v1.5` q8 768 维，同时兼容已有 MiniLM 权重）、空闲自动退出时长（默认 `180000` ms，退出后稳态内存归零）、禁用后台自动下载开关（`AIDE_ONNX_OFFLINE=1`）与国内镜像回退地址。

---

## 首次初始化与单 Key 连接

1. 打开 `http://127.0.0.1:3765`，为本机唯一账户设置 12 至 256 个字符的非空白登录密码。登录会话以 SHA-256 摘要保存在 SQLite `sessions` 表中，最长保持 24 小时，服务热重启后自动保留登录态，退出登录或过期后回到登录页。
2. 在「设置 → 连接模型」填入兼容 OpenAI Chat Completions 协议的服务地址与密钥（支持一键填入 OpenAI、DeepSeek、OpenRouter、SiliconFlow、Ollama 本地预设或自定义 `https://` / 本机回环地址），选择或输入模型名称后点击「验证并保存」。
3. 首次保存单个主模型密钥后自动进入「主对话」并完整解锁全部核心功能。你也可在「设置」中按需配置：
   - **助手身份与回答要求**：自定义助手名称、头像、称呼与长期输出准则；
   - **检索与精排（可选云端 Embedding / Reranker / STT）**：默认本地 `bge-base-zh-v1.5-q8` + 门控 RRF 零数据离机运行；可按语料分别授权（记忆/历史/资料库，无痕永不外发）接入云端 `/embeddings` 与通用 `/rerank` 精排接口，Linux 无本地离线语音转写时可选配云端 Whisper 兼容 `/audio/transcriptions` 接口；
   - **可选 Tavily 搜索密钥**：为默认免配置搜索引擎提供高速 API 增强。

---

## 常驻运行内核（Schema v3）

Aide 在清洁重建的 SQLite Schema v3 之上将常驻运行内核收敛为五组正交机制（详见 [ADR 186](docs/adr/186.md)–[ADR 193](docs/adr/193.md)）：

1. **统一收件箱（`event_inbox`）与只追加会话日志（`runs` / `session_events`）**
   - Web、飞书、Telegram、到期定时器与沙盒完成事件统一进入持久化 `event_inbox`。Web 单轮请求零人工等待直接执行；IM 连续短消息按 700 ms 滑窗（最长 1,400 ms）自动合批，并按 `source_class` 严格隔离人类输入与系统定时事件。
   - 每次前台轮次、后台委托与跟进运行均写入 `runs` 与只追加 `session_events`（触发器禁止原地修改或裸删除，单条超 512 KiB 自动安全截断并保留 SHA-256 摘要），保证崩溃重启可审计与可接续。
2. **指针解耦调度与轻量跟进（`timers`）**
   - 调度器通过零 `await` 的 `emitDue()` 将到期委托与跟进指针幂等写入 `event_inbox`，消费时复核版本再原子领取，避免慢任务阻塞后续到期项。
   - 对话工具 `set_followup_timer` / `list_timers` / `cancel_timer` 提供独立于重型委托的一次性轻量跟进：`remind` 零模型准时提醒，`check` 只读核查；按 `(origin_turn_id, origin_generation, effect_index)` 代次隔离，编辑原提问即取消全部活跃旧跟进并中止在途执行，原问题崩溃重放则沿用已提交跟进。
3. **非阻塞挂起（`deferred_calls`）与结构化只读污点锁**
   - 彻底清退旧版 5 份中英文正则护栏文件（1,661 行），改以 61 行结构化污点账本（[taint-lock.ts](apps/server/src/modules/chat/taint-lock.ts)）统一管控写权限：
     - 干净轮次直接自动执行（`remember` 须满足用户直述句逐字引文与对称极性事实一致性 `factGroundedInQuote` 校验）；
     - 一旦当轮或同话题未压缩历史接触外部不可信内容，高权限操作（核心记忆写入/取代、遗忘记忆、委托增改控、跟进增删）在前台自动挂起为非阻塞「待确认操作」卡片（IM 下发 4 位十六进制确认码，支持 `同意/拒绝/回复 #XXXX`），后台无人值守运行直接硬拦截；无主题无取代的普通外部情景线索自动隔离为 `external_untrusted`。
   - 统一承载污点审批、中途澄清（`round > 0`）与受控浏览器接管三类挂起。挂起期间立即释放话题 Worker，不阻塞同话题后续对话；内联图像剥离至 `0600` 权限的 `<home>/deferred-blobs/`，恢复时核验来源快照（检索轮次、媒体、产物、记忆版本与 `renderedMemoryIds` 硬撤销检查）并复用冻结前缀，确保仅轮换 API 密钥或后台软取代时线缆前缀字节完全一致、已撤销记忆永不重放且崩溃零重复执行。
4. **分层索引优先记忆、跨平台检索与 Dreaming v2（[ADR 190](docs/adr/190.md) / [ADR 193](docs/adr/193.md) / [ADR 194](docs/adr/194.md)）**
   - 前台系统提示固定注入不超过 800 字的高优先核心画像与会话内冻结的 9 类封闭枚举 `记忆目录`（`I1_closed_cat`，零自由文本且严格排除 `external_untrusted`）；后台 `kind='task'` 交付默认不自动载入前台短期上下文（仅附一行纯计数提示引导按需 `session_search`）。模型按需调用 `memory_search` / `memory_read`（支持 `category`、`alt_queries`、`include_history` 与历史防循环提示），结合按需子进程 `bge-base-zh-v1.5-q8`（768 维，并发=1 优先级队列，沙盒繁忙时暂停后台回填，空闲退出归零 RSS；缺模型诚实降级 `lexical_only`，绝不以哈希假向量参与投票）、模型无关 2 通道门控 RRF 与 `memoryKind` 区分衰减进行混合语义检索，并内置跨平台版本化城市/人名三态 fail-closed 槽位校验，Linux 零误取代。
   - 可重建派生缓存 `~/.aide/cache/retrieval/index.sqlite`（按语料独立 FTS5 与连续 Float32 精确扫描，备份恢复自动清理重建）以 420/80 滑窗与确定性 C2 上下文前缀覆盖超 256 轮/超 1,200 字长尾历史与个人资料库多文档片段检索（`list_library(query)` + `file_read(offset)`，受 `external_untrusted` 污点硬锁与 Canonical Domain Veto 实时核验）。
   - 前台 `remember` 支持写前冲突候查与 `memory_evidence` 证据血缘落盘；跨运行工作进度持久化于 `task_progress`（带乐观版本与粘性污点锁），30 天已告知条目持久化于 `reported_items`（`topic` 作用域跨跟进与前台 `reported_check` 共享，显式 `source_url`/`event_key` 优先去重，读取失败不误计静默）。
   - 后台空闲（默认每 6 小时）或手动点击「立即整理记忆」触发 Dreaming v2：Phase A 确定性清理过期项并通过传递式失效隐藏失去支撑的综合结论；Phase B 支持非双槽核心取代（带修订与时间 TOCTOU 护栏）、同话题相邻干净轮跨轮协商（校验对称极性与完整数字匹配）、严格抽取式情景合并及仅基于原始可信情景（≥ 2 条）的 `assistant_inferred` 规律综合，拒绝 `external_untrusted` 与污点轮次改写核心画像。
5. **统一多端发件箱（`outbox`）、运行三终态与结果优先后台体验**
   - 物理清退旧版 `notification_queue` 与 `channel_outbox`，收敛为单一持久 `outbox` 表（`web` / `feishu` / `telegram`），按 `(channel, recipientId)` 独立并发通道派发（Telegram 阻塞不影响 Web 与飞书），具备 `claim_token` 围栏、分段回执本地重放、无痕/非主话题隐私脱敏、DST 安全免打扰与通知标题密钥脱敏。
   - 后台运行统一结算为「交付 / 静默 / 待确认」三终态，经默认安静门槛（默认 `0.65`，支持预设与同修订交付评价有界校准，`onTime` 准时提醒旁路）过滤低价值噪音；Web 端前台对话保持实时流式，后台交付采用结果优先展示（正稿与产物置顶，执行轨迹默认折叠在下方）。

---

## Web 工作台信息架构

Web 界面采用左侧可折叠导航栏、中央工作区与右侧按需展开的单一工作分栏（支持 `浏览器 | 产物` 双标签同栏切换）：

1. **置顶「主对话」**
   唯一常驻私人助手流，与手机端飞书 / Telegram 私聊双向实时同步。手机端发来的消息与附件带渠道徽标实时呈现在主对话流中；后台委托、跟进提醒与周期巡检的结果也在此汇合投递。
2. **`+ 新话题` 与独立话题列表**
   随时新建独立话题围绕专项文档或独立议题深入探讨。独立话题与主对话共享全局资料库与长期记忆，但短期对话上下文彼此隔离；单层顶栏提供「搜索记录」全局检索与跨轮持续生效的「无痕」开关（开启期间不读写个人记忆，后台通知同步隐藏敏感标题与正文且不外发 IM）。
3. **「委托与产物」与右侧 `Artifact` 抽屉**
   - **提醒与跟进**：独立展示一次性轻量跟进的触发时间、模式（`准时提醒` / `自动跟进`）、执行状态与一键取消。
   - **进行中与周期巡检**：展示后台委托的约定版本、执行规律、巡检健康状态与连续读取失败提示，提供「立即执行」「修改」「暂停 / 恢复」「结束委托」「删除委托」以及对周期交付的「有用 / 没用」评价。
   - **产物库与右侧预览分栏**：所有结构化报告、攻略、数据表格与沙盒文件统一沉淀为版本化 `Artifact`，右侧非模态分栏支持动态目录跳转、`v1 / v2` 版本切换、原位追问与修订生成新版以及一键下载；删除来源委托后产物仍持久保留在产物库。
4. **「资料与记忆」**
   - **统一资料库**：支持上传最大 256 MiB 文件、新建与编辑 Markdown 笔记、无损下载与受引用保护的删除。
   - **分层个人记忆面板**：分栏展示「核心画像（含 `/ 800 字` 预算与『立即整理记忆』按钮）」与「情景与外部线索」，支持按状态筛选（`全部`/`生效中`/`已取代`/`已过期`/`已遗忘`）、类目徽标、来源证据链折叠、`持久留存 / 30天自然衰减` 区分提示，以及单条新增、编辑、提升为核心画像、设置有效截止日、纠偏、遗忘、撤销与物理删除。
   - **受控浏览器登录态**：集中管理小红书、Bilibili、知乎、GitHub 及自定义站点在专属浏览器中的登录态，支持一键打开右侧实时浏览器分栏扫码登录或清除站点 Cookie。
5. **底部「设置」**
   集中管理模型连接、助手身份、飞书 / Telegram 双向消息通道、联网搜索、语义向量、容器沙盒、备份说明、通知免打扰与默认安静门槛预设（`0.45 / 0.65 / 0.80`），以及脱敏运行诊断（含运行三终态、分渠道投递、记忆整理与状态账本计数、缓存命中率与 WAL 概况）。

---

## 多模态视觉、256 MiB 文档/音视频与容器沙盒

- **统一输入区与原生多模态视觉**
  点击输入框 `+ 添加`、全窗口拖放或剪贴板粘贴图片、音视频与文档，按回车立即发出；流式输出增量渲染 GFM Markdown、代码高亮与表格，支持停止、原地编辑重发、重新生成、划词引用追问以及展开工具与记忆溯源胶囊。
  - **多轮视觉直传与自动识字回退**：图片缩放后直传大模型多模态接口并保留全部工具，同一话题内最近 3 轮媒体持续对模型可见（更早媒体自动归档保护前缀缓存，编辑归档轮次受 64 KiB 重放预算约束）；纯文本模型返回不支持图像时，自动回退本机 Vision 识字完成同轮重试。
- **256 MiB 大文件流式指针总线（`file_read` / `inspect_media`）**
  - 单文件上限 256 MiB，流式落盘并记录 SHA-256，SQLite 与消息数组仅持轻量媒体指针。
  - **文档与超大输出分页读取（`file_read`）**：内置解析 PDF、Office（`.docx` / `.xlsx` / `.pptx`）、CSV/TSV、JSON、Markdown 与代码文本；超过 30,000 字符的工具输出自动溢出落盘至 `~/.aide/cache/spillover/`，按需分页回读。
  - **音视频按需拆解（`inspect_media`）**：入库快速提取分辨率与时长元数据；模型按需调用 `inspect_media`（支持 `start_sec` 指定起始秒）由隔离 `ffmpeg` 抽取 3×3 关键帧拼图并提取 16 kHz 单声道音轨转写。
- **Docker / OrbStack 容器沙盒（`sandbox_exec`）与无容器优雅降级**
  - 按会话懒启动隔离容器（`--cap-drop=ALL`、`--security-opt=no-new-privileges`、只读根文件系统、非特权 UID `65534`、CPU / 1 GiB 内存 / PIDs 限额，空闲 15 分钟休眠回收，启动自动清理孤儿容器）。
  - **严格挂载与出网边界**：仅挂载当前话题附件 `/inputs:ro` 与交付输出 `/outputs:rw`（写入 `/outputs` 的文件自动注册为 `Artifact`），严禁挂载 `$HOME`、`~/.aide` 或任何 `*.secret`；容器出网经宿主机纯 SSRF 防火墙代理（[proxy.ts](apps/server/src/modules/sandbox/proxy.ts)，零凭据注入），硬拦截回环、局域网私网段与云元数据地址。
  - **无容器优雅降级**：未安装或未启动 OrbStack / Docker 时，对话、看图、联网、浏览器、文档读取、音视频抽帧与双向 IM 全部照常可用；调用 `sandbox_exec` 给出明确环境提示，绝不在宿主机裸环境执行任意脚本。

---

## 无感上下文压缩与受控浏览器

- **网关无关的多代抗腐化上下文压缩（`compact` + 混合 `session_search`）**
  - 不依赖特定厂商私有的服务端有状态线程接口。会话期内保持系统提示与工具 Schema 字节级稳定（非撤销记忆软新增/软取代走尾部增量不击穿热前缀），轮内工具输出采用 T2 不可变首次投影（生产默认 48,000 字符总预算，保留早期结果字节稳定与图片块，超长输出同步登记 7 天 `tool_result_refs`）。高水位、空闲或用户通过对话页 `TopicContextBar` 带聚焦引导手动触发时，静默刷记忆并生成持久化 `compaction_epochs` 版本化检查点（四节保留配额 `20%/40%/25%/15%`、代次导航目录、独立数值约束防误合并与编辑失效统一清理）。
  - 压缩在同一话题内原地生效，历史消息同事务维护 FTS5 + 双字全文索引与独立本地/ONNX 懒回填语义向量；模型可通过 `session_search` 进行混合语义检索、按 `recent=true` 纯时间倒序浏览跨话题近况与后台交付、按 `around_turn_id` 展开逐字原文，或按 `result_ref` 在 7 天内授权回读历史工具溢出输出。
- **免配置联网搜索与受控持久化浏览器（`~/.aide/browser-profile`）**
  - 未配置 Tavily Key 时默认通过内置公开搜索通道提供 `web_search`，配置 Tavily Key 后自动切换高速接口。
  - 受控浏览器维持独立于个人日常浏览器的单实例 `--headless=new` 持久化 Chromium 上下文（`1280×800` 视口、并发上限 2、空闲 5 分钟休眠、CDP Fetch 请求与响应双阶段阻断私网与元数据 3xx 重定向）。单一 `browser` 工具返回紧凑 ARIA 语义快照与 `[ref=eN]` 引用，外部网页统一包裹 `<untrusted_web_content>` 标签并禁止不可逆外部写操作与验证码自动绕过。
  - **非阻塞工作台接管与远程降级（[ADR 170](docs/adr/170.md) / [ADR 189](docs/adr/189.md)）**：遇到登录墙或人机验证码时，桌面 Web 会话通过 `deferred_calls(kind='browser_takeover')` 挂起当前轮（不阻塞同话题后续提问，并发浏览自动使用 `:alt:<uuid>` 隔离标签页）并在右侧分栏实时投流 `<canvas>`，人工接管完成后点击「交还并继续」同页续采；手机 IM 远程或后台无人值守触发时立即降级走公开搜索交付保底结果，并在 Web 端挂起待重登提醒。

---

## 飞书 & Telegram 双向互通

- **免公网 IP 双向接入**：飞书自建应用机器人走官方 WebSocket 长连接，Telegram Bot 走长轮询，均无需公网 IP 或内网穿透；支持 6 位动态配对码与白名单锁定。
- **可靠入站与富文本出站**：入站消息确认写入 `event_inbox` 后再回复通道 ACK，支持突发文本合批与挂起操作 4 位确认码关联；出站由统一 `outbox` 按收件人并发队列投递，飞书自动渲染 Interactive Card `schema: '2.0'` 安全切片，Telegram 自动编码 UTF-16 `entities`（格式被拒时单块降级纯文本），并完整支持正式 `Artifact` 原文件回传。

---

## 数据一致性备份、恢复与 Schema v3 约定

Aide 提供基于 SQLite 在线一致性快照与 SHA-256 清单校验的备份与恢复 CLI：

```sh
# 导出一致性备份快照至新目录（支持通过 AIDE_HOME 指定源数据目录）
npm run backup -- /path/to/aide-backup-snapshot

# 校验清单与全部文件 SHA-256 摘要，并原子恢复至全新的目标数据目录
npm run restore -- /path/to/aide-backup-snapshot /path/to/new-aide-home
```

- **Schema v3 拒绝原位打开旧库（Fail-Closed）**：当前分支使用清洁 Schema v3。若指向旧版 v1 / v2 数据库启动，服务会明确报错并拒绝原位修改，避免静默数据损坏；请保留原有 `*.secret` 密钥文件，使用新数据目录启动或通过 v3 备份恢复。
- **完整覆盖的权威状态**：话题与压缩检查点（`chat_topics`）、全量消息与索引（`turns` / `turns_fts`）、只追加运行日志（`runs` / `session_events`）、统一收件箱与发件箱（`event_inbox` / `outbox` / `inbox_notifications`）、跟进提醒与非阻塞挂起（`timers` / `deferred_calls` 及 `0600` 的 `deferred-blobs/`）、双层记忆与向量索引（`memories` / `memories_fts`）、跨运行进度与整理记录（`task_progress` / `reported_items` / `dream_runs`）、磁盘附件与版本化产物（`attachments` / `artifacts` / `artifact_versions` / `artifact_followups`）以及委托与计划（`delegations` / `schedules`）。
- **敏感凭据硬性排除与无模型恢复保护**：备份 100% 排除全部明文密钥文件（`*.secret*`）、浏览器 Cookie 目录（`browser-profile/`）、运行缓存（`cache/`）、SQLite WAL/SHM 及未完成分片（`*.part`），并在快照副本中清除 `channel_cursors` 内的有效配对码（`pairing:code`）与失败计数。恢复到未配置模型密钥的新目录后，服务启动会自动等待模型配置，不会消耗后台委托或 `check` 跟进的重试次数，待重新填入密钥后自动按序接续。
