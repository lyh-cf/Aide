# Aide verification map

本目录维护 Aide 面向真实用户的产品功能验收映射。驱动前先阅读本索引，再按各特性文件执行操作与证据采集。

## Baseline preconditions

- 使用 `./.agents/skills/verify-aide/scripts/control-aide.mjs launch --run-id <id> --evidence-dir <dir>` 在独立 `AIDE_HOME` 与 `PORT=0` 上启动刚构建好的服务。
- 运行 `control-aide.mjs doctor --run-id <id>`，确认监听地址、独立数据目录与构建产物有效。
- 严禁连接或修改用户默认 `~/.aide` 目录与 `127.0.0.1:3765` 常驻实例。

## Driving conventions

- 优先使用 ARIA role 与用户可见标签（`getByLabel`、`getByRole`），不依赖脆弱的 DOM 层级索引。
- 每次表单提交后必须验证**视口内即时反馈**（反馈元素位于当前视口内，而非滚出屏幕底部）以及**刷新或跨视图后的持久状态**。
- 每次运行同时监听 `pageerror` 与横向滚动宽度（`documentElement.scrollWidth - innerWidth <= 1`）。
- 清理阶段只回收子进程与 `AIDE_HOME` 临时目录，保留 `--evidence-dir` 下的全部截图与 JSON 证据。

## Proof and skip reporting

- 每个特性输出 `<feature>.png` 与 `<feature>.proof.json`。
- 状态变更除了检查当前界面提示，还须通过页面重载、切换主导航或磁盘摘要校验做第二视角复核。
- 若某路径因前置条件缺失无法到达（如未提供真实供应商计费密钥），明确标记 `verified-unreachable` 及缺失前置条件，不得用模拟结果冒充真实供应商表现。

## Feature entry contract

每份特性文件以 H1 标题和一段用户视角行为摘要开头，随后依次包含四个固定 H2 小节：

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with control-aide.mjs`
4. `Gotchas`

## Features

- [Account and model service](./account-and-model.md) 覆盖首次建号、空白密码拦截、助手资料就近反馈保存、网页端模型服务地址配置/预设/密钥复用与跨地址隔离、登出与重登。
- [Chat and temporal history](./chat-and-history.md) 覆盖未连接引导横幅、欢迎示例、快捷键换行与发送、Markdown 渲染、新话题与记录搜索、临时交流、决定记录与历史跨时间提问。
- [Delegation and source research](./delegation-and-research.md) 覆盖自然语言提炼约定、草稿保存与确认、只读资料快照授权、后台源码研究、报告验收阅读、引用核验、下载与选区追问/返工。
- [Personal materials and scoped memory](./materials-and-memory.md) 覆盖本地文本导入与粘贴创建个人资料、表单清空、版本演进与撤权、动态/固定引用，以及按范围条件展示与管理的个人记忆。
- [Continuous tracking and responsive themes](./continuous-and-responsive.md) 覆盖持续运行计划、观察来源、岗位匹配单项反馈、报告影响追踪与顶栏通知续研、开发诊断脱敏、手动深浅主题与 390px 移动视口零溢出。
