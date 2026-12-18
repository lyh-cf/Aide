# Account and model service

用户初始化唯一本机账户，设置助手名称、头像、称呼与回答要求并在首屏就近看到保存反馈；不重启服务、不设环境变量，就能在网页上配置、切换与验证兼容 Chat Completions 的模型服务，并填写 Tavily 密钥开启联网搜索。

## Sub-features

- `auth-setup` 拒绝全空白密码建号，接受不少于 12 字符的密码建立唯一账户，建号后进入「设置」。
- `profile-save-in-viewport` 「助手名称」为空白时提示「请填写助手名称（不能只有空白字符）」；保存「助手名称」「头像」「如何称呼我」「回答要求」（最多 3000 字，对话与后台执行都遵守）后，「资料已保存」出现在当前视口内，顶栏显示「名称 · 称呼」。
- `model-base-custom` 预设按钮（OpenAI、DeepSeek、OpenRouter、SiliconFlow、Ollama 本地）填入「服务地址」；末尾的 `/chat/completions/` 保存时被去掉；非回环的明文 `http://` 被拒（「服务地址无效：…」）；「单次调用费用上界（美元）」默认 0.05，允许 0.001–100。
- `model-catalog` 「获取模型」列出服务商模型（之后按钮变为「刷新列表」），「筛选模型」过滤，「模型名称」下拉选择；选了未保存的模型时提示「尚未切换，仍在使用 X」。
- `model-key-isolation` 同一服务地址下留空「API 密钥」复用已存密钥；改「服务地址」会同时清空「模型名称」和密钥，必须重填新密钥。`model.secret` 权限 `0600`，响应与日志不回显密钥。
- `model-status` 设置页徽标为「尚未连接」「已验证 · 模型」或「最近一次调用失败 · 模型」并附原因；顶栏胶囊为「去配置模型」「模型：模型名」或「模型：失败类别」。失败只记在服务进程内存里：对话或后台执行失败时记下，下一次成功调用、成功的「验证并保存」或服务重启会清掉；超时不记录。
- `search-settings` 设置页「联网搜索」卡片：「Tavily 搜索密钥」+「保存搜索密钥」。服务端先用密钥发一次检索，通过后写入 `search.secret`（`0600`），徽标变为「已启用 · Tavily」，输入框清空；密钥被拒时提示「密钥无效，请检查后重试」。
- `auth-relogin` 「退出登录」后旧会话失效，错误密码提示「密码不正确」，正确密码重新进入。

## How to get to it (user POV)

- 首次打开服务根地址进入「建立私人空间」，建号后进入「设置」（地址栏 `#settings`）。
- 已登录时点主导航「设置」，再用左侧「设置目录」（连接模型、联网搜索、助手身份、个人资料、记忆、诊断）跳到对应卡片。
- 点顶栏模型胶囊会切到「设置」并滚到「模型服务」卡片，地址栏仍是 `#settings`。直接打开 `/#settings-model` 会进入「助手」，因为只有 `#settings` 与 `#delegations` 会被识别为视图。

## Driving it with control-aide.mjs

Preconditions:

- `doctor` 通过，且 `GET /api/session` 返回 `initialized: false`（`doctor` 的输出不含这个字段）。
- 替身模型服务位于 `instance.json` 的 `mockBaseA`（密钥 `verify-key-a`）与 `mockBaseB`（密钥 `verify-key-b`）；`launch` 把 `AIDE_SEARCH_BASE` 指向替身的 `/tavily`，只接受密钥 `verify-tavily-key`。

脚本依次执行：

- **建号。** 12 个空格 →「密码不能只有空白字符」在视口内；改用有效密码建号。
- **助手资料。** 名称填空格 →「请填写助手名称…」在视口内；填「知微」、头像 🌿、称呼「老罗」后保存，「资料已保存」在视口内。
- **模型服务。** 点「DeepSeek」核对地址为 `https://api.deepseek.com/v1`；填 `http://external.example.com/v1` →「服务地址无效」；填 `mockBaseA + '/chat/completions/'` 保存，核对地址被规范化、密钥框清空、「已验证 · model-a1」。
- **模型列表与复用密钥。** 「获取模型」→「筛选模型」输入 `a2` → 选 `model-a2`，留空密钥保存，「已验证 · model-a2」。
- **换服务地址。** 用 API 直接提交 `mockBaseB` + 空密钥，确认返回 400；在页面填 `verify-key-b` 保存，「配置已保存」在视口内。
- **联网搜索。** 填 `verify-tavily-wrong` →「密钥无效，请检查后重试」在视口内；填 `verify-tavily-key` →「已验证并保存，助手现在可以联网搜索」在视口内，徽标「已启用 · Tavily」，输入框清空，`search.secret` 为 `0600`。
- **退出与重登。** 错误密码 →「密码不正确」在视口内；正确密码登录后刷新，`model.secret` 为 `0600`。
- **执行命令。** `./.agents/skills/verify-aide/scripts/control-aide.mjs drive --run-id <id> --feature account-and-model`

脚本不覆盖、需要时手动核对：「回答要求」的保存与生效、顶栏「名称 · 称呼」、刷新后各字段是否与保存值相同（脚本只把值写进证据，不做比较）、`model-status` 的失败状态（要停掉替身再发一轮对话，会影响同一实例上的其他特性）。

## Gotchas

- 不能只用 `.isVisible()` 判断「资料已保存」，必须核对 `boundingBox` 落在当前视口内，避免提示被挤到长页面底部。
- 研究资料的外发授权按「服务地址 + 模型名称」记录接收方：换服务地址或只换模型名称，旧授权都不再匹配，需要为新接收方重新授权；切回原配置后旧授权重新生效。个人资料的「允许模型处理」不受影响。
- 在页面上清空密钥时，原生 `required` 会先拦下提交；只有输入空格才会看到「首次连接或切换服务地址时必须填写新的 API 密钥」。脚本因此用 API 验证空密钥被拒。
- 脚本选的头像 🌿 就是默认值，头像是否真的改变不在证据里。
