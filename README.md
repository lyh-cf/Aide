# Aide

单用户、自托管、面向真实日常高频使用的通用私人助手（Personal Agent）。

[产品与技术内核规格书 v2.0](docs/Aide-Spec.md) · [实施路线图](docs/Aide-Roadmap.md) · [常驻内核总纲 ADR 186](docs/adr/186.md) · [重构总对账 ADR 192](docs/adr/192.md) · [记忆与检索 ADR 193–194](docs/adr/193.md) · [压缩与演化 ADR 195–197](docs/adr/197.md) · [Schema v4 内核收敛 ADR 198](docs/adr/198.md) · [架构决策索引](docs/Decisions.md) · [v1 历史归档](docs/archive/v1/README.md)

Aide 遵循「默认直觉畅通，护栏退居后台」与「单 Key 开箱闭环」原则，严守单用户自托管红线（不扩多租户、不开放外部 Webhook 入站、沙盒代理零凭据注入、零脆弱正则护栏）。用户只需配置 1 个主对话模型密钥，即可在桌面响应式 Web 工作台与手机端飞书 / Telegram 私聊之间双向协同，开箱使用原生多模态视觉、256 MiB 大文档与音视频拆解、默认断网的 Docker / OrbStack 隔离容器沙盒、无感多代上下文压缩与工具因果回查、分层索引优先记忆与自动整理、前后台统一的 `PreToolUse` 两阶段 Auto Mode 权限管线与非阻塞人工确认、受控持久化浏览器、免配置联网搜索、支持后台链式的轻量跟进提醒以及默认安静的主动巡检。

---

## 系统架构设计（Schema v4 常驻内核）

Aide 采用模块化单体架构（Node.js + TypeScript Strict + Hono + React + 单库 SQLite WAL），将状态持久化、事件准入、受控执行与多端出站收敛为清晰的分层管线（`packages/contracts` 共享 Zod 契约，`apps/server/src/modules/*` 仅通过 `index.ts` 暴露能力，底层模型循环隔离在 `adapters/pi`）：

```mermaid
flowchart LR
  subgraph Entry["多端入口（零外部 Webhook）"]
    Web["Web 工作台<br/>HTTP + SSE"]
    IM["飞书 WebSocket<br/>Telegram 长轮询"]
    Sched["非重入有界调度器<br/>emitDue + dispatch<br/>慢并发<=3 + remind 快车道"]
  end

  subgraph Queue["统一持久准入与会话日志"]
    Inbox["event_inbox<br/>Web 0ms / IM 合批 / 到期指针 / 审批恢复"]
    Log["runs + session_events<br/>只追加审计日志"]
  end

  subgraph Core["认知与受控执行内核（adapters/pi + modules/chat）"]
    Loop["Pi 对话与后台循环<br/>Prompt Cache 稳定前缀<br/>跑道式批量卸载 + CheckpointState v2"]
    Perm["统一 PreToolUse 权限引擎<br/>Tier 1/2 0ms 直通<br/>Tier 3 硬锁 + 推理盲态两阶段 Auto Mode"]
    Defer["非阻塞 deferred_calls<br/>前台轮次 + 后台委托/跟进 24h TTL<br/>冻结前缀 + renderedMemoryIds 硬撤销检查"]
  end

  subgraph Hands["受控能力与存储边界"]
    Mem["分层索引优先记忆 + Dreaming v2<br/>800字核心 / bge-base-zh-v1.5 / 账本"]
    Browser["受控持久化 Chromium<br/>ARIA 快照 / DOM 事实 / 密码框硬锁"]
    Sandbox["Docker 容器沙盒<br/>默认 egress=none / 预 DNS 白名单代理<br/>零凭据注入"]
    Vault["宿主 CredentialVault<br/>credentials.secret 0600<br/>SECRET_TRIPWIRE / 排除容器与备份"]
  end

  subgraph Out["单一可靠出站"]
    Outbox["outbox（单一状态机）<br/>web / feishu / telegram<br/>im_reply + 审批提示 + 后台交付<br/>QuietGate 0.65 + 首次快照豁免"]
  end

  Web --> Inbox
  IM --> Inbox
  Sched --> Inbox
  Inbox --> Loop
  Loop --> Log
  Loop --> Perm
  Perm -- "允许" --> Hands
  Perm -- "挂起确认" --> Defer
  Defer -- "Web / IM 4位码批准" --> Inbox
  Loop --> Outbox
  Defer --> Outbox
  Outbox --> Web
  Outbox --> IM
```

### 模块边界与安全红线

- **入口与准入边界**：`apps/server/src/routes/*` 只调用领域模块公开接口；所有 JSON 命令解码前强制 256 KiB 体积上限与严格字段校验；飞书走官方长连接、Telegram 走长轮询，不开放任何公网入站 Webhook。
- **权限与凭据隔离边界**：所有旧版污点正则与浏览器 42 条写操作正则均已物理删除并列入 [check-architecture.mjs](tools/check-architecture.mjs) 禁单；沙盒默认无网络（`egress: 'none'`），出网代理 [proxy.ts](apps/server/src/modules/sandbox/proxy.ts) 仅做 SSRF 与域名白名单防火墙且严格零凭据注入；宿主机凭据集中存放在 `0600` 的 `*.secret` 与 `<home>/credentials.secret`（`CredentialVault`），统一受 `SECRET_TRIPWIRE` 泄漏熔断保护且严禁进入容器挂载或备份快照。
- **状态与可验证边界**：五套 TLA+ 形式化模型（`scheduler-control`、`inbox-batch`、`timer-inbox`、`deferred-calls`、`outbox-dispatch`）共覆盖 1,290 万+ 状态并经 [formal/manifest.json](formal/manifest.json) 47 项 SHA-256 指纹锁定，与 `dependency-cruiser`、单文件 780 行上限、零显式 `any` 一同纳入 `npm run verify`。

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
  - `npm run formal:timer-inbox`（到期指针发射、轻量跟进与后台链式级联取消）
  - `npm run formal:deferred-calls`（前后台非阻塞挂起、24h 过期、核心记忆撤销防重放与恢复围栏）
  - `npm run formal:outbox-dispatch`（单一发件箱安全与活性校验，加 `-- --mutations` 可运行 8 项破坏守卫反例校验）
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

## 常驻运行内核（Schema v4）

Aide 在清洁 **SQLite Schema v4** 之上将常驻运行内核收敛为五组正交机制（详见 [ADR 186](docs/adr/186.md)–[ADR 198](docs/adr/198.md)）：

1. **统一收件箱（`event_inbox`）与只追加会话日志（`runs` / `session_events`）**
   - Web、飞书、Telegram、到期定时器、沙盒完成与延迟审批恢复事件统一进入持久化 `event_inbox`。Web 单轮请求零人工等待直接执行；IM 连续短消息按 700 ms 滑窗（最长 1,400 ms）自动合批，并按 `source_class` 严格隔离人类输入与系统定时事件。
   - 物理移除旧版 `event_inbox.reply_json` 与 `receipts_json`，所有前台 IM 回复统一移交单一 `outbox`。每次前台轮次、后台委托与跟进运行均写入 `runs` 与只追加 `session_events`（触发器禁止原地修改或裸删除，单条超 512 KiB 自动安全截断并保留 SHA-256 摘要）。
2. **非重入有界调度与支持后台链式的轻量跟进（`timers`）**
   - 调度器通过零 `await` 的 `emitDue()` 将到期委托与跟进指针幂等写入 `event_inbox`，再由非重入 `dispatch()` 以 `maxSlowConcurrency = 3` 与零模型 `remind` 快车道消费领取，彻底消除周期重入叠跑与慢任务阻塞准时提醒。
   - 对话与后台工具 `set_followup_timer` / `list_timers` / `cancel_timer` 提供独立于重型委托的一次性轻量跟进：`remind` 零模型准时提醒，`check` 只读核查。后台委托与跟进运行可自主预约下一跳跟进（最大链深 `chain_depth <= 3`、单次后台运行最多 2 个、全局活跃上限 20），粘性继承外部污点与无痕边界；编辑原提问或暂停/取消父委托立即级联取消全部活跃子跟进并中止在途执行。
3. **统一 `PreToolUse` 两阶段 Auto Mode 权限管线、结构化污点锁与前后台非阻塞挂起（`deferred_calls`）**
   - 物理删除全部旧版中英文污点正则（5 份文件 1,661 行）与浏览器 42 条写操作正则，统一由三层 `PreToolUse` 权限引擎（[modules/permissions/](apps/server/src/modules/permissions/index.ts)）与结构化只读污点锁（[taint-lock.ts](apps/server/src/modules/chat/taint-lock.ts)）裁决：
     - **Tier 1 / Tier 2（0 ms 直通）**：只读工具、浏览器读操作、离线沙盒（`egress: 'none'`）与受污点锁管控的本地写入不触发分类器调用；干净轮次直接执行，一旦受外部内容污点影响则自动升级人工确认。
     - **Tier 3（单调硬锁 + 两阶段推理盲态 Auto Mode）**：浏览器交互写动作（点击/填表/提交，先经 `inspectActionTarget` 提取 DOM 事实，并保留非正则结构化 `inputType === 'password'` 硬锁）、联网沙盒（`allowlist` / `public`）及扩展/MCP 写工具先过确定性硬锁（污点公网、非白名单域名、不可逆/外发通信），再进入推理盲态两阶段分类器（100% 剥离助手思考与工具输出，优先保全完整待审工具参数且超 12,000 字符载荷自动 fail-closed 转人工；Stage 1 单 token 谨慎初筛，Stage 2 共享同前缀 CoT 复审；连续 3 次或单轮 20 次拒绝自动熔断转人工确认）。
   - `deferred_calls` 统一承载前台轮次（`owner_kind='turn'`）与后台委托/跟进（`owner_kind IN ('task_run','timer')`，24 小时 TTL，Web 顶栏 `BackgroundDeferredBar` 与 IM 4 位确认码双向审批）。挂起期间立即释放话题 Worker；内联图像剥离至 `0600` 的 `<home>/deferred-blobs/`；前后台恢复前均核验 `renderedMemoryIds` / `memoryRevisions`（挂起期间遗忘、删除或过期的核心记忆绝不重放旧冻结前缀），批准后的工具执行统一兜底异常、凭据熔断、外部围栏与 48 KiB 截断，且优雅关停保持数据库不变量与断点续跑一致。
4. **分层索引优先记忆、跨平台检索、多代抗腐化压缩与 Dreaming v2（[ADR 190](docs/adr/190.md) / [193](docs/adr/193.md)–[197](docs/adr/197.md)）**
   - 前台系统提示固定注入不超过 800 字的高优先核心画像与会话内冻结的 9 类封闭枚举 `记忆目录`（`I1_closed_cat`，零自由文本且严格排除 `external_untrusted`）；后台 `kind='task'` 交付默认不自动载入前台短期上下文（仅附一行纯计数提示引导按需 `session_search`）。模型按需调用 `memory_search` / `memory_read`（支持 `category`、`alt_queries`、`include_history`、无活跃命中历史防循环提示及活跃命中 1 跳可见取代前驱导航），结合按需子进程 `bge-base-zh-v1.5-q8`（768 维，空闲退出归零 RSS；缺模型诚实降级 `lexical_only`，绝不伪造哈希向量）、2 通道门控 RRF、双时间线生命安全单调确认边界与跨平台三态 fail-closed 实体槽校验（Linux 零误取代）。
   - 可重建派生缓存 `~/.aide/cache/retrieval/index.sqlite`（按语料独立 FTS5 与 Float32 精确扫描，备份恢复自动清理重建）以 420/80 滑窗与确定性 C2 元数据前缀覆盖超 256 轮长尾历史与资料库多文档片段检索（`list_library(query)` + `file_read(offset)`）。
   - 跨运行进度持久化于 `task_progress`（乐观锁与粘性污点传播），30 天已告知条目持久化于 `reported_items`（`topic` 作用域跨跟进与前台共享，显式 `source_url`/`event_key` 优先去重，读取失败不误计静默）；空闲或手动触发 Dreaming v2 完成确定性传递失效、跨轮协商核验与可信情景归纳。
5. **单一多端发件箱（`outbox`）、运行三终态与默认安静校准（[ADR 191](docs/adr/191.md) / [192](docs/adr/192.md) / [198](docs/adr/198.md)）**
   - 物理清退 `notification_queue`、`channel_outbox`、`event_inbox.reply_json` 与 `deliverInboxReply`，全部 Web 通知、前台 IM 回复（`kind='im_reply'`）、延迟确认提示与后台跨端交付收敛为单一持久 `outbox` 状态机，按 `(channel, recipientId)` 严格串行并发派发（同收件人绝不分段交错，Telegram 阻塞不影响 Web 与飞书），支持禁用通道即时撤回、关停排空、`claim_token` 围栏、分段回执重放、无痕/非主话题脱敏与 DST 安全免打扰。
   - 后台运行统一结算为「交付 / 静默 / 待确认」三终态，经 `evaluateQuietGate`（默认门槛 `0.65`、首次基线快照 `initialSnapshot` 豁免、`notify=false` 显著度归零、锚定打分标尺与同修订评价有界校准，`onTime` 准时提醒与三连败告警旁路）过滤低价值噪音；Web 前台保持实时流式，后台交付采用结果优先展示。

---

## Web 工作台信息架构

Web 界面采用左侧可折叠导航栏、单层统一顶栏、中央工作区与右侧按需展开的单一工作分栏（支持 `浏览器 | 产物` 双标签同栏切换）：

1. **置顶「主对话」**
   唯一常驻私人助手流，与手机端飞书 / Telegram 私聊双向实时同步；若存在挂起的后台待确认操作，主对话顶部挂载 `BackgroundDeferredBar` 供一键批准或拒绝，不阻塞日常对话。
2. **`+ 新话题` 与独立话题列表**
   随时新建独立话题围绕专项文档或独立议题深入探讨。独立话题与主对话共享全局资料库与长期记忆，但短期对话上下文彼此隔离；顶栏提供「搜索记录」全局检索与跨轮持续生效的「无痕」开关（开启期间不读写个人记忆，自动/手动压缩同样隔离无痕，后台通知隐藏敏感标题与正文且绝不外发 IM）。
3. **「委托与产物」与右侧 `Artifact` 抽屉**
   - **提醒与跟进**：独立展示一次性轻量跟进及后台链式跟进的触发时间、模式（`准时提醒` / `自动跟进`）、血缘链深、状态与一键取消。
   - **进行中与周期巡检**：展示后台委托的约定版本、执行规律、巡检健康状态与连续读取失败提示，提供「立即执行」「修改」「暂停 / 恢复」「结束委托」「删除委托」以及对周期交付的「有用 / 没用」评价。
   - **产物库与右侧预览分栏**：所有结构化报告、攻略、数据表格与沙盒文件统一沉淀为版本化 `Artifact`，右侧非模态分栏支持动态目录跳转、`v1 / v2` 版本切换、原位追问与修订生成新版以及一键下载；删除来源委托后产物仍持久保留在产物库。
4. **「资料与记忆」**
   - **统一资料库**：支持上传最大 256 MiB 文件、新建与编辑 Markdown 笔记、无损下载与受引用保护的删除。
   - **分层个人记忆面板**：分栏展示「核心画像（含 `/ 800 字` 预算与『立即整理记忆』按钮）」与「情景与外部线索」，支持按状态筛选（`全部`/`生效中`/`已取代`/`已过期`/`已遗忘`）、类目徽标、来源证据链折叠、`持久留存 / 30天自然衰减` 区分提示，以及单条新增、编辑、提升为核心画像、设置有效截止日、纠偏、遗忘、撤销与物理删除。
   - **受控浏览器登录态**：集中管理小红书、Bilibili、知乎、GitHub 及自定义站点在专属浏览器中的登录态，支持一键打开右侧实时浏览器分栏扫码登录或清除站点 Cookie。
5. **底部「设置」**
   集中管理模型连接、助手身份、飞书 / Telegram 双向消息通道、联网搜索、检索与精排、容器沙盒、备份说明、通知免打扰与默认安静门槛预设（`0.45 / 0.65 / 0.80`），以及脱敏运行诊断（含运行三终态、分渠道投递、记忆整理与状态账本计数、缓存命中率与 WAL 概况）。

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
  - **最小权限默认断网与零凭据代理**：仅挂载当前话题附件 `/inputs:ro` 与交付输出 `/outputs:rw`（写入 `/outputs` 的文件自动注册为 `Artifact`），严禁挂载 `$HOME`、`~/.aide` 或任何 `*.secret`。每次沙盒运行默认 `egress: 'none'`（纯离线分析零分类器开销）；仅当显式声明 `egress: 'allowlist'` 或 `'public'` 时，才经宿主机预 DNS 防火墙代理 [proxy.ts](apps/server/src/modules/sandbox/proxy.ts)（403 拦截私网/非白名单域名，严格零凭据注入）并受统一 `PreToolUse` 权限引擎审批；宿主机外部凭据隔离于 `<home>/credentials.secret`（`CredentialVault`）。
  - **无容器优雅降级**：未安装或未启动 OrbStack / Docker 时，对话、看图、联网、浏览器、文档读取、音视频抽帧与双向 IM 全部照常可用；调用 `sandbox_exec` 给出明确环境提示，绝不在宿主机裸环境执行任意脚本。

---

## 无感上下文压缩与受控浏览器

- **网关无关的多代抗腐化上下文压缩（`compact` + 混合 `session_search`）**
  - 不依赖特定厂商私有的服务端有状态线程接口。会话期内保持系统提示、工具 Schema 与历史用户消息帧字节级稳定（消除 Turn N 历史头改写与后台工具描述漂移，前台第 2–4 轮线缆缓存命中达 `98.3%–98.7%`）；轮内工具输出采用跑道式批量卸载与 T2 不可变首次投影（生产默认 48,000 字符硬上限，服务端旁路 WeakMap 保活真实溢出回执，超长输出登记 7 天 `tool_result_refs`）。高水位、空闲或用户通过对话页 `TopicContextBar` 手动触发时，静默刷记忆并生成 `compaction_epochs` 检查点（`CheckpointState v2` 原位 `[id=... rev=...]` 修订协议、跨实体与维度家族隔离、否定取消与疑问句拦截、因果引文去旧、四节保留配额 `20%/40%/25%/15%`）。
  - 压缩在同一话题内原地生效；模型可通过 `session_search` 进行混合语义检索（附紧凑关联产物版本指针）、按 `recent=true` 浏览跨话题近况、按 `around_turn_id`（支持 `offset` 分页与单一白名单 `isAllowedEvidenceTool` 受控工具因果证据块）展开逐字原文，或按 `result_ref` 在 7 天内授权回读历史工具溢出输出。
- **免配置联网搜索与受控持久化浏览器（`~/.aide/browser-profile`）**
  - 未配置 Tavily Key 时默认通过内置公开搜索通道提供 `web_search`，配置 Tavily Key 后自动切换高速接口。
  - 受控浏览器维持独立于个人日常浏览器的单实例 `--headless=new` 持久化 Chromium 上下文（`1280×800` 视口、并发上限 2、空闲 5 分钟休眠、CDP Fetch 请求与响应双阶段阻断私网与元数据 3xx 重定向）。单一 `browser` 工具返回紧凑 ARIA 语义快照与 `[ref=eN]` 引用，外部网页统一包裹 `<untrusted_web_content>` 标签；所有浏览器交互写操作经 `inspectActionTarget` 提供 DOM 事实交由统一 `PreToolUse` 两阶段 Auto Mode 分类器裁决（仅保留结构化密码框硬锁，零正则护栏），并严禁自动绕过验证码。
  - **非阻塞工作台接管与远程降级（[ADR 170](docs/adr/170.md) / [ADR 189](docs/adr/189.md)）**：遇到登录墙或人机验证码时，桌面 Web 会话通过 `deferred_calls(kind='browser_takeover')` 挂起当前轮（不阻塞同话题后续提问，并发浏览自动使用 `:alt:<uuid>` 隔离标签页）并在右侧分栏实时投流 `<canvas>`，人工接管完成后点击「交还并继续」同页续采；手机 IM 远程或后台无人值守触发时立即降级走公开搜索交付保底结果，并在 Web 端挂起待重登提醒。

---

## 飞书 & Telegram 双向互通

- **免公网 IP 双向接入**：飞书自建应用机器人走官方 WebSocket 长连接，Telegram Bot 走长轮询，均无需公网 IP 或内网穿透；支持 6 位动态配对码与白名单锁定。
- **可靠入站与单一发件箱出站**：入站消息确认写入 `event_inbox` 后再回复通道 ACK，支持突发文本合批与前后台挂起操作 4 位确认码关联；所有前台回复（`im_reply`）、待确认提示与后台交付全部经单一 `outbox` 按收件人串行队列投递，飞书自动渲染 Interactive Card `schema: '2.0'` 安全切片，Telegram 自动编码 UTF-16 `entities`（格式被拒时单块降级纯文本），并完整支持正式 `Artifact` 原文件回传。

---

## 数据一致性备份、恢复与 Schema v4 约定

Aide 提供基于 SQLite 在线一致性快照与 SHA-256 清单校验的备份与恢复 CLI：

```sh
# 导出一致性备份快照至新目录（支持通过 AIDE_HOME 指定源数据目录）
npm run backup -- /path/to/aide-backup-snapshot

# 校验清单与全部文件 SHA-256 摘要，并原子恢复至全新的目标数据目录
npm run restore -- /path/to/aide-backup-snapshot /path/to/new-aide-home
```

- **不兼容旧库自动删除重建（常规启动）与严格核验（备份/恢复）**：当前分支使用清洁 **Schema v4**。常规启动（`openDatabase(home)`）遇到不兼容的旧版数据库（v1/v2/v3 或旧表结构）时，会自动保留全部 `*.secret` 密钥文件，删除旧 `aide.sqlite*`、`cache/retrieval` 与 `deferred-blobs` 并重建干净的 Schema v4 数据库；若检测到高于 v4 的未知未来版本，或执行 `verifyHome` / `restore` 备份核验（`verifyExisting: true`），则仍严格 fail-closed 拒绝且绝不修改原文件。
- **完整覆盖的权威状态**：话题与多代压缩检查点（`chat_topics` / `compaction_epochs`）、全量消息与索引（`turns` / `turns_fts` / `tool_result_refs`）、只追加运行日志（`runs` / `session_events`）、统一收件箱与单一发件箱（`event_inbox` / `outbox` / `inbox_notifications`）、支持链式血缘的跟进提醒与前后台非阻塞挂起（`timers` / `deferred_calls` 及 `0600` 的 `deferred-blobs/`）、双层记忆与证据链（`memories` / `memories_fts` / `memory_evidence`）、跨运行账本与整理记录（`task_progress` / `reported_items` / `dream_runs`）、磁盘附件与版本化产物（`attachments` / `artifacts` / `artifact_versions` / `artifact_followups`）以及委托与计划（`delegations` / `schedules` / `task_runs`）。
- **敏感凭据硬性排除与无模型恢复保护**：备份 100% 排除全部明文密钥文件（含 `*.secret*` 与宿主 `credentials.secret`）、浏览器 Cookie 目录（`browser-profile/`）、运行缓存（`cache/`）、SQLite WAL/SHM 及未完成分片（`*.part`），并在快照副本中清除 `channel_cursors` 内的有效配对码（`pairing:code`）与失败计数。恢复到未配置模型密钥的新目录后，服务启动会自动等待模型配置，不会消耗后台委托或 `check` 跟进的重试次数，待重新填入密钥后自动按序接续。
