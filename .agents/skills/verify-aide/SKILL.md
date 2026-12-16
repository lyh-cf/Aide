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
4. 独立数据目录内 `aide.sqlite` 存在，且服务日志不包含任何密钥明文。

退出码 `0` 表示实例健康可驱动；非 `0` 时先清理并重新 `launch`。

## Drive

使用稳定 ARIA 角色、表单标签（`getByLabel` / `getByRole`）驱动真实页面，而非内部测试钩子：

```sh
# 驱动单个特性映射
./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id verify-01 --feature account-and-model

# 驱动全部五大用户旅程特性映射
./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id verify-01 --feature all
```

关键句柄约定：
- 顶栏主导航：`button` `"助手"`、`"我的委托"`、`"设置"`；外观切换：`button` `/^外观：/`；消息中心：`summary` `"站内通知"`。
- 设置中心：`"助手名称"`、`"头像"`、`"如何称呼我"`、`button "保存资料"`；模型服务：`"服务地址"`、`"模型名称"`、`"API 密钥"`、`button "验证并保存"` 及快捷预设按钮（`"OpenAI"`、`"DeepSeek"`、`"OpenRouter"`、`"SiliconFlow"`、`"Ollama 本地"`）。
- 助手工作台：`searchbox "搜索记录"`、`checkbox "启用历史提问"`、`textbox "输入消息"`（支持 `Enter` 发送、`Shift+Enter` 换行）、`checkbox "临时交流（禁止写入记忆）"`、`button "发送"`。

特性映射目录见 [`features/README.md`](features/README.md)。

## Evidence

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

- `./.agents/skills/verify-aide/scripts/control-aide.mjs`：可执行（`0755`）的实例生命周期与浏览器驱动工具，支持 `launch`、`doctor`、`drive`、`cleanup` 四个子命令。
