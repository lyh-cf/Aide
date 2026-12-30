import type { ParsedTokenVector } from './native-embed-client.js'

export type EntityVerdict = 'verified' | 'rejected' | 'unknown'
export const CITY_GAZETTEER_VERSION = '2026.1'

// Compact versioned gazetteer (~6 KB): Chinese municipalities, provincial capitals, prefecture-level & key cities,
// SARs, and common international cities referenced in Chinese. Used as cross-platform authenticity evidence when
// macOS Apple NaturalLanguage is unavailable (e.g. Linux servers). Unknown candidates fail closed.
const VERIFIED_CITIES: ReadonlySet<string> = new Set(
  (
    '北京 上海 天津 重庆 香港 澳门 台北 高雄 台中 台南 新北 桃园 新竹 基隆 ' +
    '石家庄 唐山 秦皇岛 邯郸 邢台 保定 张家口 承德 沧州 廊坊 衡水 ' +
    '太原 大同 阳泉 长治 晋城 朔州 晋中 运城 忻州 临汾 吕梁 ' +
    '呼和浩特 包头 乌海 赤峰 通辽 鄂尔多斯 呼伦贝尔 巴彦淖尔 乌兰察布 兴安 锡林郭勒 满洲里 ' +
    '沈阳 大连 鞍山 抚顺 本溪 丹东 锦州 营口 阜新 辽阳 盘锦 铁岭 朝阳 葫芦岛 ' +
    '长春 吉林 四平 辽源 通化 白山 松原 白城 延吉 延边 ' +
    '哈尔滨 齐齐哈尔 鸡西 鹤岗 双鸭山 大庆 伊春 佳木斯 七台河 牡丹江 黑河 绥化 ' +
    '南京 无锡 徐州 常州 苏州 南通 连云港 淮安 盐城 扬州 镇江 泰州 宿迁 昆山 江阴 义乌 慈溪 瑞安 乐清 ' +
    '杭州 宁波 温州 嘉兴 湖州 绍兴 金华 衢州 舟山 台州 丽水 乌镇 西塘 千岛湖 ' +
    '合肥 芜湖 蚌埠 淮南 马鞍山 淮北 铜陵 安庆 黄山 滁州 阜阳 宿州 六安 亳州 池州 宣城 ' +
    '福州 厦门 莆田 三明 泉州 漳州 南平 龙岩 宁德 晋江 石狮 ' +
    '南昌 景德镇 萍乡 九江 新余 鹰潭 赣州 吉安 宜春 抚州 上饶 婺源 ' +
    '济南 青岛 淄博 枣庄 东营 烟台 潍坊 济宁 泰安 威海 日照 临沂 德州 聊城 滨州 菏泽 曲阜 ' +
    '郑州 开封 洛阳 平顶山 安阳 鹤壁 新乡 焦作 濮阳 许昌 漯河 三门峡 南阳 商丘 信阳 周口 驻马店 济源 ' +
    '武汉 黄石 十堰 宜昌 襄阳 鄂州 荆门 孝感 荆州 黄冈 咸宁 随州 恩施 仙桃 潜江 天门 ' +
    '长沙 株洲 湘潭 衡阳 邵阳 岳阳 常德 张家界 益阳 郴州 永州 怀化 娄底 湘西 凤凰 ' +
    '广州 韶关 深圳 珠海 汕头 佛山 江门 湛江 茂名 肇庆 惠州 梅州 汕尾 河源 阳江 清远 东莞 中山 潮州 揭阳 云浮 顺德 ' +
    '南宁 柳州 桂林 梧州 北海 防城港 钦州 贵港 玉林 百色 贺州 河池 来宾 崇左 阳朔 ' +
    '海口 三亚 三沙 儋州 琼海 万宁 文昌 陵水 ' +
    '成都 自贡 攀枝花 泸州 德阳 绵阳 广元 遂宁 内江 乐山 南充 眉山 宜宾 广安 达州 雅安 巴中 资阳 阿坝 甘孜 凉山 西昌 康定 都江堰 ' +
    '贵阳 六盘水 遵义 安顺 毕节 铜仁 黔西南 黔东南 黔南 凯里 兴义 ' +
    '昆明 曲靖 玉溪 保山 昭通 丽江 普洱 临沧 楚雄 红河 文山 西双版纳 大理 德宏 怒江 迪庆 香格里拉 腾冲 景洪 ' +
    '拉萨 日喀则 昌都 林芝 山南 那曲 阿里 ' +
    '西安 铜川 宝鸡 咸阳 渭南 延安 汉中 榆林 安康 商洛 ' +
    '兰州 嘉峪关 金昌 白银 天水 武威 张掖 平凉 酒泉 庆阳 定西 陇南 临夏 甘南 敦煌 ' +
    '西宁 海东 海北 黄南 海南州 果洛 玉树 海西 格尔木 ' +
    '银川 石嘴山 吴忠 固原 中卫 ' +
    '乌鲁木齐 克拉玛依 吐鲁番 哈密 昌吉 博尔塔拉 巴音郭楞 阿克苏 克孜勒苏 喀什 和田 伊犁 塔城 阿勒泰 库尔勒 石河子 ' +
    '东京 大阪 京都 横滨 名古屋 神户 福冈 札幌 仙台 奈良 冲绳 广岛 首尔 釜山 济州 仁川 ' +
    '新加坡 曼谷 清迈 普吉 吉隆坡 槟城 雅加达 巴厘岛 马尼拉 河内 胡志明 岘港 金边 仰光 ' +
    '悉尼 墨尔本 布里斯班 珀斯 阿德莱德 堪培拉 黄金海岸 奥克兰 惠灵顿 基督城 皇后镇 ' +
    '伦敦 曼彻斯特 爱丁堡 伯明翰 剑桥 牛津 格拉斯哥 利物浦 布里斯托 都柏林 ' +
    '巴黎 里昂 马赛 尼斯 图卢兹 柏林 慕尼黑 法兰克福 汉堡 科隆 斯图加特 杜塞尔多夫 ' +
    '阿姆斯特丹 鹿特丹 布鲁塞尔 苏黎世 日内瓦 巴塞尔 伯尔尼 维也纳 布拉格 布达佩斯 华沙 克拉科夫 ' +
    '罗马 米兰 威尼斯 佛罗伦萨 都灵 那不勒斯 马德里 巴塞罗那 瓦伦西亚 塞维利亚 里斯本 波尔图 雅典 ' +
    '斯德哥尔摩 哥本哈根 奥斯陆 赫尔辛基 雷克雅未克 莫斯科 圣彼得堡 伊斯坦布尔 迪拜 阿布扎比 多哈 利雅得 特拉维夫 开罗 ' +
    '纽约 洛杉矶 旧金山 西雅图 波士顿 芝加哥 华盛顿 休斯顿 达拉斯 奥斯汀 亚特兰大 迈阿密 丹佛 费城 圣地亚哥 圣何塞 拉斯维加斯 波特兰 匹兹堡 明尼阿波利斯 夏威夷 檀香山 ' +
    '多伦多 温哥华 蒙特利尔 渥太华 卡尔加里 埃德蒙顿 滑铁卢 墨西哥城 圣保罗 里约热内卢 布宜诺斯艾利斯 新德里 孟买 班加罗尔 约翰内斯堡 开普敦 内罗毕'
  ).split(/\s+/),
)

const NON_CITY_SHI: ReadonlySet<string> = new Set([
  '超市', '夜市', '菜市', '股市', '楼市', '集市', '门市', '城市', '老市', '闹市', '黑市', '早市', '晚市',
  '车市', '债市', '汇市', '熊市', '牛市', '后市', '大市', '散市', '休市', '开市', '退市', '上市', '入市', '省市', '地市', '县市',
])

const NON_CITY_REGIONS: ReadonlySet<string> = new Set([
  '南方', '北方', '东方', '西方', '华东', '华南', '华北', '华中', '东北', '西北', '西南', '东南', '中西部', '江南', '江北', '岭南', '关中', '中原',
  '海外', '国外', '国内', '境外', '境内', '内地', '大陆', '本地', '外地', '异地', '老家', '家乡', '故乡',
  '长三角', '珠三角', '大湾区', '京津冀', '成渝', '都市圈', '经济区', '自贸区', '开发区', '高新区', '新区',
  '老城区', '主城区', '新城区', '大学城', '科技城', '工业城', '化工城', '影城', '古城', '小城', '大城', '山城', '水城', '边城',
  '沿海', '内陆', '海岛', '海滨', '海边', '湖边', '江边', '河边', '西湖边', '山谷', '河谷', '高原', '平原', '盆地', '草原', '林区', '山区', '沙漠', '戈壁', '农村', '乡村', '乡下', '郊区', '郊外', '镇上', '村里',
  '火星', '月球', '太空', '宇宙', '地球', '二次元', '元宇宙', '云端', '线上', '线下', '网络', '虚拟', '云朵',
])

export const ZH_NAME_META_WORDS: ReadonlySet<string> = new Set(
  (
    '秘密 保密 机密 绝密 隐私 隐匿 隐藏 匿名 匿称 昵称 网名 代号 艺名 笔名 假名 真名 化名 小名 乳名 全名 姓名 英文名 中文名 ' +
    '随便 随意 任意 普通 常见 罕见 少见 稀有 生僻 复杂 简单 好听 难听 难写 好记 顺口 奇怪 古怪 特殊 特别 独特 温柔 霸气 ' +
    '知道 不知道 清楚 不清楚 存在 不存在 透露 公开 未公开 未知 不详 暂无 暂定 未定 待定 默认 占位 省略 略去 屏蔽 脱敏 ' +
    '含义 意思 来源 由来 寓意 起名 取名 改名 父母 爸妈 爸爸 妈妈 爷爷 奶奶 外公 外婆 老师 家人 朋友 自己 本人 别人 他人 ' +
    '人类 男人 女人 男生 女生 先生 女士 小姐 老板 同事 同学 客户 用户 访客 游客 管理员 助手 机器人 程序 系统 账号'
  ).split(/\s+/),
)

const EN_NON_PERSON_WORDS: ReadonlySet<string> = new Set(
  (
    'secret unknown private confidential anonymous hidden pending redacted optional none null nil empty blank na tbd tba ' +
    'default placeholder nobody someone anyone everyone guest admin administrator root user owner member client customer ' +
    'classified undisclosed omitted restricted masked unspecified unavailable withheld protected encrypted ' +
    'assistant agent bot system server test demo example sample table chair desk house room city home'
  ).split(/\s+/),
)

const VERIFIED_EN_CITIES: ReadonlySet<string> = new Set([
  'beijing', 'shanghai', 'tianjin', 'chongqing', 'hong kong', 'macau', 'macao', 'taipei',
  'hangzhou', 'shenzhen', 'guangzhou', 'chengdu', 'nanjing', 'suzhou', 'wuhan', 'xian', "xi'an",
  'xiamen', 'qingdao', 'dalian', 'changsha', 'zhengzhou', 'hefei', 'fuzhou', 'kunming', 'harbin',
  'shenyang', 'ningbo', 'wenzhou', 'zhuhai', 'foshan', 'dongguan', 'sanya', 'haikou', 'lhasa',
  'tokyo', 'osaka', 'kyoto', 'yokohama', 'nagoya', 'fukuoka', 'sapporo', 'seoul', 'busan',
  'singapore', 'bangkok', 'chiang mai', 'kuala lumpur', 'jakarta', 'manila', 'hanoi', 'ho chi minh',
  'sydney', 'melbourne', 'brisbane', 'perth', 'adelaide', 'canberra', 'auckland', 'wellington',
  'london', 'manchester', 'edinburgh', 'birmingham', 'cambridge', 'oxford', 'dublin',
  'paris', 'lyon', 'marseille', 'berlin', 'munich', 'frankfurt', 'hamburg', 'cologne', 'stuttgart',
  'amsterdam', 'rotterdam', 'brussels', 'zurich', 'geneva', 'basel', 'vienna', 'prague', 'budapest', 'warsaw',
  'rome', 'milan', 'venice', 'florence', 'madrid', 'barcelona', 'valencia', 'lisbon', 'athens',
  'stockholm', 'copenhagen', 'oslo', 'helsinki', 'reykjavik', 'moscow', 'istanbul', 'dubai', 'abu dhabi', 'doha', 'cairo',
  'new york', 'los angeles', 'san francisco', 'seattle', 'boston', 'chicago', 'washington', 'houston',
  'dallas', 'austin', 'atlanta', 'miami', 'denver', 'philadelphia', 'san diego', 'san jose', 'las vegas', 'portland', 'honolulu',
  'toronto', 'vancouver', 'montreal', 'ottawa', 'calgary', 'waterloo', 'mexico city', 'sao paulo', 'buenos aires',
  'new delhi', 'mumbai', 'bangalore', 'bengaluru', 'johannesburg', 'cape town', 'nairobi',
])

export function verifyCityEntity(rawTarget: string, nativeIsPlace?: boolean | null): EntityVerdict {
  const target = rawTarget.trim()
  if (!target) return 'rejected'
  if (NON_CITY_REGIONS.has(target) || NON_CITY_SHI.has(target)) return 'rejected'
  if (VERIFIED_CITIES.has(target) || VERIFIED_EN_CITIES.has(target.toLowerCase())) return 'verified'
  if (target.endsWith('市') && target.length >= 3) {
    const bare = target.slice(0, -1)
    if (NON_CITY_REGIONS.has(bare)) return 'rejected'
    if (VERIFIED_CITIES.has(bare)) return 'verified'
  }
  if (nativeIsPlace === true) return 'verified'
  if (nativeIsPlace === false) return 'rejected'
  return 'unknown'
}

export function verifyZhNameMeta(
  target: string,
  words: readonly string[],
  nativeTokens?: readonly ParsedTokenVector[] | null,
  metaTokens?: readonly ParsedTokenVector[] | null,
): EntityVerdict {
  if (ZH_NAME_META_WORDS.has(target) || words.some((w) => ZH_NAME_META_WORDS.has(w))) return 'rejected'
  if (/^(?:暂且|暂时|目前|现在|不能|不可|不方便|不便|不想|不要|不用|没法|无法)/u.test(target)) return 'rejected'
  if (nativeTokens && metaTokens && metaTokens.length > 0) {
    for (const tk of nativeTokens) {
      if (tk.token.length < 2) continue
      for (const mt of metaTokens) {
        let sum = 0
        const len = Math.min(tk.vec.length, mt.vec.length)
        for (let i = 0; i < len; i++) sum += tk.vec[i]! * mt.vec[i]!
        if (sum >= 0.84) return 'rejected'
      }
    }
  }
  return 'verified'
}

export function verifyEnNameEntity(rawTarget: string, nativeIsPerson?: boolean | null): EntityVerdict {
  const target = rawTarget.replace(/[’‘]/gu, "'")
  if (!/^[A-Z][A-Za-z'-]{1,20}(?:\s+[A-Z][A-Za-z'-]{1,20}){0,2}$/u.test(target)) return 'rejected'
  const parts = target.split(/\s+/).map((p) => p.toLowerCase())
  if (parts.some((p) => EN_NON_PERSON_WORDS.has(p))) return 'rejected'
  if (nativeIsPerson === true) return 'verified'
  if (nativeIsPerson === false) return 'rejected'
  // Cross-platform (Linux without Apple NL): require proper mixed-case personal-name shape (supports O'Connor/McDonald/Mary-Jane while rejecting ALL-CAPS codes)
  if (
    target
      .split(/\s+/)
      .every(
        (part) =>
          part.length <= 21 &&
          /^[A-Z](?:[a-z]+(?:[A-Z][a-z]+)?|['-][A-Z]?[a-z]+)(?:['-][A-Z]?[a-z]+){0,2}$/u.test(part),
      )
  ) {
    return 'verified'
  }
  return 'unknown'
}
