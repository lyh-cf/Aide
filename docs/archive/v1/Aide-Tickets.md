# Aide 首版开发索引

[产品规格](Aide-Spec.md) · [实验与交付要求](Aide-Spec-Sharpened.md) · [用户故事覆盖](#用户故事覆盖)

**已完成**　[01 建立可运行的独立 Aide 工程](../.scratch/aide-v1/issues/01-bootstrap-project.md)、[02 建立架构决策与工程证据体系](../.scratch/aide-v1/issues/02-decision-records.md)。[阶段 0 验收](experiments/00.md) · [决策索引](Decisions.md)。[03 SQLite 实验](experiments/03.md) 已完成。[04 E01-A](experiments/04.md) 已完成。[05 E01-B](experiments/05.md) 已完成。[06 公开来源](experiments/06.md) 已完成。[07 初始化助手](adr/007.md) 已完成。[08 长期对话](adr/008.md) 已完成。[09 委托约定](adr/009.md) 已完成。[10 资料授权](adr/010.md) 已完成。[11 后台研究](adr/011.md) 已完成。[12 进度与重连](adr/012.md) 已完成。[13 报告与完整性](adr/013.md) 已完成。[14 验收与缺口](adr/014.md) 已完成。[15 暂停、取消与删除](adr/015.md) 已完成。[16 执行中修订](adr/016.md) 已完成。[17 等待决策与续跑](adr/017.md) 已完成。[18 预算与有限重试](adr/018.md) 已完成。[19 恢复与撤权回归](adr/019.md) 已完成。[20 多委托并发](adr/020.md) 已完成。[21 上下文压缩](adr/021.md) 已完成。[22 报告返工与版本](adr/022.md) 已完成。[23 资料版本与引用](adr/023.md) 已完成。[24 个人记忆范围](adr/024.md) 已完成。[25 纠正、遗忘与临时交流](adr/025.md) 已完成。[26 E02 历史记忆检索](experiments/26.md) 已完成。[27 历史与引用对象](adr/027.md) 已完成。[28](adr/028.md) 至 [36](adr/036.md) 的持续观察、岗位匹配、追踪、通知、备份恢复与全场景验收均已完成；真实使用指标与未实测上游限制见 [ADR 036](adr/036.md)。

2026-12-16 追加全项目 empirical 模糊测试与设计加固：[ADR 037](adr/037.md)；同日完成产品形态重构、网页可配置模型服务地址、项目级验证技能 [verify-aide](../.agents/skills/verify-aide/SKILL.md) 五大旅程验收与 142 项对抗模糊测试：[ADR 038](adr/038.md)，以及对话首页与首次连接修订：[ADR 039](adr/039.md)、[ADR 040](adr/040.md)。2026-12-17 完成三大验收场景零环境变量开箱闭环、真实模型流式尾块兼容、报告原生 Markdown 渲染及胶囊工作台打磨：[ADR 041](adr/041.md)。同日接入对话工具调用与通用后台委托：[ADR 042](adr/042.md)；用真实 DeepSeek 与 Tavily 复现工具轮数用完即中断、长输出被截断，改为禁用工具收尾并控制上下文：[ADR 043](adr/043.md)；历史回忆与对话内修改委托改由模型调用工具，并修复通用委托修改后被当作研究执行：[ADR 044](adr/044.md)；后台委托支持暂停与恢复：[ADR 045](adr/045.md)；专用委托由模型起草草稿：[ADR 046](adr/046.md)；停止回答与后台执行期间主对话可用：[ADR 047](adr/047.md)；对话中记住与忘掉：[ADR 048](adr/048.md)；站内通知未读状态与查看结果：[ADR 049](adr/049.md)；后台委托用量记录：[ADR 050](adr/050.md)；后台委托卡片精简：[ADR 051](adr/051.md)；场景 B 用真实模型跑通（已发布包快照与预算收尾）：[ADR 052](adr/052.md)。同时授权 SDK 与应用两份源码时同名文件按资料名区分路径：[ADR 053](adr/053.md)。等待用户决定的研究不再被扫描自动重跑：[ADR 054](adr/054.md)。研究输出上限容下思考内容，截断时如实说明：[ADR 055](adr/055.md)。研究上下文阈值提高、只卸载最早的工具正文，真实报告引用可定位率从 0/23 到 105/108：[ADR 056](adr/056.md)。交付前核对引用并请模型修正一次，场景 B（SDK 与应用两份源码）真实研究首次完整通过验收：[ADR 057](adr/057.md)。研究完成后不再残留“已提交研究”：[ADR 058](adr/058.md)。从报告建立的影响追踪默认每天 09:00 自动检查来源：[ADR 059](adr/059.md)。确认时只有研究计划才创建研究 Run：[ADR 060](adr/060.md)；为岗位场景写的专用规则已撤回，后续只打磨通用委托能力：[ADR 063](adr/063.md)。周期委托每次执行都带上上次交付，第二次执行不再从头重报：[ADR 064](adr/064.md)。后台执行的系统提示只介绍实际给出的工具：[ADR 065](adr/065.md)。周期委托没有新内容时只写入时间线、不发通知：[ADR 066](adr/066.md)。后台执行读取用户的长期记忆与本委托的记忆：[ADR 067](adr/067.md)。设置中新增“回答要求”，与记忆分开存放：[ADR 068](adr/068.md)。对话中明确要求记住时由模型给出作用范围，不再反问用户：[ADR 069](adr/069.md)。对话中更正记忆时取代旧记忆、保留历史：[ADR 070](adr/070.md)。个人记忆卡片显示易读的来源与更正关系，可跳回来源对话：[ADR 071](adr/071.md)。系统提示中的记忆带记下的日期：[ADR 072](adr/072.md)。对话中顺带提到的长期事实在回答下方建议记住，由用户确认：[ADR 073](adr/073.md)。建立后台委托需要用户要求或同意，顺带说起的事先提议：[ADR 074](adr/074.md)。建议记住的内容可以先修改再记住：[ADR 075](adr/075.md)。忘记或更正过的事，之后重新明确说出时可以再记住：[ADR 076](adr/076.md)。后台委托卡片显示执行规律与最近一次结果：[ADR 077](adr/077.md)。回来简报按委托类型说明依据，委托列表不再念出 id 与英文状态：[ADR 078](adr/078.md)。一轮用了很多次工具时，答完后收成一行摘要：[ADR 079](adr/079.md)。免打扰期间的通知写明何时送达，可以现在就看：[ADR 080](adr/080.md)。服务发出的请求遵守 HTTP(S)_PROXY 与 NO_PROXY：[ADR 081](adr/081.md)。首屏示例改成通用能力，不再展示内部验收场景：[ADR 082](adr/082.md)。用户指定了时刻的提醒在免打扰时段也按时送达：[ADR 083](adr/083.md)。设置里添加记忆只需填一句话，默认长期：[ADR 084](adr/084.md)。设置里的记忆列表先显示生效中的，已取代和已遗忘的折叠进历史：[ADR 085](adr/085.md)。后台委托卡片的执行指令保留换行，过长时默认折叠：[ADR 086](adr/086.md)。模型服务出错时，对话写明原因并可直接打开模型设置：[ADR 087](adr/087.md)。顶部模型标签和设置页反映最近一次模型调用是否成功：[ADR 088](adr/088.md)。每轮回答可以一键复制原文：[ADR 089](adr/089.md)。搜索对话最近的在前、显示时间，定位到匹配的那句并高亮：[ADR 090](adr/090.md)。资料没有允许模型处理时，助手知道存了几份并说清去哪里改：[ADR 091](adr/091.md)。资料卡片上一键允许或停止模型处理，不用重新粘贴正文：[ADR 092](adr/092.md)。在对话里同意之前的记忆建议时按建议原话写入并更新卡片：[ADR 093](adr/093.md)。在「我的委托」里修改后台委托只显示能改的三项，保存后立即生效：[ADR 094](adr/094.md)。执行过的后台委托可以删除，执行记录一并清理：[ADR 095](adr/095.md)。历史回答把原消息放进单独的引用块，结论不再被原文的代码块吞掉：[ADR 096](adr/096.md)。用户发来能独立成立的一句话时按字面回答，改委托、记忆前要意思明确：[ADR 097](adr/097.md)。模型调用接入 Langfuse 追踪，默认只发元数据：[ADR 098](adr/098.md)。执行中暂停又在旧请求返回前恢复时，后台委托的结果不再丢失：[ADR 099](adr/099.md)。还没有长期记忆时，对话里用三个问题了解用户（真实模型待验证）：[ADR 100](adr/100.md)。回答下方写明用到了哪几条记忆，可以当场更正或忘掉：[ADR 101](adr/101.md)。周期委托的交付下方可以说“有用”或“没用”并补一句说明，下一次执行会参考（真实模型只做到条数，逐条字数未达预定条件，待定）：[ADR 102](adr/102.md)。页面开着时，周期委托的每一次交付都会自己出现在时间线里：[ADR 103](adr/103.md)。回到对话页时，顶部简报列出离开期间每一项还没看过的交付，可以直接跳到那一轮，看过就收起：[ADR 104](adr/104.md)。只在一段时间内成立的长期记忆带复查时间，到期后仍交给模型并标明可能已过时，对话页一次问一条是否仍然成立：[ADR 105](adr/105.md)。已取消、已完成的研究委托不再显示观察、岗位与追踪面板，也不再检查来源；记忆来源写“你手动添加”：[ADR 106](adr/106.md)。对话页顶部的状态胶囊和回来简报数同一批新结果：[ADR 107](adr/107.md)。「了解你」答完后，按“最近最关心的事”提议一项后台委托，用户同意后才建立：[ADR 108](adr/108.md)。周期委托可以带结束时间，有日期的事过后自动停止：[ADR 109](adr/109.md)。后台委托到了结束时间时通知用户一次：[ADR 110](adr/110.md)。界面打磨：并排输入框对齐、资料引用按委托名称列出、操作提示自动消失：[ADR 111](adr/111.md)。到了结束时间的后台委托在列表、卡片和模型看到的委托列表里都写「已结束」：[ADR 112](adr/112.md)。深色模式下多行输入框改为深色底、通知抽屉标题改为「最近通知」、verify-aide 增加逐页截图：[ADR 113](adr/113.md)。报告版本按选择显示，最新一版默认选中；verify-aide 截图滚动到下方：[ADR 114](adr/114.md)。长对话里打字不再逐轮重新解析 Markdown：[ADR 115](adr/115.md)。对话里每轮旁边的时间改为 24 小时制：[ADR 116](adr/116.md)。顶栏和标签页用用户给助手起的名字：[ADR 117](adr/117.md)。回查历史的回答时间写到分钟，对比时写“当时的原话”：[ADR 118](adr/118.md)。第二份研究报告的通知写明版本，通知里的「查看结果」改为浅色：[ADR 119](adr/119.md)。「我的委托」里「查看原消息」放进它所属的卡片：[ADR 120](adr/120.md)。隔了 6 小时以上再开口时自动开始新话题，去掉「新话题」按钮，查历史可以按日期：[ADR 121](adr/121.md)。去掉一直显示的「持续在线」「服务在线」，点一轮对话不再出现黑色描边：[ADR 122](adr/122.md)。回答下方的操作改为浅色小按钮，更早的几轮鼠标移上去才出现：[ADR 123](adr/123.md)。选中回答里的一段文字，可以只引用这一段来追问：[ADR 124](adr/124.md)。设置里的联网搜索写清楚开没开、最近一次搜得怎样，可以停用：[ADR 125](adr/125.md)。历史证据与引用对象用中文类别，报告影响追踪默认追踪最新一版：[ADR 126](adr/126.md)。记忆捕获评测放进仓库（`npm run eval:memory-capture`），基线召回 14/14、误建议 0/14，提示不改：[ADR 127](adr/127.md)。对话行为评测放进仓库（`npm run eval:conversation`），隔夜「1+2」「1+4」先答字面合并 10/15、改动委托 0/15，接着昨天的事 12/12 接上：[ADR 128](adr/128.md)。往上翻看时后台交付不把页面拉走，底部提示「N 条新消息」，离开底部时有「回到最新」：[ADR 129](adr/129.md)。后台交付篇幅评测放进仓库（`npm run eval:delivery`，合成新闻替身），三版默认篇幅提示都没过事先写定的条件，提示不改：[ADR 130](adr/130.md)。每条回答下方的记忆分用到、新增、删除，忘掉只是归档，可以撤销和恢复：[ADR 131](adr/131.md)。设置里遗忘后底部提示可以撤销，记忆历史里已遗忘的可以恢复、已取代的可以改回：[ADR 132](adr/132.md)。最新 `npm run verify` 通过 212 项 Vitest、89 项 Chromium 与依赖检查（88 个模块、280 条依赖，0 违规）；形式验证与真实模型终检记录见 [ADR 037](adr/037.md)、[ADR 041](adr/041.md) 与 [验收记录](validation.md)。

ready-for-agent 表示描述已就绪。开始前检查所有直接前置票均已完成。阶段用于排序，跨阶段验收仍需核对该阶段全部交付。完成时勾选验收项，附复跑记录并更新票内状态。

## 阶段 0 · 工程与决策基线

| Ticket | 直接前置 | 用户故事 |
|---|---|---|
| [01 建立可运行的独立 Aide 工程](../.scratch/aide-v1/issues/01-bootstrap-project.md) | 无 | 工程基线 |
| [02 建立架构决策与工程证据体系](../.scratch/aide-v1/issues/02-decision-records.md) | 无 | 工程基线 |

## 阶段 1 · 技术风险验证

| Ticket | 直接前置 | 用户故事 |
|---|---|---|
| [03 验证 SQLite 事务与数据访问方案](../.scratch/aide-v1/issues/03-sqlite-experiment.md) | 01、02 | 工程基线 |
| [04 E01-A · 验证 Pi Agent 的执行与恢复能力](../.scratch/aide-v1/issues/04-pi-runtime-experiment.md) | 01、02 | 工程基线 |
| [05 E01-B · 验证执行权、幂等与成果提交](../.scratch/aide-v1/issues/05-execution-recovery.md) | 03、04 | 工程基线 |
| [06 验证真实外部信息来源](../.scratch/aide-v1/issues/06-source-coverage.md) | 01、02 | 5、30 |

## 阶段 2 · 异步源码研究

2026-12-20 票 08、18、23 密集清单按位置分行，在窄屏预览中查看末行，刷新后再次附图追问。核对小字、错配和资源开销。[ADR 164 与复跑](adr/164.md)

2026-12-20 票 08、18、23、35 上传或粘贴截图后直接提问，macOS 本机识字或显式发送缩放图片，核对随机像素文字和重试边界。[ADR 163 与复跑](adr/163.md)

2026-12-20 票 08 补验首屏请求迟于消息受理的场景，核对新回答与记忆引用。[ADR 161 与复跑](adr/161.md)

2026-12-20 票 08、18、21、27 为普通对话和重试增加近期历史文本上限，核对首尾、原文查找和授权范围。[ADR 160 与复跑](adr/160.md)

| Ticket | 直接前置 | 用户故事 |
|---|---|---|
| [07 初始化个人助手与模型服务](../.scratch/aide-v1/issues/07-assistant-setup.md) | 03 | 1、2、40 |
| [08 与私人助手进行长期对话](../.scratch/aide-v1/issues/08-conversation.md) | 07、04 | 3、8 |
| [09 从自然语言建立委托约定](../.scratch/aide-v1/issues/09-agreement.md) | 08 | 4、5、6、7、9 |
| [10 授权并只读访问研究资料](../.scratch/aide-v1/issues/10-resource-access.md) | 07 | 39、40、41 |
| [11 在后台执行一项源码研究](../.scratch/aide-v1/issues/11-background-research.md) | 05、09、10 | 10、12、18、41 |
| [12 查看真实进度与重新连接](../.scratch/aide-v1/issues/12-progress.md) | 11 | 10、13、43 |
| [13 交付可核验的 Markdown 研究报告](../.scratch/aide-v1/issues/13-report.md) | 11 | 19、20、22 |
| [14 验收报告并识别不完整交付](../.scratch/aide-v1/issues/14-report-acceptance.md) | 12、13 | 16、19、20、21 |

## 阶段 3 · 可靠执行与用户控制

2026-12-20 票 08、18、21 按实际模型请求验证多轮工具正文和占位总量，离线核对多语言 JSON 分词与整包估算误差。[ADR 162 与复跑](adr/162.md)

2026-12-20 票 15、18、19、20 的离线实验对照宿主监督中断后，容器内限时退出、引擎自动删除与本地登记恢复的职责。[ADR 159 与复跑](adr/159.md)

2026-12-20 票 15、19、20 的离线恢复实验验证监督进程中断、容器归属、并发接管和超时回收。[ADR 158 与复跑](adr/158.md)

2026-12-20 票 15、18、20、23 在离线容器内执行合成文件摘要任务，核对只读输入、临时空间、网络、CPU 限流和取消后的回收范围。[ADR 157 与复跑](adr/157.md)

2026-12-20 票 15、18、20、23 的离线抽帧实验核对时间采样、输出与像素上限、子进程峰值和首帧后取消回收。[ADR 156 与复跑](adr/156.md)

2026-12-20 票 06、18、20 增加联网搜索响应上限、工具摘要预算、连接取消和最近诊断回归。[ADR 142 与复跑](adr/142.md)

2026-12-20 票 18、20 的独立浏览器进程实验核对失去响应后的回收、任务接续和进程组 RSS 快照。[ADR 141 与复跑](adr/141.md)

2026-12-20 票 06、18、20 的离线浏览器实验验证动态证据、同源任务隔离、并发和取消清理。正式服务未接入浏览器。[ADR 140 与复跑](adr/140.md)

2026-12-20 票 06、18、20 核对公开网页的截断、续读和停止行为，含两个并行委托的取消隔离。[ADR 139 与复跑](adr/139.md)

2026-12-20 票 21 复核了源码研究的压缩预算。进度与占位文字计入总长，不能缩短时保留原文。[ADR 133 与浏览器复跑](adr/133.md)

| Ticket | 直接前置 | 用户故事 |
|---|---|---|
| [15 暂停、恢复、取消与删除委托](../.scratch/aide-v1/issues/15-control.md) | 12、13 | 9、15、34 |
| [16 在执行过程中修改委托约定](../.scratch/aide-v1/issues/16-revisions.md) | 12、09 | 6、9、14 |
| [17 等待用户决策并跨重启接续](../.scratch/aide-v1/issues/17-waiting-input.md) | 12、16 | 16、17、21 |
| [18 管理预算、重试与无进展执行](../.scratch/aide-v1/issues/18-budgets.md) | 11、12 | 5、18、43 |
| [19 验证运行时撤权与故障恢复](../.scratch/aide-v1/issues/19-recovery-regression.md) | 14、15、16、17、18 | 10、14、15、17、18、39、40 |
| [20 支持多项委托独立执行](../.scratch/aide-v1/issues/20-concurrency.md) | 12、18 | 11、13 |
| [21 E04 · 验证并实现长任务上下文压缩](../.scratch/aide-v1/issues/21-context-compaction.md) | 14、16、18 | 12、14、20、43 |
| [22 对报告进行追问、返工与版本对照](../.scratch/aide-v1/issues/22-report-rework.md) | 14、16 | 7、14、23 |

## 阶段 4 · 个人记忆与历史

2026-12-20 票 08、18、23 在本机查看视频轨尺寸和容器时长，按块跳过视频数据并核对读取上限。[ADR 155 与复跑](adr/155.md)

2026-12-20 票 08、18、23 本机按需查看图片头尺寸，区分上传声明，测量前缀读取量并检查引用范围。[ADR 154 与复跑](adr/154.md)

2026-12-20 票 08、26、27 对照自动查找、仅同主题、明确引用和无结果，保留原文与决定归属。[ADR 153 与复跑](adr/153.md)

2026-12-20 票 24 至 27 用离线中文句向量对照关键词、相似度门槛和未命中补查，验证作用域与删除重建。保留现有检索。[ADR 152 与复跑](adr/152.md)

2026-12-20 票 20、23 至 27 核对模型历史工具和本地查阅权限，比较 27000 轮下的检索内存、延迟和证据选择。[ADR 151、原始数据与复跑](adr/151.md)

2026-12-20 票 08、12、27 对话正文分页获取，服务端搜索全部问答，按编号定位旧消息，设置只读取记忆来源时间。[ADR 150、传输对照和复跑](adr/150.md)

2026-12-20 票 08、12、27 对话页分段展开历史，核对滚动位置、跨段搜索、后台交付和引用定位。[ADR 149 与复跑](adr/149.md)

2026-12-20 票 08、18、27、35 按目标轮次读取近期对话，版本 42 增加话题时间和窗口索引。[ADR 148、长历史对照与复跑](adr/148.md)

2026-12-20 票 24、25、35 补充个人记忆有效截止、复查与旧版迁移。[ADR 138 与复跑](adr/138.md)

2026-12-20 票 24、25、26 增加对话和后台执行的记忆列表预算，核对过期与复查规则，保留字面匹配失效的样本。[ADR 137 与复跑](adr/137.md)

2026-12-20 票 08、23、35 增加独立的本机附件。对话手动引用文件信息，原件分块写入并计入备份。[ADR 135 与复跑](adr/135.md)

2026-12-20 票 23 补充个人资料的网页正文校验与服务端请求上限。[ADR 134 与复跑](adr/134.md)

| Ticket | 直接前置 | 用户故事 |
|---|---|---|
| [23 管理个人资料与版本引用](../.scratch/aide-v1/issues/23-resource-versions.md) | 10、16 | 24、25、39、40、41 |
| [24 建立具有作用范围和时间语义的个人记忆](../.scratch/aide-v1/issues/24-memory-scope.md) | 08、09 | 26、35、36 |
| [25 纠正、遗忘与临时交流](../.scratch/aide-v1/issues/25-forgetting.md) | 23、24 | 35、36、37、39 |
| [26 E02 · 验证中文历史记忆检索](../.scratch/aide-v1/issues/26-retrieval-experiment.md) | 25 | 8、36、38、39 |
| [27 在对话中准确找回历史与引用对象](../.scratch/aide-v1/issues/27-historical-references.md) | 22、26 | 7、8、9、25、38 |

## 阶段 5 · 持续性委托

2026-12-20 票 15、20、28、29、30、34 核对批次间暂停、取消和条件变更，比较积压追踪期间的前台请求响应。[ADR 147 和复跑](adr/147.md)

2026-12-20 票 18、29 至 34 核对观察变化积压后的分批提交、重开补做、通知顺序和岗位来源隔离。[ADR 146 与复跑](adr/146.md)

2026-12-20 票 18、29、30、32、35 按需读取观察历史，分批核对缺失。版本 41 增加活跃与暂缺对象的部分索引。[ADR 145、迁移和内存对照](adr/145.md)

2026-12-20 票 06、18、29、30 限制单次观察响应和原始条数。超限时保留基准，继续检查其他来源。[ADR 144、内存对照与复跑](adr/144.md)

2026-12-20 票 06、29、30 补验分页、条目损坏、总数冲突和独立退避，检查来源卡片的部分覆盖说明及恢复。[ADR 143 与复跑](adr/143.md)

| Ticket | 直接前置 | 用户故事 |
|---|---|---|
| [28 创建能够持续运行的委托](../.scratch/aide-v1/issues/28-scheduling.md) | 15、18、19 | 4、5、6、15、29、34 |
| [29 观察真实来源并识别内容变化](../.scratch/aide-v1/issues/29-observations.md) | 06、28 | 29、30、32 |
| [30 在来源异常和服务中断后恢复观察](../.scratch/aide-v1/issues/30-observation-recovery.md) | 29 | 16、30、31、34 |
| [31 提供低打扰的站内通知](../.scratch/aide-v1/issues/31-notifications.md) | 29 | 16、32、33 |
| [32 根据个人简历持续筛选招聘岗位](../.scratch/aide-v1/issues/32-job-matching.md) | 23、29、31 | 24、25、29、32、40 |
| [33 E03-A · 根据反馈重新评估岗位](../.scratch/aide-v1/issues/33-job-replay.md) | 25、30、32 | 25、26、27、30、31、32、35 |
| [34 E03-C · 从研究报告建立技术追踪闭环](../.scratch/aide-v1/issues/34-research-tracking.md) | 22、27、30、31 | 4、7、28、29、32、38 |

## 阶段 6 · 长期使用与验收

2026-12-20 票 23、35 增加上传进程异常退出恢复、上传中备份和服务内存测量。[ADR 136 与复跑](adr/136.md)

| Ticket | 直接前置 | 用户故事 |
|---|---|---|
| [35 验证备份恢复与运行诊断](../.scratch/aide-v1/issues/35-backup-diagnostics.md) | 19、25、30 | 36、39、42、43 |
| [36 完成真实使用验收与面试证据整理](../.scratch/aide-v1/issues/36-product-validation.md) | 20、21、33、34、35 | 跨场景验收 |

## 用户故事覆盖

| 用户故事 | 关联 Ticket |
|---|---|
| 1. 作为自托管用户，我希望初始化个人账户并验证自己的模型服务，以便不必先配置所有资料就能开始工作。 | [07](../.scratch/aide-v1/issues/07-assistant-setup.md) |
| 2. 作为用户，我希望设置助手名称、头像和对我的称呼，以便长期面对同一位助手。 | [07](../.scratch/aide-v1/issues/07-assistant-setup.md) |
| 3. 作为用户，我希望直接提出普通问题，以便无需为一次问答建立委托。 | [08](../.scratch/aide-v1/issues/08-conversation.md) |
| 4. 作为用户，我希望通过“以后帮我关注它”把对话转成委托，以便沿用已经说清的背景。 | [09](../.scratch/aide-v1/issues/09-agreement.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) |
| 5. 作为用户，我希望助手讲清能覆盖的来源、成本与限制，以便决定是否启动高成本或长期工作。 | [06](../.scratch/aide-v1/issues/06-source-coverage.md)、[09](../.scratch/aide-v1/issues/09-agreement.md)、[18](../.scratch/aide-v1/issues/18-budgets.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md) |
| 6. 作为用户，我希望查看和修改目标、约束、预算、交付物及终止条件，以便双方对完成标准有共同理解。 | [09](../.scratch/aide-v1/issues/09-agreement.md)、[16](../.scratch/aide-v1/issues/16-revisions.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md) |
| 7. 作为用户，我希望引用一条消息、一项委托或一份报告，以便多项工作并行时仍能准确指代。 | [09](../.scratch/aide-v1/issues/09-agreement.md)、[22](../.scratch/aide-v1/issues/22-report-rework.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) |
| 8. 作为用户，我希望开始新话题并搜索旧记录，以便切换关注点时保留既有工作。 | [08](../.scratch/aide-v1/issues/08-conversation.md)、[26](../.scratch/aide-v1/issues/26-retrieval-experiment.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md) |
| 9. 作为用户，我希望在重要操作指向不明时得到确认，以免误停、误删或误改其他工作。 | [09](../.scratch/aide-v1/issues/09-agreement.md)、[15](../.scratch/aide-v1/issues/15-control.md)、[16](../.scratch/aide-v1/issues/16-revisions.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md) |
| 10. 作为用户，我希望关闭网页后工作仍能推进，以便睡前交代、次日验收。 | [11](../.scratch/aide-v1/issues/11-background-research.md)、[12](../.scratch/aide-v1/issues/12-progress.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md) |
| 11. 作为用户，我希望多项委托能独立推进且主对话始终可用，以便研究期间继续提问。 | [20](../.scratch/aide-v1/issues/20-concurrency.md) |
| 12. 作为研究者，我希望助手根据中间发现调整研究路径，以便不必预先写出每一步。 | [11](../.scratch/aide-v1/issues/11-background-research.md)、[21](../.scratch/aide-v1/issues/21-context-compaction.md) |
| 13. 作为研究者，我希望看到已完成事项、当前工作和关键发现，以便快速判断进度是否可信。 | [12](../.scratch/aide-v1/issues/12-progress.md)、[20](../.scratch/aide-v1/issues/20-concurrency.md) |
| 14. 作为用户，我希望中途补充要求并查看变更历史，以便理解旧结果当时依据了什么。 | [16](../.scratch/aide-v1/issues/16-revisions.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md)、[21](../.scratch/aide-v1/issues/21-context-compaction.md)、[22](../.scratch/aide-v1/issues/22-report-rework.md) |
| 15. 作为用户，我希望暂停、恢复、取消和删除各自有清晰效果，以便真正控制后续工作及资料保留。 | [15](../.scratch/aide-v1/issues/15-control.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md) |
| 16. 作为用户，我希望助手只在我的介入能改变结果或关键承诺无法兑现时打扰我，以便减少监督。 | [14](../.scratch/aide-v1/issues/14-report-acceptance.md)、[17](../.scratch/aide-v1/issues/17-waiting-input.md)、[30](../.scratch/aide-v1/issues/30-observation-recovery.md)、[31](../.scratch/aide-v1/issues/31-notifications.md) |
| 17. 作为用户，我希望等待补充资料的工作在服务重启后仍能接续，以便不必重新交代。 | [17](../.scratch/aide-v1/issues/17-waiting-input.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md) |
| 18. 作为用户，我希望看到预算和已消耗资源，以便限制无人值守任务的开销。 | [11](../.scratch/aide-v1/issues/11-background-research.md)、[18](../.scratch/aide-v1/issues/18-budgets.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md) |
| 19. 作为研究者，我希望报告区分来源事实、我的陈述和模型判断，以便独立核验结论。 | [13](../.scratch/aide-v1/issues/13-report.md)、[14](../.scratch/aide-v1/issues/14-report-acceptance.md) |
| 20. 作为研究者，我希望从报告定位到原始证据及其版本，以便确认关键判断没有脱离上下文。 | [13](../.scratch/aide-v1/issues/13-report.md)、[14](../.scratch/aide-v1/issues/14-report-acceptance.md)、[21](../.scratch/aide-v1/issues/21-context-compaction.md) |
| 21. 作为用户，我希望缺失资料和未满足要求被明确列出，以便决定补充材料还是接受部分结果。 | [14](../.scratch/aide-v1/issues/14-report-acceptance.md)、[17](../.scratch/aide-v1/issues/17-waiting-input.md) |
| 22. 作为用户，我希望在专门的阅读视图中查看目录、表格、代码与引用并下载报告，以便阅读长成果。 | [13](../.scratch/aide-v1/issues/13-report.md) |
| 23. 作为用户，我希望选中一段报告继续追问或要求修订，以便保留原版并对照变化。 | [22](../.scratch/aide-v1/issues/22-report-rework.md) |
| 24. 作为求职者，我希望上传简历或提供文字背景，以便助手按实际经历筛选岗位。 | [23](../.scratch/aide-v1/issues/23-resource-versions.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md) |
| 25. 作为求职者，我希望持续匹配引用当前简历，历史复盘引用当时版本，以便解释推荐差异。 | [23](../.scratch/aide-v1/issues/23-resource-versions.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) |
| 26. 作为求职者，我希望“这个不感兴趣”只影响当前岗位，以免助手误判我的职业方向。 | [24](../.scratch/aide-v1/issues/24-memory-scope.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) |
| 27. 作为求职者，我希望明确修改城市或偏好后重评受影响的在招岗位，以免漏掉旧岗位中的新机会。 | [33](../.scratch/aide-v1/issues/33-job-replay.md) |
| 28. 作为开发者，我希望在已有报告上建立版本追踪，以便助手能解释新发布对原设计的影响。 | [34](../.scratch/aide-v1/issues/34-research-tracking.md) |
| 29. 作为用户，我希望知道首次检查是否包含已有信息，以免把历史发布误当作新事件。 | [28](../.scratch/aide-v1/issues/28-scheduling.md)、[29](../.scratch/aide-v1/issues/29-observations.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) |
| 30. 作为用户，我希望看到每个来源的最近检查时间、覆盖和异常，以便区分没有变化与未能检查。 | [06](../.scratch/aide-v1/issues/06-source-coverage.md)、[29](../.scratch/aide-v1/issues/29-observations.md)、[30](../.scratch/aide-v1/issues/30-observation-recovery.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) |
| 31. 作为用户，我希望恢复服务后补齐能恢复的缺口，并明确哪些时段无法核实，以便判断结果可信度。 | [30](../.scratch/aide-v1/issues/30-observation-recovery.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) |
| 32. 作为用户，我希望只收到有实质价值的变化，同时能主动查看其他候选，以便控制漏报与打扰之间的取舍。 | [29](../.scratch/aide-v1/issues/29-observations.md)、[31](../.scratch/aide-v1/issues/31-notifications.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) |
| 33. 作为用户，我希望合并通知、设置免打扰或要求定期摘要，以便按自己的节奏处理信息。 | [31](../.scratch/aide-v1/issues/31-notifications.md) |
| 34. 作为用户，我希望约定到期或主动停止追踪，以免阶段性目标结束后继续消耗资源。 | [15](../.scratch/aide-v1/issues/15-control.md)、[28](../.scratch/aide-v1/issues/28-scheduling.md)、[30](../.scratch/aide-v1/issues/30-observation-recovery.md) |
| 35. 作为用户，我希望助手记住明确、稳定的偏好，识别临时要求，以免一次例外改变所有工作。 | [24](../.scratch/aide-v1/issues/24-memory-scope.md)、[25](../.scratch/aide-v1/issues/25-forgetting.md)、[33](../.scratch/aide-v1/issues/33-job-replay.md) |
| 36. 作为用户，我希望查看记忆原文依据、纠正错误和要求遗忘，以便控制助手如何理解我。 | [24](../.scratch/aide-v1/issues/24-memory-scope.md)、[25](../.scratch/aide-v1/issues/25-forgetting.md)、[26](../.scratch/aide-v1/issues/26-retrieval-experiment.md)、[35](../.scratch/aide-v1/issues/35-backup-diagnostics.md) |
| 37. 作为用户，我希望临时交流能禁止记忆写入，以免他人的资料被当成我的个人背景。 | [25](../.scratch/aide-v1/issues/25-forgetting.md) |
| 38. 作为用户，我希望历史回忆给出可查的依据，缺少证据时明确说明，以免将过去的建议误认为最终决定。 | [26](../.scratch/aide-v1/issues/26-retrieval-experiment.md)、[27](../.scratch/aide-v1/issues/27-historical-references.md)、[34](../.scratch/aide-v1/issues/34-research-tracking.md) |
| 39. 作为用户，我希望按本次、委托或明确用途授权资料，并随时撤销，以便控制访问范围。 | [10](../.scratch/aide-v1/issues/10-resource-access.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md)、[23](../.scratch/aide-v1/issues/23-resource-versions.md)、[25](../.scratch/aide-v1/issues/25-forgetting.md)、[26](../.scratch/aide-v1/issues/26-retrieval-experiment.md)、[35](../.scratch/aide-v1/issues/35-backup-diagnostics.md) |
| 40. 作为用户，我希望知道哪些资料会传给外部模型，以便决定是否允许处理。 | [07](../.scratch/aide-v1/issues/07-assistant-setup.md)、[10](../.scratch/aide-v1/issues/10-resource-access.md)、[19](../.scratch/aide-v1/issues/19-recovery-regression.md)、[23](../.scratch/aide-v1/issues/23-resource-versions.md)、[32](../.scratch/aide-v1/issues/32-job-matching.md) |
| 41. 作为用户，我希望原始文件保持只读，以便助手的任何修订都不破坏原件。 | [10](../.scratch/aide-v1/issues/10-resource-access.md)、[11](../.scratch/aide-v1/issues/11-background-research.md)、[23](../.scratch/aide-v1/issues/23-resource-versions.md) |
| 42. 作为用户，我希望备份和恢复账户内的重要工作与成果，以便迁移设备后继续使用。 | [35](../.scratch/aide-v1/issues/35-backup-diagnostics.md) |
| 43. 作为维护者，我希望按需查看执行尝试、用量、上下文组成和恢复记录，以便定位故障且不暴露无关隐私。 | [12](../.scratch/aide-v1/issues/12-progress.md)、[18](../.scratch/aide-v1/issues/18-budgets.md)、[21](../.scratch/aide-v1/issues/21-context-compaction.md)、[35](../.scratch/aide-v1/issues/35-backup-diagnostics.md) |
