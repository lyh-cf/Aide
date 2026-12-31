---
name: verify-aide
description: "启动隔离的 Aide v2.0 单用户自托管实例并从真实浏览器驱动端到端用户旅程、视口内反馈断言与存储副作用核验。用于产品形态验收、UI 回归取证与 /maintain-verification-skill 巡检。"
---

# Verify Aide

Aide 是单用户自托管的持续性委托私人助手，由 Hono、SQLite、本机原生视觉与文档处理工具及 React 工作台组成。本技能在独立临时数据目录与随机回环端口上启动真实编译产物 `apps/server/dist/main.js` 与 `apps/web/dist/`，通过真实 Chromium 浏览器驱动五大核心用户旅程，同时核验视口内可见反馈、零横向溢出、零页面未捕获异常与磁盘及 SQLite 权威副作用。

绝不驱动用户正在使用的默认 `~/.aide` 或 `:3765` 实例，以免污染或登出用户会话。

## Launch

先确保构建产物最新，再通过控制脚本启动隔离验证实例与本地受控替身服务:

```sh
npm run build
./.agents/skills/verify-aide/scripts/control-aide.mjs launch --run-id verify-01 --evidence-dir /tmp/aide-proof-verify-01
```

`launch` 先启动本地替身进程，提供模型服务 `/provider-a/v1` 与 `/provider-b/v1`、向量接口 `/*/embeddings`、免配置公开搜索 `/keyless`、Tavily 检索 `/tavily/search`、Telegram Bot 接口 `/telegram/*` 以及巡检与网页夹具 `/fixtures/*`。随后 `launch` 以独立 `AIDE_HOME`、`PORT=0`、`AIDE_CALL_MAX_USD=0.20`、`AIDE_BROWSER_ALLOW_LOOPBACK_TEST=1`、`AIDE_SEARCH_BASE`、`AIDE_KEYLESS_SEARCH_URL`、`AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS=0`、`AIDE_TEST_PAGE_ORIGIN` 启动 Aide 服务。四个测试密钥为 `verify-key-a`、`verify-key-b`、`verify-tavily-key`、`verify-tg-token`，均严禁出现在服务日志或页面正文中。

就绪判定由 `launch` 自动完成:
- 子进程在 stdout 输出监听地址 `http://127.0.0.1:<port>`。
- `GET /api/status` 返回 `200 {"status":"online"}`。
- `GET /api/session` 返回 `200 {"initialized":false,"profile":null}`，确认 SQLite 建表已完成且表可读写。
- 实例元数据写入 `/tmp/aide-verify-verify-01/instance.json`。

## Doctor

在每次驱动前或出现异常后执行只读体检:

```sh
./.agents/skills/verify-aide/scripts/control-aide.mjs doctor --run-id verify-01
```

`doctor` 核对以下项目:
1. `instance.json` 记录的 Aide 服务进程与替身进程均存活。
2. `apps/web/dist/index.html` 与 `apps/server/dist/main.js` 均存在。
3. `/api/status` 与 `/api/session` 在 3 秒内返回正常 JSON。
4. 独立数据目录内 `aide.sqlite` 存在，且 `server.log` 不包含四个测试密钥中的任何一个。

退出码 `0` 表示实例健康可驱动。退出码非 `0` 时先执行 `cleanup` 再用新的 `--run-id` 重新 `launch`。

每次完整巡检都使用全新的 `--run-id` 启动干净实例。单特性演练另起实例，避免已有配置、资料和话题改变初始状态。

## Drive

控制脚本通过真实界面驱动，使用精确的 ARIA 角色名称与表单标签。完整验收需在同一实例按顺序执行以下命令。

```sh
# 单项演练可将 all 换成特性名称
# 完整验收使用 all，覆盖五大旅程
./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id verify-01 --feature all --evidence-dir /tmp/aide-proof-verify-01
./.agents/skills/verify-aide/scripts/control-aide.mjs monkey --run-id verify-01 --evidence-dir /tmp/aide-proof-verify-01
./.agents/skills/verify-aide/scripts/control-aide.mjs smoke-kernels --run-id verify-01 --evidence-dir /tmp/aide-proof-verify-01

# 可选巡览，用于采集五个视图的多屏截图
./.agents/skills/verify-aide/scripts/control-aide.mjs tour --run-id verify-01 --evidence-dir /tmp/aide-proof-verify-01
```

`tour` 依次遍历 `chat`、`delegations`、`library`、`settings` 与展开抽屉的 `inbox` 五个视图，在 `1280` 与 `390` 两种宽度以及 `light` 与 `dark` 两种配色下滚动截取最多 4 屏，输出到 `<evidence-dir>/tour/<view>-<width>-<light|dark>.png` 或带屏号的文件，并写入 `tour.proof.json`。在 v2.0 中打开「站内通知」抽屉不会自动清空未读计数，仍建议将 `tour` 放在 `drive` 之后运行，以便截图中包含真实对话、产物与资料状态。

改动时间线渲染或分页逻辑后，运行 `timeline-scale.mjs` 测量不同历史规模下的开销。该脚本自行创建隔离实例，运行前只需 `npm run build`:

```sh
./.agents/skills/verify-aide/scripts/timeline-scale.mjs 100 500 2000
```

每行输出对应轮数的 `apiMedianMs`、`apiBytes`、`apiMB`、`chatViewMs`、`keyMedianMs` 与 DOM 节点数。

关键界面句柄约定:
- 侧栏「全局导航侧栏」顶部提供带加号图标与文案的 `button "新话题"` 及搜索按钮。「主导航」提供「主对话」「委托与产物」「资料与记忆」「设置」四个入口。「独立话题列表」只展示用户自行创建的话题。
- 单层统一顶栏 `.app-topbar` 的 `.topbar-context-title` 显示当前视图或独立话题名称；处于对话页时同层承载 `.topic-context-pill`（「独立话题 · 独立上下文」）、`.activity-pulse-pill`、`searchbox "搜索记录"` 与 `checkbox "临时交流（禁止写入记忆）"`（不再出现第二层 `.chat-utility-bar` 或重复的「返回主对话」按钮）。「站内通知」抽屉支持查看未读、全部标为已读、定位结果及点击 `button "免打扰设置"` 跳转 `#settings-notifications`。外观按钮按 `aria-label`（`外观：自动` / `外观：浅色` / `外观：深色`）匹配完整名称（窄容器下自动折叠为纯图标）。
- 设置页 `#settings` 左侧 `complementary "设置目录"`: 依次含 `"连接模型"`、`"助手身份"`、`"双向消息通道"`、`"联网搜索"`、`"检索与精排"`、`"容器沙盒"`、`"备份与恢复"`、`"通知与免打扰"`、`"诊断"` 共九项快捷锚点。
- 模型与首次跳转: 首次在未配置模型的实例上点击 `button "验证并保存"` 通过后，工作台自动跳转到 `主对话` 并在顶栏显示 `.verified-toast-pill` `"已验证 · <模型名>"`。已在设置页存在模型时再次保存留在设置页，显示 `"配置已保存"`。
- 双向消息通道 `#settings-channels`: `通道配对码` 展示 6 位数字配对码，`button "刷新配对码"` 轮换配对码；提供 `form "飞书机器人配置"` 与 `form "Telegram Bot 配置"`（含 `"Telegram 服务地址"`、`"Telegram Bot Token"`、`button "测试 Telegram 连接"`、`button "启用并保存 Telegram"` 与 `button "停用 Telegram 通道"`），密钥写入 `0600` 权限的 `channels.secret`。飞书长连接在完整分片鉴权并确认持久入库后才回复 200 ACK（写库失败回复 500 且零未处理拒绝）；发件箱按 `(channel, recipientId)` 独立通道并发派发（同收件人严格 FIFO，Telegram 慢请求不阻塞飞书）。挂起的待确认操作在 IM 端下发 4 位十六进制确认码，支持 `同意/拒绝/回复 #XXXX` 精确关联恢复与多条待确认歧义提示，并在恢复完成后通过 `defer_final` 回传结果。出站投递时飞书富文本自动走 Interactive Card `schema: '2.0'`（28 KB 与 ≤5 表安全切片，格式拒绝时单块降级纯文本），Telegram 走 UTF-16 `entities` 富文本切片。
- 联网搜索 `#settings-search`、检索与精排 `#settings-embedding` 与容器沙盒 `#settings-sandbox`: 联网搜索未配置 Tavily 时默认显示 `"默认就绪 · 免配置搜索"`，保存有效密钥后显示 `"已验证并保存 Tavily 增强密钥"` 与 `"已启用 · Tavily"`，写入 `0600` 的 `search.secret`；检索与精排卡片如实展示运行状态徽标（`"本机语义向量就绪"` / `"本机模型加载中"` / `"纯词面降级"` / `"云端向量 · <模型>"`）、三语料覆盖率与云端外发语料勾选（默认仅记忆），启用云端向量写入 `0600` 的 `embedding.secret` 并支持 `"切回本机语义向量"`，折叠区支持配置可选云端 `/rerank` 精排（`0600` 的 `rerank.secret`）与可选云端语音转写 STT（`0600` 的 `stt.secret`）；容器沙盒展示运行时状态徽标与 `button "重新检测"`。
- 「资料与记忆」下的「受控浏览器登录态」提供四个预置站点，支持在工作台右侧单实例 `complementary "受控浏览器"` 分栏（CDP 实时画面投流 + 画布键鼠反向投射与独占控制租约，不再杀进程另弹宿主机桌面窗口）点击 `"打开浏览器登录"` / `"接管"` / `"交还并继续"` 完成扫码登录或人机验证。用自定义站点 `douban.com` 依次验证添加、刷新状态、清除站点 Cookie 和移除，复查站点列表，不执行外站登录。
- 主对话输入、统一添加文件与右侧受控浏览器分栏: 顶栏 `searchbox "搜索记录"`、当前挂载会话内跨轮生效的 `checkbox "临时交流（禁止写入记忆）"`（刷新页面后默认复位关闭，无痕轮次不进入模型历史检索；开启后输入框 `.chat-composer.composer-incognito` 占位符切换为 `"无痕交流 · 保留历史，不读写个人记忆…"`）、`textbox "输入消息"` 与统一文件入口 `getByLabel('添加文件', { exact: true })`。Web 与 IM 共用持久化 `runPhase / admissionSeq` 准入队列（新请求返回 `202`、同编号幂等重放 `204`、冲突 `409`、关停拒绝 `503`；前端每打开会话按 `admissionSeq` 仅订阅一个活跃轮 SSE 流；待恢复的 IM 中断轮提供 `button "停止恢复"` 并禁用普通编辑/重生成）。`/api/private/progress` SSE 推送七领域 JSON 计数快照（跨重连保留基线，仅刷新变更领域），时间线最新页与旧页解耦刷新（异常时分别提示 `"无法刷新对话，请重试"` / `"早期对话刷新失败，已保留上次内容"` 与 `"重新刷新对话"`）。所有 JSON 命令与无体操作路由实行失败关闭与解码前 256 KiB 上限（坏 JSON 或未知字段返回 `400`，超限返回 `413`）。常规无拦截浏览默认不自动展开右侧分栏，消息流内展示浏览器卡片与 `button "打开浏览器"`（展开后显示 `"已在右侧分栏打开"` 并通过 WebSocket `/api/private/browser/live` 绘制实时 `<canvas>` 画面；CDP Fetch 在请求与响应双阶段拦截向私网与云元数据地址的 3xx 重定向并支持崩溃标签页自动恢复）；遇到登录或验证码拦截时，桌面 Web 会话通过非阻塞 `deferred_calls(kind='browser_takeover')` 挂起当前轮（不阻塞同话题后续对话，必要时自动分配 `:alt:<uuid>` 隔离标签页），同时自动滑出右侧 `complementary "受控浏览器"` 分栏并高亮 `button "接管"`（不抢输入框键盘焦点），与 `complementary "产物预览"` 共享单一 `.right-workspace` 右栏槽位并通过顶部 `tablist "右侧工作台分栏切换"`（`tab "浏览器"` | `tab "产物"`）切换。受外部内容污点锁定的高权限写入（核心记忆、遗忘、委托与跟进计时器增改控）及中途（`round > 0`）澄清统一挂起为 `region "待确认操作"`（`DeferredCallCard`，走 `POST /api/private/chat/deferred/:id/resolve`，提供 `批准并执行` / `拒绝` / `提交回答` / `改用公开搜索` / `重新打开页面继续`），挂起图片剥离至 `0600` 的 `<home>/deferred-blobs/` 并在备份恢复时逐文件核验 SHA-256。上传文档挂载 `region "本条消息的文档"` 并通过磁盘指针交由 `file_read` 按需分页读取；上传音视频挂载 `region "本条消息的附件"`；上传、粘贴或拖放图片挂载 `region "本条消息的图片"`。已完成轮次支持原地 `button "重新生成"`、原地 `button "编辑提问"`（`"编辑提问内容"` 与 `"发送修改"`）以及划词浮出的 `button "引用所选内容"`。模型推理过程与工具旁白统一收进 `思考与执行轨迹`（前台 `kind='chat'` 位于正文上方，流式工具阶段自动展开，正文结算后自动折叠为一行摘要；后台交付 `kind='task'` 实行结果优先，先展示完整正稿与产物卡片，再于下方附默认折叠的执行轨迹）；首轮（`round = 0`）缺少关键约束的开放请求通过 `region "确认关键偏好"` 弹出多题单卡澄清（`推荐` 徽标不默认预选，支持 `跳过` 与 `确认并继续`，提交后原卡原位打勾只读回显，底部输入框全程保持可用）。模型调用 `session_search` 回查原文后，展开轨迹核验「工具调用」记录与返回的文档标识，再从「搜索记录」点击「定位消息」。
- 委托与产物: 干净轮次自然语言调用 `create_delegation` 直接生效，无 `$0` 草稿确认门槛；当轮受外部不可信内容或同话题污点历史影响时，由结构化只读污点锁与统一 `PreToolUse` 权限引擎挂起为非阻塞 `region "待确认操作"`（清晰展示清洗后的条款、计划与涉及网址，用户点 `批准并执行` 后按冻结参数生效并自动继承建单当轮的初始观测基线；后台委托或跟进运行触及污点或高风险操作时同样挂起 24h TTL 的后台待确认操作，于主对话顶部 `BackgroundDeferredBar` 与 IM 4 位确认码双向审批），不再使用旧版正则 URL 溯源或浏览器写操作正则硬编码特判。后台运行亦支持链式调用 `set_followup_timer`（`chain_depth <= 3`、单次最多 2 个、全局 20 个，父委托暂停/取消自动级联取消）。后台交付正文仅保留末次工具调用后的最终汇总结论（剥离工具前的过渡思考旁白），结算与单一 `outbox` 同事务原子提交。对话时间线内仅挂载轻量 `region "委托回执"`（含 `button "管理委托"` 跳转 `#delegation-<id>`）；管理页卡片主操作行收敛为 `"立即执行"`、`"修改"`、`"暂停"` / `"恢复"`、`"结束委托"`（合并归档取消与停未来，不再裸露 `"取消委托"` / `"只停未来"`）与右侧 `"删除委托"`，折叠区含 `"查看约定"`、`"历史版本"` 与 `"设置持续运行计划"`。周期巡检受统一 `outbox` 静默门槛（默认 `0.65`，支持设置页 `默认安静门槛` 预设与同修订交付评价有界校准）与 `NO_REPLY` / `notify_user(false)` 约束：无变化或未达安静门槛时更新 `巡检健康状态` 为 `"检查正常，暂无新变化（已静默检查 N 次）"`，不写入对话轮次或未读通知，同时通过 `settleSilentMemories` 沉淀工具轮获取的情景线索；若当次巡检所有外部来源读取均失败则结算为 `read_failed`（显示 `"来源读取受阻，暂时无法确认变化"`），不虚增静默计数也不覆盖旧基准，连续第 3 次失败时按代次去重发送一次站内与跨端 IM 健康告警并在卡片标出 `"连续 N 次读取失败"`（后续连续失败不重复刷屏，恢复健康后归零并推进代次）。点击 `"打开产物 <标题>"` 在右侧打开非模态分栏 `complementary "产物预览"`，主对话输入框保持可见可用，分栏内含 `navigation "目录"`、`region "产物追问与修订"`（`"追问"` 与 `"修订生成新版"`）、`group "产物版本"`、`"下载"` 与 `"关闭产物预览"`；SVG 产物通过受限 CSP 隔离脚本与外链后支持安全图像预览。删除委托后产物仍保留在「产物库」，可单独删除。
- 「资料与记忆」下的「个人资料库」支持上传不超过 256 MiB 的文件、新建 Markdown 笔记、编辑标题和备注、下载与删除（仍被产物版本或待结算沙盒引用的原件删除返回 HTTP 409 保护）。个人记忆采用**索引优先**架构：前台系统提示仅置顶 ≤800 字高优先核心画像与服务端封闭类目 `记忆目录`（零自由文本且排除 `external_untrusted`），后台 `kind='task'` 默认不自动载入前台短期上下文而以纯计数一行提示引导 `session_search`（支持混合语义、`recent=true` 纯时间倒序跨话题浏览与 7 天授权 `result_ref` 回读）；模型通过 `memory_search` / `memory_read`（支持 `category`/`alt_queries`/`include_history`、历史防循环提示、`memoryKind` 区分衰减与按需子进程多语种 ONNX 编码器回退 `local:nl300`）按需混合语义检索并纳入回答下方「这一轮的记忆」引用；跨运行状态由 `task_progress` 与 30 天 `reported_items`（`topic` 作用域供同话题跟进与前台 `reported_check` 共享，显式 `event_key` 优先去重 + 读取失败不计静默）持久化；个人记忆卡片提供 `.dream-status`、`button "立即整理记忆"`（Dreaming v2 支持证据链 `memory_evidence`、跨轮协商对称极性与整数字核验、非双槽取代、原始可信情景综合及传递式即时失效）、按状态筛选胶囊（`全部`/`生效中`/`已取代`/`已过期`/`已遗忘`）、类目徽标与来源证据展开；长会话对话页在 `.conversation-scroll` 内挂载 `TopicContextBar`（随 `chat` 进度自动刷新）查看 `compaction_epochs` 检查点代次并支持带聚焦引导的手动压缩。「了解你」第一题写入「核心画像」，第二题写入「情景与外部线索」，第三题追加到「回答要求」。核验回答下方「这一轮的记忆」、按需 `memory_search` 情景引用、情景提升、限期、编辑、纠正、遗忘、撤销与单条删除。

特性映射索引见 [`features/README.md`](features/README.md)。

## 可复现截图与识字回退核验

`chat-and-history` 在 macOS 上调用 `scripts/image-chat.mjs`，用真实 Chromium Canvas 合成带伪随机六位会议编号的 PNG、JPEG、WebP 图片，覆盖文件选择上传、剪贴板粘贴、工作区拖放、移除重选与同图重传，跨 `1280`、`768`、`390`、`360`、`320` 宽度发送 6 轮默认视觉消息。本地替身解码请求中的 `image_url` 数据并调用本机 `apps/server/dist/image-input text` 核实画面编号，同时校验 `body.tools` 非空、本轮图片输入未夹带文件名以及消息气泡内缩略图 `img.turn-image-thumb` 正常加载。

随后脚本临时将模型切到 `ocr-fallback-model`，验证纯文本模型对 `image_url` 返回 HTTP 400 时，Aide 在同一轮自动降级执行本机 Vision 识字并通过本地识字回退文本完成重试回答，结束后恢复 `verify-model-b`。默认种子为 `836576960`，通过环境变量 `AIDE_VERIFY_IMAGE_SEED=整数`（1 至 2147483647）切换种子复现样本，结果保存在 `image-chat.json`。

最后脚本生成一张 1440 × 1110、含 28 行三列数据的清单截图，核验 `390` 与深色 `320 × 568` 窄屏下的预览与输入框不被遮挡。首轮提问读取一行后重载页面，第二轮不重新附图直接追问另一行代号，验证多轮历史附图上下文持续可见。第三轮发送 `"这次不附清单"`，验证本轮未新附图片而历史附图仍保留在上下文中，结果写入 `image-rows.json`。

## Evidence

所有证据统一写入 `--evidence-dir`（默认 `/tmp/aide-verify-evidence-<run-id>`），独立于实例运行目录，必须在 `cleanup` 后完整保留:

- `<feature>.png`: 包含工作台导航与操作结果状态的真实浏览器截图。
- `<feature>.proof.json`: 记录触发动作、关键反馈元素在当前视口内的 `boundingBox` 坐标断言、横向溢出像素差、`pageErrors: 0`、`secretsInLogs: false`，以及重载页面、查询私有接口或校验 `0600` 密钥文件权限的第二视角复查结果。
- 资料与记忆旅程若在点击 `"这一轮的记忆"` 摘要时失败，自动写出 `citation-failure.json` 与 `citation-failure.png` 供诊断，并照常报错终止验收。
- `layout-audit.mjs` 记录各界面的对比度、点击区域、表单约束、展开态裸控件卫生、滚中态切字遮挡、单右栏并列禁止、水平轴线对齐与鼠标点击无粘滞焦点框检查。完整流程覆盖 56 组基准视图组合（含 `主对话+产物抽屉` 与 `主对话+浏览器分栏`，叠加桌面/中屏侧栏重命名展开态时共 60 组），且 `violationCount` 为 0。
- `monkey-pass.proof.json` 记录实际执行的操作次数、页面异常和服务端 5xx。
- `smoke-kernels.proof.json` 记录六项内核测量及判定，要求 `allPassed` 为真。模型网关使用回环脚本，文件、SQLite、媒体处理、浏览器及本机向量走实际实现。

证明标准:
1. 必须走真实网页交互路径，禁止绕过网页直接改 SQLite 冒充界面操作成功。
2. 关键保存与错误反馈不仅要在 DOM 中存在，其 `boundingBox` 必须落在当前浏览器视口高度内（`0 <= y` 且 `y + height <= viewport.height`）。
3. 涉及密钥的操作必须同时检查输入框已清空、文件权限为 `0600`、页面与服务日志均未回显密钥。

## Cleanup

按 `instance.json` 登记的精确 PID 终止本次创建的 Aide 服务进程与替身进程，并删除临时 `AIDE_HOME`，绝不按进程名粗暴终止，也绝不删除 `evidenceDir`:

```sh
./.agents/skills/verify-aide/scripts/control-aide.mjs cleanup --run-id verify-01
```

清理完成后复查 `ls -la /tmp/aide-proof-verify-01`，确认截图与 `.proof.json` 证据完整保留。

## Helpers

- `scripts/control-aide.mjs` 提供 `launch`、`doctor`、`drive`、`monkey`、`smoke-kernels`、`tour`、`cleanup`，同时管理本地服务与夹具。
- `./.agents/skills/verify-aide/scripts/image-chat.mjs`: 被 `chat-and-history` 导入的多模态视觉、HTTP 400 自动识字回退与多轮清单核验模块。
- `scripts/layout-audit.mjs` 在 1280、900、390、320 像素宽度下逐一检查明暗主题。完整旅程覆盖四个主界面、独立话题、打开产物预览的主对话以及打开受控浏览器分栏的主对话（含单右栏页签共存）。可点击目标桌面最小 28 × 28 像素，移动端最小 32 × 32 像素。
- `./.agents/skills/verify-aide/scripts/timeline-scale.mjs`: 独立运行的长对话渲染与分页性能测量脚本。
