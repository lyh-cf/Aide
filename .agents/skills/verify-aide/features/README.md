# Aide verification map

本目录维护 Aide v2.0 面向真实用户的产品功能验收映射。驱动前先阅读本索引，再按各特性文件执行浏览器驱动与证据采集。

## Baseline preconditions

- 使用 `./.agents/skills/verify-aide/scripts/control-aide.mjs launch --run-id <id> --evidence-dir <dir>` 在独立 `AIDE_HOME` 与 `PORT=0` 上启动刚构建好的服务；模型服务、云端语义向量、免配置公开搜索、Tavily 搜索、Telegram 接口与巡检夹具均指向 `launch` 启动的本地替身进程，受控浏览器接管设为 `AIDE_BROWSER_HANDOFF_MODE=mock`。
- 运行 `control-aide.mjs doctor --run-id <id>`，确认服务进程与替身进程存活、构建产物齐全、独立 `aide.sqlite` 可读写且日志未泄露任何测试密钥。
- 严禁连接或修改用户默认 `~/.aide` 目录与 `127.0.0.1:3765` 常驻实例。

## Driving conventions

- 优先使用 ARIA role 与用户可见标签（`getByLabel`、`getByRole`），不依赖脆弱的 DOM 层级索引。
- 每次表单提交后必须验证视口内即时反馈（反馈元素 `boundingBox` 落在当前视口内）以及刷新、切换主导航或磁盘校验后的持久状态。
- 每次运行同时监听 `pageerror` 与横向滚动宽度（`documentElement.scrollWidth - innerWidth <= 1`；`layout-audit.mjs` 的 16 视口巡检要求横向溢出为 0）。
- 每份特性文件的 Driving 小节只记录脚本实际断言的步骤，脚本未覆盖的分支单列供按需人工核对。
- 清理阶段只回收本次实例的子进程与临时运行目录，保留 `--evidence-dir` 下的全部截图与 JSON 证据。

## Proof and skip reporting

- 每个特性输出 `<feature>.png` 与 `<feature>.proof.json`，`tour` 另输出 `tour/` 目录截图与 `tour.proof.json`。
- 状态变更除了核对当前界面提示，还须通过页面重载、切换主导航、查询私有接口或检查 `0600` 密钥文件权限做第二视角复核。
- 若某路径因宿主平台前置条件缺失无法到达（如非 macOS 环境缺少本机 Vision 识字工具），明确标记 `verified-unreachable` 及原因，不用固定假数据冒充通过。

## Feature entry contract

每份特性文件以 H1 标题和一段用户视角行为摘要开头，随后依次包含四个固定 H2 小节:

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with control-aide.mjs`
4. `Gotchas`

## Features

- [Account and model service](./account-and-model.md) 覆盖首次建号、空白密码拦截、侧栏助手身份与首次验证自动跳转主对话、模型列表筛选与密钥复用、换服务地址重填密钥、双向消息通道配对码与 Telegram 启停、默认免配置搜索与 Tavily 增强密钥、本机与云端语义向量切换、容器沙盒状态检测、受控浏览器登录态 mock 接管、登出与重登。
- [Chat and temporal history](./chat-and-history.md) 覆盖统一 `+ 添加` 文件入口、文档磁盘指针与 `file_read` 按需读取、视频附件下载与删除、多模态视觉附图与 HTTP 400 自动 Vision 识字回退、多轮附图历史可见性、Markdown 渲染、原地重新生成与编辑提问、划词引用、主对话跨时段日期分隔线、`+ 新话题` 物理隔离与重命名、持久多轮无痕模式、网页读取与工具预算上限、自然语言 `search_history` 历史证据定位，以及长时间线 `IntersectionObserver` 自动上翻分页与 96000 码元近期上下文预算。
- [Delegation and source research](./delegation-and-research.md) 覆盖自然语言即时建立后台委托、委托卡片暂停与恢复及修改删除、一键立即执行产出版本化产物、右侧非模态 `产物预览` 分栏目录跳转与追问修订、上翻阅读时的 `1 条新消息` 胶囊、周期交付「有用」「没用」评价、`你不在时` 委托进展简报、计划到期结束通知，以及删除委托后 `产物库` 持久保留产物。
- [Personal materials and scoped memory](./materials-and-memory.md) 覆盖 `资料与记忆` 页默认勾选允许模型处理的资料导入、512 KiB 正文上限、资料多版本切换与单版本撤权、主对话 `了解你` 三问引导卡片、回答下方 `这一轮的记忆` 引用与 `remember` 撤销恢复、`核心画像` 与 `情景与外部线索` 双层记忆、情景记忆提升为核心画像、有效期记忆、内联编辑与纠正、遗忘 8 秒撤销提示以及单条 `删除此条`。
- [Continuous tracking and responsive themes](./continuous-and-responsive.md) 覆盖站内通知免打扰设置、巡检委托持续运行计划、`NO_REPLY` 静默巡检健康状态与零打扰保证、有变化时交付简报产物与主动通知、非破坏性打开站内通知抽屉与查看结果跳转、外观三态循环、桌面侧边栏折叠与展开、`产物预览` 双宽度零溢出、设置页运行诊断无密钥泄露，以及四主视图 16 视口响应式巡检。
