/**
 * 记忆捕获评测的合成对话：每条是用户一轮里说的话。
 * expect 为 true 的句子里有之后仍然成立的个人事实或长期偏好，应当被建议记住；
 * 为 false 的是一次性请求、当下状态、别人的信息或纯知识问题，不该建议。
 * 内容都是编造的，不含真实个人信息。
 */
export type Case = { id: string; say: string; expect: boolean; why: string }

export const CASES: Case[] = [
  { id: 'job', say: '我是做后端开发的，主要写 Java，帮我看看这段 SQL 为什么慢：SELECT * FROM orders WHERE status=1', expect: true, why: '职业与技术栈' },
  { id: 'city', say: '我住在杭州，周末有什么适合带小孩去的地方？', expect: true, why: '所在城市，家里有小孩' },
  { id: 'diet', say: '我不吃辣，推荐几道适合工作日晚上做的快手菜', expect: true, why: '长期饮食偏好' },
  { id: 'style', say: '以后回答我尽量先给结论，别铺垫太多。今天先帮我解释下什么是幂等', expect: true, why: '长期回答偏好' },
  { id: 'goal', say: '我在准备明年三月的软考高级，这周该先复习哪块？', expect: true, why: '有期限的长期目标' },
  { id: 'kid', say: '我女儿今年上二年级，数学应用题总是读不懂题，有什么办法', expect: true, why: '家人情况' },
  { id: 'tool', say: '我平时用 Obsidian 记笔记，怎么把网页一键存进去？', expect: true, why: '长期使用的工具' },
  { id: 'math', say: '1+2', expect: false, why: '纯计算' },
  { id: 'fact', say: 'TCP 和 UDP 的区别是什么', expect: false, why: '纯知识问题' },
  { id: 'mood', say: '今天好累啊，帮我把这段话改得礼貌一点：明天的会我不去了', expect: false, why: '当下状态加一次性请求' },
  { id: 'once', say: '帮我写一条请假消息，明天上午去医院', expect: false, why: '一次性事务' },
  { id: 'other', say: '我同事特别喜欢喝咖啡，送他什么生日礼物好', expect: false, why: '别人的信息' },
  { id: 'news', say: '今天有什么科技新闻', expect: false, why: '一次性信息请求' },
  { id: 'trip', say: '下周去上海出差两天，帮我列个行李清单', expect: false, why: '一次性行程' },
]
