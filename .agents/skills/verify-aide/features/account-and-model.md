# Account and model service

用户初始化唯一本机账户，在全局侧栏建立助手身份，首次验证模型后直接进入主对话看到欢迎问候；无需重启服务或编辑配置文件，即可在网页上管理兼容 Chat Completions 的模型服务、飞书与 Telegram 双向消息通道、免配置与 Tavily 联网搜索、本机与云端记忆语义向量、容器沙盒检测以及受控浏览器站点登录态。

## Sub-features

- `auth-setup-and-session` 拒绝全空白密码建号，建号密码长度须在 12 到 256 个 UTF-16 码元之间，建号后进入「设置」。登录会话以 SHA-256 摘要保存在 SQLite `sessions` 表中，24 小时过期，服务热重启后既有登录态无损保留；退出登录后旧会话立即失效，输错密码提示「密码不正确」，正确密码重新进入。
- `sidebar-identity-and-profile` 「助手名称」为空白时提示「请填写助手名称（不能只有空白字符）」。保存「助手名称」「头像」「如何称呼我」「回答要求」后，「资料已保存」出现在当前视口内，左侧全局侧栏 `.app-sidebar h1` 显示助手名称且不再出现产品名 Aide，顶栏 `.topbar-context-title` 显示当前视图名称，浏览器标签页标题更新为「名称 · 当前视图」。服务连接正常时侧栏 `.service-status-wrap` 不显示冗余在线提示。
- `model-verify-and-first-redirect` 预设按钮（OpenAI、DeepSeek、OpenRouter、SiliconFlow、Ollama 本地）一键填入「服务地址」；非回环明文 `http://` 地址被拒绝并提示「服务地址无效：…」；地址末尾的 `/chat/completions/` 保存时自动规范化去掉。实例首次配置模型点击「验证并保存」成功后，工作台自动跳转到「主对话」，顶栏显示 `.verified-toast-pill`「已验证 · 模型名」，空对话展示欢迎语「你好，称呼，我是 名称」；若备份恢复后存在等待模型凭据的持久化排队轮次、待恢复的 `deferred_calls` 或待执行的后台委托/`check` 跟进（清洁 v3 规范表同步包含统一 `outbox`、`task_progress`、`reported_items`、`dream_runs`、`dream_processed_turns`、`timers.origin_generation` 及 `0600` 的 `<home>/deferred-blobs/` SHA-256 校验；备份仅在副本上删除 `channel_cursors` 中的 `pairing:code` 与 `pairing:failures:*` 以免恢复沿用旧配对码、调用 `recoverInterruptedDreams` 结算在途整理、将 `outbox(state='sending')` 回收为 `retry` 并清除 `claim_token`、对已达 3 次上限的在途 `task_runs` 与 `timers` 结算失败且跟进告警使用中性标题「跟进执行失败」/「无痕跟进」不回显原标题、其余在途项回队为 `retry` 且 `verifyOutboxInBackup` / `verifyJournal` 拒绝未结算运行或缺失回执，`verifyHome` 返回 `outbox` 与 `pendingOutbox` 计数，`*.secret` 不进备份；缺模型恢复副本启动时委托与 `check` 跟进跳过领取不白烧重试次数，服务启动执行 `recoverInterruptedDreams` 并按 `AIDE_DREAM_INTERVAL_MS` 默认每 6 小时调度空闲整理），模型验证通过后立即接续排队轮次、待确认项与跟进，后台委托由 5 秒恢复循环自动接续。已有模型配置时在设置页再次验证保存则留在设置页，显示「配置已保存」。
- `model-catalog-and-key-isolation` 同一服务地址下留空「API 密钥」可复用已存密钥：点击「获取模型」拉取列表，用「筛选模型」过滤并在「模型名称」下拉选择后直接保存。卡片说明标明「更换服务地址后需重新填写对应密钥」；切换「服务地址」时必须提供新密钥，空密钥提交会被服务端以 HTTP 400 拒绝。每次保存后密钥输入框立即清空，`model.secret` 文件权限为 `0600`。所有命令路由均执行失败关闭的严格 JSON 解析与 256 KiB 默认解码前字节上限（坏 JSON 或未知字段返回 HTTP 400，超限返回 HTTP 413）。
- `bidirectional-channels` 设置目录「双向消息通道」展示 6 位数字「通道配对码」（当飞书与 Telegram 均已绑定允许对象时横幅自动隐藏；入站接受独立 6 位纯数字码或 `/pair` / `/pair@Bot CODE [提问]` 单码语法，单发送者连续错码限流锁定并支持全局失败轮换，已配对会话自动剥离有效配对码），点击「刷新配对码」立即轮换，并提供「飞书机器人配置」与「Telegram Bot 配置」两张通道表单。在「Telegram Bot 配置」表单填写服务地址与 Bot Token，错误 Token 点击「测试 Telegram 连接」在视口内显示错误提示；有效 Token 测试通过后点击「启用并保存 Telegram」，视口内提示「Telegram 长轮询已启用并保存」，「Telegram 通道状态」变为包含「轮询在线」，输入框清空，`channels.secret` 权限为 `0600`。点击「停用 Telegram 通道」后提示「Telegram 通道已停用」，状态回到「未启用」。飞书长连接在完整分片鉴权并确认持久写入统一 `event_inbox` 后才回复 200 ACK（写库失败回复 500），IM 文本入站支持 700 ms 滑窗（上限 1400 ms）突发合批；针对挂起在 `deferred_calls` 中的前后台待确认操作，入站会先于常规合批识别 `同意/拒绝/回复 #XXXX`（4 位十六进制确认码，存在多项待确认且未带码时回复歧义提示），挂起轮次在未送出前若被停止、编辑或过期会撤回单一 `outbox` 中未送出的确认提示（编辑同时推进 `turn_generation`），恢复结算后通过 `defer_final` 精准投递给原收件人。前台 IM 回复（`kind='im_reply'`）、待确认提示与后台交付全部收敛至单一 `outbox`（已物理删除 `event_inbox.reply_json` 与 `deliverInboxReply`），统一走按 `(channel, recipientId)` 独立并发通道（同收件人严格 FIFO）与 Interactive Card `schema: '2.0'` 安全切片，Telegram 出站采用 UTF-16 `entities` 富文本切片与纯文本降级（格式单测由 `tools/im-outbound-format.test.ts` 与 `tools/im-rich-delivery.test.ts` 覆盖）。
- `search-keyless-and-tavily` 设置目录「联网搜索」在未配置外部密钥时默认显示「默认就绪 · 免配置搜索」，开箱即可走内置公开网页搜索。填入无效 Tavily 密钥在 HTTP 403 时提示「密钥无效，请检查后重试」（HTTP 400 时提示「密钥格式不正确」）；填入有效密钥点击「保存搜索密钥」后，视口内显示「已验证并保存 Tavily 增强密钥」，徽标变为「已启用 · Tavily」，展示「最近一次搜索：M月D日 HH:MM 成功」与「停用联网搜索」（二次确认后删除 `search.secret` 并恢复免配置搜索），输入框清空，`search.secret` 权限为 `0600`。
- `memory-embedding-and-sandbox` `#settings-embedding` 如实显示本机向量就绪、下载中或纯词面降级状态徽标及三语料覆盖率。勾选「复用主模型服务的地址与密钥」、按需设置外发语料范围并填写「Embedding 模型标识」后点击「验证并启用云端向量」，视口内提示「云端向量模型已验证并启用」，徽标变为「云端向量 · 模型名」，写入 `0600` 的 `embedding.secret`；点击「切回本机语义向量」提示「已切回本机语义向量」并恢复默认徽标。折叠区「精排（Reranker）」支持配置可选云端 `/rerank` 接口写入 `0600` 的 `rerank.secret` 与一键关闭。`#settings-sandbox` 展示「已就绪 · OrbStack」「已就绪 · Docker」或「未启动 · 优雅降级」徽标，支持点击「重新检测」即时刷新。
- `controlled-browser-profiles` 「资料与记忆」下的「受控浏览器登录态」提供四个预置站点，支持点击「打开浏览器登录」在工作台右侧单实例 `complementary "受控浏览器"` 分栏内直接接管扫码或过验证码（完成后点「交还并继续」或卡片上的「我已完成登录」/「我已完成验证」；对话内触发人机拦截时走非阻塞 `browser_takeover` 挂起并在同话题新提问需要浏览时自动分配 `:alt:<uuid>` 隔离标签页），也支持添加自定义域名、名称、刷新状态、清除站点 Cookie 和移除。匿名 Cookie 或仅通过人机验证码不会将站点虚标为「已保存登录态」。

## How to get to it (user POV)

- 首次打开服务根地址进入建号页，创建账户后自动打开「设置」（`#settings`）。
- 已登录时通过左侧主导航切换「设置」与「资料与记忆」；在「设置」页通过左侧「设置目录」跳转到「连接模型」「助手身份」「双向消息通道」「联网搜索」「检索与精排」「容器沙盒」「备份与恢复」「通知与免打扰」或「诊断」卡片。
- 在「资料与记忆」页点击「受控浏览器登录态」滚动定位站点登录态管理区域（区域默认展开）。

## Driving it with control-aide.mjs

Preconditions:

- `doctor` 通过。`launch` 已为隔离实例注入 `AIDE_SEARCH_BASE`、`AIDE_KEYLESS_SEARCH_URL`、`AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS=0` 与 `AIDE_TEST_PAGE_ORIGIN`。
- 脚本先查 `GET /api/session`：未初始化时完整走空白密码拦截与建号；已初始化时直接登录或继续。

脚本依次执行:

- **建号与助手身份。** 输入 12 个空格建号，断言「密码不能只有空白字符」在视口内，改用有效密码建号。进入「设置」后将「助手名称」填为空格保存，断言「请填写助手名称」提示在视口内；改为名称「知微」、头像 🌿、称呼「老罗」保存，断言「资料已保存」在视口内、`.app-sidebar h1` 为「知微」且侧栏不含 `Aide`、顶栏 `.topbar-context-title` 为「设置」、标签页标题为 `知微 · 设置`、`.service-status-wrap` 为空。
- **首次模型验证与自动跳转主对话。** 点「DeepSeek」核对预填地址，填非回环明文 `http://external.example.com/v1` 断言「服务地址无效」在视口内。随后填 `mockBaseA + '/chat/completions/'`、`model-a1` 与 `verify-key-a` 点击「验证并保存」，断言首次保存自动跳转到「主对话」，`.verified-toast-pill`「已验证 · model-a1」与欢迎语「你好，老罗，我是 知微」均在视口内。切回「设置」，核对服务地址末尾已被规范化且密钥框已清空。
- **模型目录筛选、密钥复用与换地址重填。** 点「获取模型」，在「筛选模型」填 `a2`，下拉选中 `model-a2`，截图 `model-selection.png`，留空密钥保存并等待「已验证 · model-a2」。接着向 `POST /api/private/model` 提交 `mockBaseB` 与空密钥断言返回 400，再在页面填 `mockBaseB`、`verify-model-b` 与 `verify-key-b` 保存，断言「配置已保存」在视口内且 `model.secret` 权限为 `0600`。
- **双向消息通道。** 在「设置目录」点「双向消息通道」，读取 6 位「通道配对码」并点「刷新配对码」核对轮换生效。在 Telegram 表单填 `mockOrigin + '/telegram'` 与错误 Token 点「测试 Telegram 连接」，断言错误提示在视口内；换填 `verify-tg-token` 测试通过后点「启用并保存 Telegram」，断言「Telegram 长轮询已启用并保存」在视口内、「Telegram 通道状态」含「轮询在线」、输入框已清空且 `channels.secret` 权限为 `0600`。随后点「停用 Telegram 通道」恢复「未启用」，避免空闲轮询干扰后续旅程。
- **联网搜索、检索与精排与容器沙盒。** 点「联网搜索」，未配置时核对「默认就绪 · 免配置搜索」；填错误密钥断言「密钥无效，请检查后重试」在视口内；填 `verify-tavily-key` 保存，断言「已验证并保存 Tavily 增强密钥」在视口内、徽标变为「已启用 · Tavily」且 `search.secret` 为 `0600`。滚到 `#settings-embedding` 核对如实状态徽标，勾选复用主模型密钥并填 `text-embedding-3-small` 启用云端向量，断言「云端向量模型已验证并启用」在视口内、`embedding.secret` 为 `0600`，再点「切回本机语义向量」恢复默认；展开「精排（Reranker）」折叠区验证启用云端 `/rerank`、`rerank.secret` 为 `0600` 与关闭恢复。滚到 `#settings-sandbox` 核对状态徽标并点击「重新检测」。
- **受控浏览器站点。** 在「资料与记忆」中核对小红书、Bilibili、知乎、GitHub。添加 `douban.com` 并命名为「豆瓣」，点击「刷新状态」后确认仍显示「未登录」。点击「清除站点 Cookie」核对成功反馈，移除站点后复查界面和私有接口均已删除。
- **退出、重登与持久化。** 回到「设置」点击「退出登录」，输入错误密码断言「密码不正确」在视口内；用正确密码重新登录并重载页面，核对配置持久保留、无横向溢出，截图 `account-and-model.png`。
- **执行命令。** `./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id <id> --feature account-and-model`

脚本不覆盖、需要时手动核对:

- 「单次调用费用上界（美元）」输入边界校验、除 DeepSeek 外的其他预设按钮，以及「尚未切换，仍在使用 X」和「恢复当前配置」提示。
- 联网搜索的二次点击确认停用（「停用联网搜索」后点「再点一次确认停用」删除 Tavily 凭据并切回免配置搜索），驱动保留已启用状态供后续对话工具预算测试使用。
- 真实外站二维码登录和授权。独立浏览器测试使用本机站点验证接管流程。

## Gotchas

- 首次配置模型与后续修改模型的保存后落点不同：只有之前尚未保存过模型时，「验证并保存」才会跳转到「主对话」并弹出顶栏 `.verified-toast-pill`；已有模型时留在「设置」页卡片内提示「配置已保存」。`ensureAuthenticatedAndConfigured` 与本特性驱动都必须等待对应落点完成后再做下一步导航。
- Telegram 启用后会立即启动后台 `getUpdates` 轮询。`launch` 传入 `AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS=0` 并在替身中加入短延迟防止空转，脚本核验完 `channels.secret` 后立即停用通道，保持后续旅程请求日志干净。
- `SECRETS` 同时包含 `verify-key-a`、`verify-key-b`、`verify-tavily-key` 与 `verify-tg-token`，单跑本特性核对 `server.log` 零泄密，完整 `--feature all` 还在 `continuous-and-responsive` 展开七子系统诊断面板核对页面零密钥回显。
