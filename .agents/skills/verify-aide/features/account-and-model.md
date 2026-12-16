# Account and model service

用户可以初始化唯一本机账户，修改助手名称、头像与称呼并获得首屏就近反馈，无需重启服务或设置环境变量即可在网页端配置、切换与验证兼容 Chat Completions 的模型服务地址。

## Sub-features

- `auth-setup` 拒绝全空白密码建号，接受不少于 12 字符的有效密码建立唯一账户。
- `profile-save-in-viewport` 校验空白助手名称，保存后在当前首屏视口内就近展示「资料已保存」且重载后保留。
- `model-base-custom` 在网页端通过预设或手动输入自定义 `服务地址`（自动规范化末尾 `/chat/completions/`），拦截非回环明文 `http://` 地址。
- `model-key-isolation` 同一服务地址下切换模型可留空复用本机密钥；切换服务地址时强制要求重填密钥且 `model.secret` 保持 `0600` 权限、日志与响应零回显。
- `auth-relogin` 退出登录后旧会话立即失效，错误密码被拒，正确密码恢复进入工作台。

## How to get to it (user POV)

- 首次打开服务根地址进入「建立私人空间」，创建账户后默认进入「设置」工作台。
- 已登录状态下点击顶栏主导航「设置」，或点击顶栏右侧模型状态胶囊直达 `#settings-model`。

## Driving it with control-aide.mjs

Preconditions:

- `control-aide.mjs doctor --run-id <id>` 通过，且当前实例尚未初始化账户（`initialized: false`）。
- 本地受控模型替身监听于 `instance.json` 记录的 `mockBaseA` 与 `mockBaseB`。

- **空白密码拦截与建号。** 输入 12 个空格点击「创建账户」，观察就近 `alert`「密码不能只有空白字符」；随后输入有效密码创建账户，进入「设置」页。
- **助手资料就近保存。** 清空「助手名称」为空格并点击「保存资料」，观察视口内错误提示；填入名称、选择头像、填写「如何称呼我」后点击「保存资料」，验证「资料已保存」提示框 `y + height <= viewport.height` 且顶栏胶囊同步更新。
- **模型服务地址网页配置与校验。** 点击预设「DeepSeek」核对地址填入，再输入非回环 `http://external.example.com/v1` 验证错误拦截；随后填入 `mockBaseA + '/chat/completions/'`、模型名与密钥点击「验证并保存」，确认地址规范化为 `mockBaseA`、状态变为「已验证 · …」且密钥输入框清空。
- **同地址复用与跨地址隔离。** 保持 `mockBaseA` 不变仅修改「模型名称」，留空密钥点击「验证并保存」确认成功复用；将「服务地址」改为 `mockBaseB` 时确认 `API 密钥` 变为必填且空密钥请求被拒，填入新密钥后验证通过。
- **登出重登与落盘核验。** 点击「退出登录」，验证错误密码提示「密码不正确」、正确密码重新登录，刷新后自定义 `服务地址` 与助手资料完整保留，`model.secret` 权限为 `0600`。
- **执行命令。** `./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id <id> --feature account-and-model`

## Gotchas

- 绝不能只用 DOM `.isVisible()` 判断「资料已保存」，必须同时校验 `boundingBox` 位于首屏视口内，避免提示被挤到长页面底部。
- 切换服务地址后，先前绑定到旧服务地址的研究资料外发授权会自动失效，需为新接收方重新授权。
