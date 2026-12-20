# Aide verification map

本目录维护 Aide 面向真实用户的产品功能验收映射。驱动前先阅读本索引，再按各特性文件执行操作与证据采集。

## Baseline preconditions

- 使用 `./.agents/skills/verify-aide/scripts/control-aide.mjs launch --run-id <id> --evidence-dir <dir>` 在独立 `AIDE_HOME` 与 `PORT=0` 上启动刚构建好的服务；模型服务、联网搜索与观察来源都指向 `launch` 启动的同一个本地替身进程。
- 运行 `control-aide.mjs doctor --run-id <id>`，确认监听地址、独立数据目录与构建产物有效。
- 严禁连接或修改用户默认 `~/.aide` 目录与 `127.0.0.1:3765` 常驻实例。

## Driving conventions

- 优先使用 ARIA role 与用户可见标签（`getByLabel`、`getByRole`），不依赖脆弱的 DOM 层级索引。
- 每次表单提交后必须验证**视口内即时反馈**（反馈元素位于当前视口内，而非滚出屏幕底部）以及**刷新或跨视图后的持久状态**。
- 每次运行同时监听 `pageerror` 与横向滚动宽度（`documentElement.scrollWidth - innerWidth <= 1`；`layout-audit.mjs` 的多视口巡检要求为 0）。
- 每份特性文件的 Driving 小节只写脚本实际断言的步骤，脚本不覆盖的部分单列为手动核对。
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

- [Account and model service](./account-and-model.md) 覆盖首次建号、内存会话与过期、空白密码拦截、助手资料与回答要求、模型服务地址与预设、单次调用费用上界、模型列表、未保存切换提示、密钥复用与换地址重填、保存失败提示、调用失败状态、联网搜索密钥、登出与重登。
- [Chat and temporal history](./chat-and-history.md) 覆盖截图上传与粘贴、随机像素文字提问、多列清单按行追问、图片发送方式和移除、本机视频附件、按需查看尺寸和时长、只引用文件信息、未连接横幅、欢迎示例、快捷键与字数上限、Markdown 渲染、复制与引用、停止与失败后的重试、建议记住、自动分话题、长时间线分页加载、服务端搜索与按编号定位、无痕交流、决定记录、历史跨时间提问与历史证据卡片，并指向对话页上其他特性的卡片。
- [Delegation and source research](./delegation-and-research.md) 覆盖研究草稿的两条来源、保存与确认、只读资料授权与原文查找、后台源码研究与验收、待决定与部分结果、报告阅读与引用核验、追问与返工、研究修订、后台委托卡片的修改与对话里的委托工具、交付通知与失败、后台交付的「有用」「没用」评价、回来简报、对话页状态胶囊、委托筛选、搜索与删除。
- [Personal materials and scoped memory](./materials-and-memory.md) 覆盖本地文本导入、资料版本、一键切换模型处理、撤权与资料引用，对话里还没有长期记忆时的「了解你」三问卡片、长期记忆的复查日期与到期后的「核对一条记忆」卡片，默认长期、可限定委托的个人记忆的来源、纠正、遗忘与按范围删除，以及模型的记忆与资料工具。
- [Continuous tracking and responsive themes](./continuous-and-responsive.md) 覆盖持续运行计划、观察来源及其地址限制、分页时保留旧对象和恢复完整覆盖、岗位匹配单项反馈、报告影响追踪与站内通知续研、各类通知与摘要合并、免打扰与待送达、开发诊断、外观切换与多视口零溢出。
