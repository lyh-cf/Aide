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

`launch` 先启动本地替身进程，提供模型服务 `/provider-a/v1` 与 `/provider-b/v1`、向量接口 `/*/embeddings`、免配置公开搜索 `/keyless`、Tavily 检索 `/tavily/search`、Telegram Bot 接口 `/telegram/*` 以及巡检与网页夹具 `/fixtures/*`。随后 `launch` 以独立 `AIDE_HOME`、`PORT=0`、`AIDE_CALL_MAX_USD=0.20`、`AIDE_SEARCH_BASE`、`AIDE_KEYLESS_SEARCH_URL`、`AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS=0`、`AIDE_BROWSER_HANDOFF_MODE=mock` 启动 Aide 服务。四个测试密钥为 `verify-key-a`、`verify-key-b`、`verify-tavily-key`、`verify-tg-token`，均严禁出现在服务日志或页面正文中。

就绪判定由 `launch` 自动完成:
- 子进程在 stdout 输出监听地址 `http://127.0.0.1:<port>`。
- `GET /api/status` 返回 `200 {"status":"online"}`。
- `GET /api/session` 返回 `200 {"initialized":false,"profile":null}`，确认 SQLite 迁移已完成且表可读写。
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

每次完整巡检都使用全新的 `--run-id` 启动干净实例。`drive` 会在隔离库中创建资料与产物，重复在同一实例上驱动 `materials-and-memory` 会遇到同名资料卡片。

## Drive

控制脚本全部通过稳定 ARIA 角色与表单标签驱动真实界面，不依赖内部测试钩子:

```sh
# 驱动单个特性映射
./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id verify-01 --feature account-and-model

# 驱动全部五大用户旅程特性映射
./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id verify-01 --feature all

# 驱动后逐页巡览截图: 主对话、委托与产物、资料与记忆、设置、展开的站内通知
./.agents/skills/verify-aide/scripts/control-aide.mjs tour --run-id verify-01 --evidence-dir /tmp/aide-proof-verify-01
```

`tour` 依次遍历 `chat`、`delegations`、`library`、`settings` 与展开抽屉的 `inbox` 五个视图，在 `1280` 与 `390` 两种宽度以及 `light` 与 `dark` 两种配色下滚动截取最多 4 屏，输出到 `<evidence-dir>/tour/<view>-<width>-<light|dark>.png` 或带屏号的文件，并写入 `tour.proof.json`。在 v2.0 中打开「站内通知」抽屉不会自动清空未读计数，仍建议将 `tour` 放在 `drive` 之后运行，以便截图中包含真实对话、产物与资料状态。

改动时间线渲染或分页逻辑后，运行 `timeline-scale.mjs` 测量不同历史规模下的开销。该脚本自行创建隔离实例，运行前只需 `npm run build`:

```sh
./.agents/skills/verify-aide/scripts/timeline-scale.mjs 100 500 2000
```

每行输出对应轮数的 `apiMedianMs`、`apiBytes`、`apiMB`、`chatViewMs`、`keyMedianMs` 与 DOM 节点数。

关键界面句柄约定:
- 全局侧栏 `complementary "全局导航侧栏"` (`.app-sidebar`): 标题 `h1` 显示助手名称，顶部带 `button "折叠侧边栏"`（折叠后为 `"展开侧边栏"`）与 `button "+ 新话题"`；主导航 `navigation "主导航"` 含四个精确名称按钮 `"主对话"`、`"委托与产物"`、`"资料与记忆"`、`"设置"`；新建独立话题后侧栏展示 `region "独立话题列表"`。
- 顶栏 `.app-topbar`: `.topbar-context-title` 显示当前视图或独立话题名称；右侧含 `summary` `"站内通知"`（打开 `.notifications-drawer` 非破坏性展示 `"N 条未读"` 与 `button "全部标为已读"`，每条为 `region "站内通知项"`）以及外观切换按钮 `/^外观：/`。
- 设置页 `#settings` 左侧 `complementary "设置目录"`: 含 `"连接模型"`、`"助手身份"`、`"双向消息通道"`、`"联网搜索"`、`"容器沙盒"`、`"通知与免打扰"`、`"诊断"`，页面同时包含 `#settings-embedding` 记忆语义向量卡片。
- 模型与首次跳转: 首次在未配置模型的实例上点击 `button "验证并保存"` 通过后，工作台自动跳转到 `主对话` 并在顶栏工具条显示 `.verified-toast-pill` `"已验证 · <模型名>"`。已在设置页存在模型时再次保存留在设置页，显示 `"配置已保存"`。
- 双向消息通道 `#settings-channels`: `通道配对码` 展示 6 位数字配对码，`button "刷新配对码"` 轮换配对码；`form "Telegram Bot 配置"` 含 `"Telegram 服务地址"`、`"Telegram Bot Token"`、`button "测试 Telegram 连接"`、`button "启用并保存 Telegram"` 与 `button "停用 Telegram 通道"`，密钥写入 `0600` 权限的 `channels.secret`。
- 联网搜索 `#settings-search`、语义向量 `#settings-embedding` 与容器沙盒 `#settings-sandbox`: 联网搜索未配置 Tavily 时默认显示 `"默认就绪 · 免配置搜索"`，保存有效密钥后显示 `"已验证并保存 Tavily 增强密钥"` 与 `"已启用 · Tavily"`，写入 `0600` 的 `search.secret`；语义向量默认显示 `"默认就绪 · 本机免配置语义向量"`，启用云端向量后写入 `0600` 的 `embedding.secret` 并支持 `"切回本机语义向量"`；容器沙盒展示运行时状态徽标与 `button "重新检测"`。
- 受控浏览器登录态: 位于 `资料与记忆` 页的 `region "受控浏览器登录态"`，预置 `小红书`、`Bilibili`、`知乎`、`GitHub` 四个站点，支持添加自定义站点、`"打开窗口扫码登录"`、`"我已完成登录"`、`"清除站点 Cookie"` 与 `"移除站点"`。
- 主对话输入与统一添加文件: `searchbox "搜索记录"`、持久多轮生效的 `checkbox "临时交流（禁止写入记忆）"`、`textbox "输入消息"` 与统一文件入口 `getByLabel('添加文件')`。上传文档挂载 `region "本条消息的文档"` 并通过磁盘指针交由 `file_read` 按需分页读取；上传音视频挂载 `region "本条消息的附件"`；上传、粘贴或拖放图片挂载 `region "本条消息的图片"`。已完成轮次支持原地 `button "重新生成"`、原地 `button "编辑提问"`（`"编辑提问内容"` 与 `"发送修改"`）以及划词浮出的 `button "引用所选内容"`。模型按自然语言调用 `search_history` 后在回答下方渲染 `region "历史回答"` 证据卡片与 `button "定位原消息"`。
- 委托与产物: 自然语言调用 `create_delegation` 直接生效，无 `$0` 草稿确认门槛。卡片支持 `"立即执行"`、`"暂停"`、`"恢复"`、`"修改"`、`"设置持续运行计划"` 与 `"删除委托"`。无变化巡检回复 `NO_REPLY` 时更新 `巡检健康状态` 为 `"检查正常，暂无新变化（已静默检查 N 次）"`，不写入对话轮次或未读通知。点击 `"打开产物 <标题>"` 在右侧打开非模态分栏 `complementary "产物预览"`，主对话输入框保持可见可用，分栏内含 `navigation "目录"`、`region "产物追问与修订"`（`"追问"` 与 `"修订生成新版"`）、`group "产物版本"`、`"下载"` 与 `"关闭产物预览"`。删除委托后产物仍保留在 `region "产物库"`。
- 资料与双层记忆: 位于 `资料与记忆` 页。新建资料默认勾选 `"允许已授权模型处理"`，超 512 KiB 正文触发 `alert` `"资料正文过长，请分段保存"`。记忆分为 `region "核心画像"` 与 `region "情景与外部线索"` 两层，情景记忆支持 `button "提升为核心画像"`；单条记忆支持内联 `"编辑"`、`"纠正"`、`"遗忘"`（底部弹出 8 秒 `status "操作提示"` 含 `"撤销"`）以及只删当前记录的 `button "删除此条"`。主对话内提供无核心画像时的 `region "了解你"` 三问引导卡片，以及回答下方的 `group "这一轮的记忆"`。

特性映射索引见 [`features/README.md`](features/README.md)。

## 随机截图视觉与识字回退核验

`chat-and-history` 在 macOS 上调用 `scripts/image-chat.mjs`，用真实 Chromium Canvas 合成带随机六位会议编号的 PNG、JPEG、WebP 图片，覆盖文件选择上传、剪贴板粘贴、工作区拖放、移除重选与同图重传，跨 `1280`、`768`、`390`、`360`、`320` 宽度发送 6 轮默认视觉消息。本地替身解码请求中的 `image_url` 数据并调用本机 `apps/server/dist/image-input text` 核实画面编号，同时校验 `body.tools` 非空、图片文件名未泄露到模型请求以及消息气泡内缩略图 `img.turn-image-thumb` 正常加载。

随后脚本临时将模型切到 `ocr-fallback-model`，验证纯文本模型对 `image_url` 返回 HTTP 400 时，Aide 在同一轮自动降级执行本机 Vision 识字并以 `图片识别文字` 完成重试回答，结束后恢复 `verify-model-b`。可通过环境变量 `AIDE_VERIFY_IMAGE_SEED=整数`（1 至 2147483647）固定随机种子复现样本，结果保存在 `image-chat.json`。

最后脚本生成一张 1440 × 980、含 28 行三列数据的清单截图，核验 `390` 与深色 `320 × 568` 窄屏下的预览与输入框不被遮挡；首轮提问读取一行后重载页面，第二轮不重新附图直接追问另一行代号，验证多轮历史附图上下文持续可见；第三轮发送 `"这次不附清单"`，验证本轮未新附图片而历史附图仍保留在上下文中，结果写入 `image-rows.json`。

## Evidence

所有证据统一写入 `--evidence-dir`（默认 `/tmp/aide-verify-evidence-<run-id>`），独立于实例运行目录，必须在 `cleanup` 后完整保留:

- `<feature>.png`: 包含工作台导航与操作结果状态的真实浏览器截图。
- `<feature>.proof.json`: 记录触发动作、关键反馈元素在当前视口内的 `boundingBox` 坐标断言、横向溢出像素差、`pageErrors: 0`、`secretsInLogs: false`，以及重载页面、查询私有接口或校验 `0600` 密钥文件权限的第二视角复查结果。
- 资料与记忆旅程若在点击 `"这一轮的记忆"` 摘要时失败，自动写出 `citation-failure.json` 与 `citation-failure.png` 供诊断，并照常报错终止验收。

证明标准:
1. 必须走真实网页交互路径，禁止绕过网页直接改 SQLite 冒充界面操作成功。
2. 关键保存与错误反馈不仅要在 DOM 中存在，其 `boundingBox` 必须落在当前浏览器视口高度内（`0 <= y` 且 `y + height <= viewport.height`）。
3. 涉及密钥的操作必须同时检查输入框已清空、文件权限为 `0600`、页面与服务日志均未回显密钥。

## Cleanup

按 `instance.json` 登记的精确 PID 终止本次创建的 Aide 服务进程与替身进程，并删除临时 `AIDE_HOME` 与源码夹具目录，绝不按进程名粗暴终止，也绝不删除 `evidenceDir`:

```sh
./.agents/skills/verify-aide/scripts/control-aide.mjs cleanup --run-id verify-01
```

清理完成后复查 `ls -la /tmp/aide-proof-verify-01`，确认截图与 `.proof.json` 证据完整保留。

## Helpers

- `./.agents/skills/verify-aide/scripts/control-aide.mjs`: 可执行生命周期与浏览器驱动脚本，提供 `launch`、`doctor`、`drive`、`tour`、`cleanup` 五个子命令，内嵌 `MOCK_SERVER_SOURCE` 本地替身。
- `./.agents/skills/verify-aide/scripts/image-chat.mjs`: 被 `chat-and-history` 导入的多模态视觉、HTTP 400 自动识字回退与多轮清单核验模块。
- `./.agents/skills/verify-aide/scripts/layout-audit.mjs`: 被 `continuous-and-responsive` 导入的 16 视口四主视图零溢出巡检模块。
- `./.agents/skills/verify-aide/scripts/timeline-scale.mjs`: 独立运行的长对话渲染与分页性能测量脚本。
