# Personal materials and scoped memory

用户可在「设置」中通过本地文本文件导入或手动粘贴管理不可变的个人资料版本、撤权指定版本并关联到委托；同时管理具有明确原话依据和作用范围（长期／委托／交流）的个人记忆，纠正、遗忘或按范围彻底删除。

## Sub-features

- `material-import-and-reset` 通过「导入本地文本」自动回填名称、来源与内容，点击「保存个人资料」后视口内展示成功反馈并清空表单。
- `material-version-and-revoke` 在资料卡片中「更新为新版本」生成 `v2` 且保留 `v1`，「撤权此版本」立即生效；「引用方式」仅在「锁定历史版本」时展示固定版本选择框。
- `memory-conditional-scope-and-reset` 默认隐藏内部 UUID 输入框，切换「作用范围」为委托或交流时动态展示可读下拉选择器；「请求记住」成功后自动清空表单。
- `memory-supersede-forget-delete` 支持「纠正」生成带历史有效期的新记录、「遗忘」写入抑制指纹，以及「彻底删除此范围」弹窗核验。

## How to get to it (user POV)

- 点击顶栏「设置」，由左侧「工作台设置」目录点击「个人资料版本」或「个人记忆管理」直达。

## Driving it with control-aide.mjs

Preconditions:

- 已登录进入「设置」视图。

- **导入与版本管理个人资料。** 使用「导入本地文本」载入脱敏简历 Markdown，勾选「允许已授权模型处理」并保存，验证表单自动清空与 `当前版本 v1` 卡片出现；展开「更新为新版本」创建 `v2` 并测试「撤权此版本」。
- **记忆范围交互与生命周期。** 验证默认不展示「委托 ID／交流 ID」，保存一条 `长期` 记忆并确认表单清空；执行「纠正」与「遗忘」，最后打开「彻底删除此范围」弹窗确认影响说明并完成范围清理。
- **执行命令。** `./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id <id> --feature materials-and-memory`

## Gotchas

- 模糊或缺乏范围标识的非长期偏好（如选择「自动判断」且输入一次临时拒绝）不会静默入库，系统会提示补充范围或确认。
- 最新资料版本撤权后，动态引用直接变为不可用，不会静默回退到旧版本。
