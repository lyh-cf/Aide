---
name: verify-aide
description: "启动隔离的 Aide 单用户自托管实例并从真实浏览器驱动端到端用户旅程、视口内反馈断言与存储副作用核验。用于产品形态验收、UI 回归取证与 /maintain-verification-skill 巡检。"
---

# Verify Aide

Aide 是单用户自托管的持续性委托私人助手（Hono + SQLite + 本地只读文件快照 + React 工作台）。本技能在独立临时数据目录与随机回环端口上启动真实编译产物（`apps/server/dist/main.js` 与 `apps/web/dist/`），通过真实 Chromium 浏览器驱动五大核心用户旅程，同时核验**视口内可见反馈（In-Viewport Feedback）**、**零横向溢出**、**零控制台/页面未捕获异常**与**磁盘/SQLite 权威副作用**。

绝不驱动用户正在使用的默认 `~/.aide` 或 `:3765` 实例，以免污染或登出用户会话。

## Launch

先确保构建产物最新，再通过控制脚本启动完全隔离的验证实例与本地受控模型/观察源替身：

```sh
npm run build
./.agents/skills/verify-aide/scripts/control-aide.mjs launch --run-id verify-01 --evidence-dir /tmp/aide-proof-verify-01
```

`launch` 先启动一个本地替身进程（模型服务 `/provider-a/v1`、`/provider-b/v1`，Tavily 检索 `/tavily/search`，观察来源 `/fixtures/*`），再以 `AIDE_SEARCH_BASE` 指向替身、`AIDE_CALL_MAX_USD=0.20`、`AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES=1` 启动服务。测试密钥为 `verify-key-a`、`verify-key-b`、`verify-tavily-key`。

就绪判定（由 `launch` 自动完成）：
- 子进程在 stdout 输出监听地址 `http://127.0.0.1:<port>`；
- `GET /api/status` 返回 `200 {"status":"online"}`；
- `GET /api/session` 返回 `200 {"initialized":false,"profile":null}`（证明 SQLite 迁移已完成且表可读写）；
- 实例元数据写入 `/tmp/aide-verify-verify-01/instance.json`。

## Doctor

在每次驱动前或出现异常后执行只读体检：

```sh
./.agents/skills/verify-aide/scripts/control-aide.mjs doctor --run-id verify-01
```

`doctor` 核对：
1. 记录在 `instance.json` 中的 Aide 服务进程与替身进程均存活；
2. `apps/web/dist/index.html` 与 `apps/server/dist/main.js` 均存在；
3. `/api/status` 与 `/api/session` 在 3 秒内正常响应 JSON；
4. 独立数据目录内 `aide.sqlite` 存在，且服务日志不包含上面三个测试密钥。

退出码 `0` 表示实例健康可驱动；非 `0` 时先清理并重新 `launch`。

每次巡检用新的 `--run-id` 重新 `launch`：`drive` 会留下委托、资料和来源，在同一实例上重复驱动时，只有 account-and-model 与 chat-and-history 能通过，其余三项会遇到上一次留下的同名卡片而失败。

## Drive

使用稳定 ARIA 角色、表单标签（`getByLabel` / `getByRole`）驱动真实页面，而非内部测试钩子：

```sh
# 驱动单个特性映射
./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id verify-01 --feature account-and-model

# 驱动全部五大用户旅程特性映射
./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id verify-01 --feature all

# 驱动之后逐页截图，供人看界面：助手、我的委托、设置、展开的站内通知 × 1280 与 390 宽 × 浅色与深色
./.agents/skills/verify-aide/scripts/control-aide.mjs tour --run-id verify-01 --evidence-dir /tmp/aide-proof-verify-01
```

`tour` 不做功能断言，只断言每张图无横向溢出、无 `pageerror`、日志里没有密钥，每个视图从顶部起往下滚动截图，最多 4 屏（设置页滚整个页面，其余滚视图内最高的滚动区域），图片写到 `<evidence-dir>/tour/<视图>-<宽度>-<light|dark>-<第几屏>.png`，只有一屏时不带屏号。它会登录并打开站内通知抽屉，所以放在 `drive` 之后跑：抽屉打开会把未读全部标为已读。截图要逐张看，深色模式与窄屏的问题只在图里看得出来。

改动对话页的渲染后，用 `timeline-scale.mjs` 看时间线变长时的开销（每个轮数起一个隔离实例，不需要 `launch`，需先 `npm run build`）：

```sh
./.agents/skills/verify-aide/scripts/timeline-scale.mjs 100 500 2000
```

每行输出一个轮数的 `apiMedianMs`（五次近期页接口耗时中位数）、`apiBytes`（一次近期页响应文本的 UTF-8 字节数）、`apiMB`（按 MiB 换算）、`chatViewMs`（从设置切回对话页到最后一轮进入滚动区视口）、`keyMedianMs`（按键到下一帧后回调的耗时，排序取中间偏上项）和 DOM 节点数。旧版脚本曾用字符串长度表示响应大小，不能直接与字节数比较。

`chat-and-history` 自动回查一条相关记录，核对依据提示、原决定与「定位原消息」焦点。保存 `history-related.png` 与 `relatedHistory` 回执。

`chat-and-history` 在隔离库临时加入 240 轮合成历史，检查初始轮数、展开位置和搜索定位。保留 `timeline-window.png` 和 `timelineWindow` 回执，随后按合成编号清理。`timelineWindow.requests` 核对近期页、早期页、搜索及按编号定位均有请求，未请求全量对话或引用列表。随后用长回答核对回环模型实际收到的近期问答尺寸、首尾和省略提示。`timelineWindow.recentBudget` 保存文本码元数和库内原文是否完整。

关键句柄约定：
- 主导航 `navigation "主导航"`：`button` `"助手"`、`"我的委托"`、`"设置"`（用 `exact: true`）；外观切换：`button` `/^外观：/`；消息中心：`summary` `"站内通知"`（抽屉标题是「最近通知」，没有待送达时副标题「打开即算已读」）。
- 设置页左侧 `complementary "设置目录"`：连接模型、联网搜索、助手身份、个人资料、记忆、诊断。
- 助手资料：`"助手名称"`、`"头像"`、`"如何称呼我"`、`"回答要求"`、`button "保存资料"`、`button "退出登录"`。
- 模型服务：预设按钮（`"OpenAI"`、`"DeepSeek"`、`"OpenRouter"`、`"SiliconFlow"`、`"Ollama 本地"`）、`"服务地址"`、`"模型名称"`、`button "获取模型"`、`"筛选模型"`、`"API 密钥"`、`"单次调用费用上界（美元）"`、`button "验证并保存"`。
- 联网搜索 `#settings-search`：`"Tavily 搜索密钥"`、`button "保存搜索密钥"`。`chat-and-history` 先用两批长搜索核对工具配对和 48000 码元总量，回执为 `toolBudget`。再用合成超限响应核对失败说明，保存 `search-limit.png`，回执包含 `searchLimit` 和 `searchLimitBox`。
- 助手页：`searchbox "搜索记录"`、`textbox "输入消息"`（`Enter` 发送、`Shift+Enter` 换行）、隐藏的 `checkbox "启用历史提问"`（页面文字「引用」）与 `checkbox "临时交流（禁止写入记忆）"`（页面文字「无痕」）、`button "发送"`。
- `chat-and-history` 用本地合成大网页核对模型收到的截断说明与证据范围，截图 `page-coverage.png`，回执保存 `coverageText` 和 `coverageBox`。不要将脚本替身的答复视为真实模型质量评测。
- 对话页 `button "附件"` 展开 `region "本机附件"`，用「选择图片或视频」上传。图片会自动附入草稿。在 `chat-and-history` 重新打开附件，点「查看图片信息」，核对文件头尺寸、草稿文字未变、下载原件、只引用信息和确认删除，保存 `attachment-390.png`。`chat-and-history.proof.json` 的 `attachment` 记录 `imageHeader`、`imageHeaderBox`、上传和下载字节数、逐字节比对结果、引用是否包含编号和文件名、删除后下载和图片信息状态码。再用合成 WebM 点「查看视频信息」，核对时长、尺寸和保留的草稿，保存 `video-390.png`，回执在 `attachment.videoHeader` 和 `attachment.videoHeaderBox`。只用隔离实例的合成文件。
- 对话页「了解你」卡片：`region "了解你"`，内含 `button "开始"`、`"以后再说"`、`"保存并继续"`、`"跳过"`、`"好的"`。
- 设置页「有效至（可选，含当天）」选当地日期。「资料与记忆」旅程截图 `memory-deadline.png`，回执里的 `selectedDeadline` 和 `restoredDeadline` 必须相等。已过有效期的记忆在「记忆历史」中显示。
- 对话页「核对一条记忆」卡片（只在有到复查时间且仍有效的长期记忆时出现）：`region "核对一条记忆"`，内含 `button "还是这样"`、`"有变化"`（`aria-expanded`）、`"不再适用"`，展开后 `textbox "现在的情况"`、`button "保存"`（用 `exact: true`）；操作结果在卡片里的 `status`。设置页记忆卡片说明行里的「复查：YYYY/MM/DD」「该复查了」。
- 回答下方这一轮的记忆：每轮 `article` 里的 `group "这一轮的记忆"`（摘要「记忆：用到 N · 新增 N · 删除 N」，为 0 的一组不写），里面分 `region "用到"` `"新增"` `"删除"`，每条记忆是 `listitem`。「用到」里生效中的带 `button "更正"`（用 `exact: true`）、`"忘掉"`，已忘掉的带 `"恢复"`，更正时 `textbox "更正后的内容"`、`button "保存更正"`、`"取消更正"`；「新增」里生效中的带 `"撤销"`、已撤销的带 `"恢复"`；「删除」里还没恢复的带 `"恢复"`。
- 后台交付的评价：周期委托交付那一轮 `article` 里的 `group "评价这次交付"`，内含 `button "有用"`、`"没用"`（用 `exact: true`，选中时 `aria-pressed=true`），选了之后有 `textbox "补一句说明"`、`button "保存说明"` 和文字「下次执行会参考：…」。
- 回来简报：对话页顶部 `region "委托进展简报"`，标题「你不在时」；每条未读通知是一个 `listitem`，内含 `button "查看"`（在条目内定位）；`button "都看过了"`；等你决定时有 `button "前往处理待办 →"`。
- 委托卡片带 `.agreement` 类（设置页的资料卡片也带这个类），`id` 为 `delegation-<委托 id>`；后台委托卡片含「后台委托」字样，研究委托卡片含「持续观察来源」。卡片里的 `region "观察来源 <来源名>"`、`region "岗位匹配 <岗位名>"`（两个同名岗位要再按城市过滤）；`dialog "删除委托确认"`。
- `continuous-and-responsive` 在模拟版本源的分页响应中核对新增、旧对象保留和说明位置，恢复完整列表后核对提示消失。保存 `source-coverage.png`，回执 `sourceCoverage` 包含两次检查结果及提示坐标。
- 报告阅读器 `dialog "研究报告"`，内含 `region "报告追问与返工"`；顶栏抽屉里每条通知是 `region "站内通知项"`。
- 设置页点击「保存个人资料」后，用 `getByRole('alert').filter({ hasText: '资料正文过长，请分段保存' })` 定位超限提示。`materials-and-memory` 保存 `material-limit.png`，核对提示位置、输入内容和资料列表。三个入口的请求次数由 `e2e/materials.spec.ts` 核对。
- 设置页资料卡片 `region "资料 <资料名称>"`，记忆卡片 `region "记忆 <记忆内容>"`，折叠的 `group "记忆历史"`，`dialog "删除记忆范围确认"`。

特性映射目录见 [`features/README.md`](features/README.md)。

## 随机截图提问

`chat-and-history` 在 macOS 上用真实 Chromium 生成 12 张带随机六位会议编号的截图，调用服务主机的真实 Vision 识字和本地替身。替身只从当前请求的图片识别文字找编号。必须核对网页实际显示的编号，不能以「已上传」、文件头或固定答复代替。使用 `AIDE_VERIFY_IMAGE_SEED=整数` 加在 `drive` 命令前回放同一批，整数范围 1 至 2147483647。不同轮次使用全新实例。

`image-chat.json` 保存随机种子、合成输入和逐题结果。失败时检查最后一个 `passed: false` 的样本。`image-draft-*.png`、`image-reply-*.png` 核对不同视口下的附图和回答。`imageChat` 在非 macOS 上记录 `verified-unreachable`。另跑 `npx playwright test e2e/image-chat.spec.ts e2e/image-modes.spec.ts e2e/image-invalid.spec.ts`，覆盖无字、随机二进制、截断、撤下图片、删除后重试、预览时发送和视觉载荷解码。均不接触用户实例或真实外部模型。

另生成一张 1440 × 960 的三列清单，28 行使用 14 像素文字。按种子挑两行，先读一行，刷新后输入追问，再点原消息的「再次附上」。替身只从当前识字内容中查找所问代号，返回该行的唯一六位数。第三次不附清单，检查请求里没有重发识字正文。`image-rows.json` 记录目标、预览与答案，`image-rows-preview.png`、`image-rows-dark-320.png`、`image-rows-followup.png` 记录预览、深色窄屏滚到底部的末行和追问。回执 `imageChat.rows` 核对答案数、两条消息的图片引用和无图发送。另跑 `npx playwright test e2e/image-rows.spec.ts` 逐行核对八行固定回归样本。

## Evidence

资料与记忆旅程中，若合成背景问题下的「这一轮的记忆」摘要无法点击，保留 `citation-failure.json` 和 `citation-failure.png`。先检查是否收到发送响应，再核对近期页返回的回答状态、引用条数和页面是否已挂载。失败仍然终止该次验收。

所有证据统一写入 `--evidence-dir`（默认 `/tmp/aide-verify-evidence-<run-id>`），独立于运行临时目录，**必须在 `cleanup` 后完整保留**：

- `<feature>.png`：包含应用顶栏身份与操作结果状态的真实浏览器截图；
- `<feature>.proof.json`：记录触发动作、**反馈元素在当前视口内的坐标断言**（防止提示落到首屏外）、`scrollWidth <= innerWidth` 断言、`pageerror` 计数、以及第二视角只读复查（重载页面、查询 API 或核验 `0600` 文件权限与 SHA-256 摘要）。

证明标准：
1. 必须走真实网页交互路径（禁止绕过网页直接改 SQLite 冒充 UI 成功）；
2. 表单保存反馈不仅要在 DOM 中存在，其 `boundingBox` 必须落在当前浏览器视口内（`0 <= y` 且 `y + height <= viewport.height`）；
3. 涉及密钥的操作必须同时检查表单已清空、API 响应与进程日志均未回显密钥。

## Cleanup

按 `instance.json` 中登记的精确 PID 终止本次创建的子进程，并删除实例临时数据目录（绝不按进程名 `pkill`，绝不删除 `evidenceDir`）：

```sh
./.agents/skills/verify-aide/scripts/control-aide.mjs cleanup --run-id verify-01
```

清理完成后复查 `ls -la /tmp/aide-proof-verify-01`，确认截图与 `.proof.json` 证据文件仍然完好存在。

## Helpers

- `./.agents/skills/verify-aide/scripts/control-aide.mjs`：可执行（`0755`）的实例生命周期与浏览器驱动工具，支持 `launch`、`doctor`、`drive`、`cleanup` 四个子命令。替身进程的源码内嵌在这个文件的 `MOCK_SERVER_SOURCE` 里。
- `./.agents/skills/verify-aide/scripts/layout-audit.mjs`：被 `continuous-and-responsive` 导入的多视口溢出巡检模块，不单独运行。
