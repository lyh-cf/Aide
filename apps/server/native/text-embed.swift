import Foundation
import NaturalLanguage

struct RequestPayload: Decodable {
    let id: Int?
    let ping: Bool?
    let texts: [String]?
}

struct EncodedItem: Encodable {
    let dense: String
    let tokens: [String]
    let weights: [Float]
    let langs: [UInt8]
    let vecs: String
    let latin: String
    let isPlace: Bool
    let isPerson: Bool
}

struct ResponsePayload: Encodable {
    let id: Int?
    let ok: Bool
    let available: Bool
    let dim: Int
    let items: [EncodedItem]
}

let stopWords: Set<String> = [
    "我", "你", "他", "她", "它", "我们", "你们", "他们", "自己", "本人", "咱",
    "的", "地", "得", "了", "着", "过", "吗", "呢", "吧", "啊", "呀", "哦", "嘛", "么",
    "是", "有", "在", "把", "被", "给", "让", "叫", "对", "向", "往", "从", "到", "于", "以", "按", "照",
    "和", "与", "及", "或", "或者", "还是", "而", "且", "但", "但是", "不过", "如果", "因为", "所以",
    "要", "不要", "是否", "能否", "会", "不会", "能", "不能", "可以", "想", "不想", "希望", "愿意",
    "什么", "怎么", "怎样", "如何", "哪", "哪个", "哪些", "哪里", "哪儿", "多少", "几", "谁", "何时", "为什么", "多久", "多长",
    "这", "那", "这个", "那个", "这些", "那些", "某", "每", "各", "该", "种", "哪种",
    "时", "时候", "比较", "合适", "通常", "一般", "平时", "平常", "习惯", "倾向", "优先", "偏爱", "喜欢", "需要",
    "一般会", "会不会", "要不要", "能不能", "可不可以", "些", "里", "边", "儿", "中", "上", "下", "前", "后", "内", "外",
    "去", "来", "用", "拿", "做", "搞", "弄", "花", "完", "常", "先", "再", "都", "也", "只", "就", "才", "不", "没", "很", "更", "最", "多",
    "a", "an", "the", "is", "are", "was", "were", "be", "been", "to", "of", "in", "on", "for", "with", "at", "by",
    "i", "my", "me", "you", "your", "what", "which", "where", "when", "who", "how", "do", "does", "did", "can", "should", "would"
]

let lightSingleChars: Set<String> = [
    "人", "事", "物", "点", "次", "个", "张", "件", "份", "条", "盆", "层", "排", "间", "天", "月", "年", "日", "号",
    "少", "大", "小", "长", "短", "高", "低", "好", "坏", "新", "旧", "半",
    "看", "找", "选", "定", "放", "收", "开", "关", "加", "减", "买", "卖", "吃", "喝", "住", "坐", "走", "带", "靠"
]

let zhAnchors: [String] = [
    "我", "的", "是", "在", "有", "和", "不", "了", "人", "都", "一", "一个", "上", "也", "很", "到", "说", "要", "去", "你",
    "会", "着", "没有", "看", "好", "自己", "这", "那", "来", "他", "时候", "工作", "时间", "问题", "公司", "生活", "东西", "地方", "城市", "朋友",
    "今天", "明天", "昨天", "每年", "每月", "每天", "上午", "下午", "晚上", "早上", "家里", "房间", "手机", "电脑", "网络", "软件", "文件", "数据", "系统", "服务",
    "吃饭", "喝水", "睡觉", "运动", "休息", "旅行", "出差", "会议", "邮件", "文档", "报告", "计划", "预算", "价格", "费用", "工具", "材料", "方式", "方法", "规则",
    "喜欢", "习惯", "选择", "使用", "记录", "分类", "准备", "安排", "开始", "结束", "增加", "减少", "打开", "关闭", "购买", "保存", "删除", "修改", "确认", "检查",
    "大", "小", "多", "少", "高", "低", "长", "短", "新", "旧", "快", "慢", "早", "晚", "远", "近", "轻", "重", "安静", "干净"
]

let enAnchors: [String] = [
    "the", "is", "in", "to", "of", "and", "for", "on", "with", "work", "time", "day", "home", "city", "food", "book", "code", "file", "plan", "tool"
]

let zhWord = NLEmbedding.wordEmbedding(for: .simplifiedChinese)
let enWord = NLEmbedding.wordEmbedding(for: .english)
let dim = zhWord?.dimension ?? enWord?.dimension ?? 300
let isAvailable = (zhWord != nil)

func computeMean(_ model: NLEmbedding?, _ words: [String], _ dimension: Int) -> [Double] {
    var mean = [Double](repeating: 0.0, count: dimension)
    guard let m = model, m.dimension == dimension else { return mean }
    var count = 0.0
    for w in words {
        if let v = m.vector(for: w), v.count == dimension {
            for i in 0..<dimension { mean[i] += v[i] }
            count += 1.0
        }
    }
    if count > 0 {
        for i in 0..<dimension { mean[i] /= count }
    }
    return mean
}

let meanZh = computeMean(zhWord, zhAnchors, dim)
let meanEn = computeMean(enWord, enAnchors, dim)

let cityPrototypeWords: [String] = [
    "北京", "上海", "深圳", "广州", "杭州", "成都", "武汉", "南京", "西安", "厦门", "青岛", "伦敦", "东京", "新加坡", "纽约"
]

func normalizeUnit(_ raw: [Double]) -> [Double]? {
    var normSq = 0.0
    for x in raw { normSq += x * x }
    guard normSq > 1e-12 else { return nil }
    let inv = 1.0 / normSq.squareRoot()
    return raw.map { $0 * inv }
}

let cityPrototypeVecs: [[Double]] = cityPrototypeWords.compactMap { w in
    guard let v = zhWord?.vector(for: w) else { return nil }
    return normalizeUnit(v)
}
var cachedPlaceTagger: NLTagger? = nil
var cachedPersonTagger: NLTagger? = nil

func getPlaceTagger() -> NLTagger {
    if let existing = cachedPlaceTagger { return existing }
    let created = NLTagger(tagSchemes: [.nameType])
    cachedPlaceTagger = created
    return created
}

func getPersonTagger() -> NLTagger {
    if let existing = cachedPersonTagger { return existing }
    let created = NLTagger(tagSchemes: [.nameTypeOrLexicalClass])
    cachedPersonTagger = created
    return created
}

func detectLatinPersonalName(_ rawText: String) -> Bool {
    let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count >= 2 && trimmed.count <= 40 && !containsCjk(trimmed) else { return false }
    guard let first = trimmed.unicodeScalars.first, CharacterSet.uppercaseLetters.contains(first) else { return false }
    if trimmed.contains("\n") || trimmed.contains(".") || trimmed.contains(",") { return false }
    let prefix = "My name is "
    let probe = prefix + trimmed
    let tagger = getPersonTagger()
    tagger.string = probe
    tagger.setLanguage(.english, range: probe.startIndex..<probe.endIndex)
    let targetStart = probe.index(probe.startIndex, offsetBy: prefix.count)
    var wordCount = 0
    var allPerson = true
    tagger.enumerateTags(in: targetStart..<probe.endIndex, unit: .word, scheme: .nameTypeOrLexicalClass, options: [.omitWhitespace, .omitPunctuation]) { tag, _ in
        wordCount += 1
        if tag != .personalName { allPerson = false }
        return true
    }
    return wordCount > 0 && wordCount <= 4 && allPerson
}

func detectGeographicCity(_ rawText: String) -> Bool {
    let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count >= 2 && trimmed.count <= 6 && !trimmed.contains(" ") && containsCjk(trimmed) else { return false }
    if trimmed.hasSuffix("市") && trimmed.count >= 3 { return true }
    let clean = (trimmed.hasSuffix("市") && trimmed.count > 2) ? String(trimmed.dropLast()) : trimmed
    if let v = zhWord?.vector(for: clean), let u = normalizeUnit(v) {
        var maxCos = -1.0
        for proto in cityPrototypeVecs {
            var dot = 0.0
            for i in 0..<min(u.count, proto.count) { dot += u[i] * proto[i] }
            if dot > maxCos { maxCos = dot }
        }
        if maxCos >= 0.40 { return true }
    }
    let probe = "我住在" + clean
    let tagger = getPlaceTagger()
    tagger.string = probe
    var matchedPlace = false
    let prefix2 = String(clean.prefix(2))
    tagger.enumerateTags(in: probe.startIndex..<probe.endIndex, unit: .word, scheme: .nameType, options: [.omitWhitespace, .omitPunctuation]) { tag, range in
        if tag == .placeName && probe[range].contains(prefix2) {
            matchedPlace = true
        }
        return true
    }
    return matchedPlace
}

func normalizeCentered(_ raw: [Double], mean: [Double]) -> [Float]? {
    guard raw.count == mean.count else { return nil }
    var out = [Float](repeating: 0, count: raw.count)
    var normSq: Double = 0
    for i in 0..<raw.count {
        let c = raw[i] - mean[i]
        normSq += c * c
        out[i] = Float(c)
    }
    guard normSq > 1e-12 else { return nil }
    let inv = Float(1.0 / normSq.squareRoot())
    for i in 0..<out.count { out[i] *= inv }
    return out
}

func containsCjk(_ s: String) -> Bool {
    for scalar in s.unicodeScalars {
        let v = scalar.value
        if (v >= 0x3400 && v <= 0x9FFF) || (v >= 0xF900 && v <= 0xFAFF) { return true }
    }
    return false
}

func tokenWeight(_ token: String) -> Float {
    let count = token.count
    if count == 1 {
        return lightSingleChars.contains(token) ? 0.35 : 0.75
    }
    if count == 2 { return 1.0 }
    return 1.15
}

struct CandidateToken {
    let token: String
    let weight: Float
    let lang: UInt8
    let vec: [Float]
}

func embedRawToken(_ token: String) -> [CandidateToken] {
    let lower = token.lowercased()
    if stopWords.contains(lower) { return [] }
    if containsCjk(lower), let zh = zhWord, zh.dimension == dim {
        var results: [CandidateToken] = []
        let chars = Array(lower)
        if let v = zh.vector(for: lower), let norm = normalizeCentered(v, mean: meanZh) {
            results.append(CandidateToken(token: lower, weight: tokenWeight(lower), lang: 0, vec: norm))
            if chars.count >= 3 {
                var i = 0
                while i + 2 <= chars.count {
                    let sub = String(chars[i..<(i + 2)])
                    if !stopWords.contains(sub), let sv = zh.vector(for: sub), let snorm = normalizeCentered(sv, mean: meanZh) {
                        results.append(CandidateToken(token: sub, weight: 0.65, lang: 0, vec: snorm))
                        i += 2
                    } else {
                        i += 1
                    }
                }
            }
            return results
        }
        if chars.count >= 3 {
            var i = 0
            while i < chars.count {
                var matched = false
                var len = min(chars.count - i, 4)
                while len >= 2 {
                    let sub = String(chars[i..<(i + len)])
                    if let sv = zh.vector(for: sub) {
                        if !stopWords.contains(sub), let snorm = normalizeCentered(sv, mean: meanZh) {
                            results.append(CandidateToken(token: sub, weight: 0.85, lang: 0, vec: snorm))
                        }
                        i += len
                        matched = true
                        break
                    }
                    len -= 1
                }
                if !matched { i += 1 }
            }
        }
        return results
    } else if let en = enWord, en.dimension == dim {
        if let v = en.vector(for: lower), let norm = normalizeCentered(v, mean: meanEn) {
            return [CandidateToken(token: lower, weight: 1.0, lang: 1, vec: norm)]
        }
    }
    return []
}

func floatsToBase64(_ floats: [Float]) -> String {
    if floats.isEmpty { return "" }
    return floats.withUnsafeBufferPointer { ptr in
        Data(buffer: ptr).base64EncodedString()
    }
}

let maxTokensPerDoc = 24

func encodeOne(_ text: String) -> EncodedItem {
    let tok = NLTokenizer(unit: .word)
    tok.string = text
    var candidates: [CandidateToken] = []
    var seen = Set<String>()
    tok.enumerateTokens(in: text.startIndex..<text.endIndex) { range, _ in
        let raw = String(text[range]).trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return true }
        let valid = raw.unicodeScalars.contains { s in
            CharacterSet.alphanumerics.contains(s) || (s.value >= 0x3400 && s.value <= 0x9FFF) || (s.value >= 0xF900 && s.value <= 0xFAFF)
        }
        if !valid { return true }
        for item in embedRawToken(raw) {
            let key = "\(item.lang):\(item.token)"
            if !seen.contains(key) {
                seen.insert(key)
                candidates.append(item)
            }
        }
        return true
    }
    if candidates.count > maxTokensPerDoc {
        let indexed = candidates.enumerated().sorted { a, b in
            if a.element.weight != b.element.weight { return a.element.weight > b.element.weight }
            return a.offset < b.offset
        }.prefix(maxTokensPerDoc).sorted { $0.offset < $1.offset }
        candidates = indexed.map { $0.element }
    }
    var dense = [Float](repeating: 0, count: dim)
    for item in candidates where item.lang == 0 {
        for d in 0..<dim { dense[d] += item.vec[d] * item.weight }
    }
    if candidates.allSatisfy({ $0.lang == 1 }) {
        for item in candidates {
            for d in 0..<dim { dense[d] += item.vec[d] * item.weight }
        }
    }
    var normSq: Float = 0
    for d in 0..<dim { normSq += dense[d] * dense[d] }
    if normSq > 1e-12 {
        let inv = 1.0 / sqrt(normSq)
        for d in 0..<dim { dense[d] *= inv }
    }
    var flatVecs: [Float] = []
    flatVecs.reserveCapacity(candidates.count * dim)
    var tokens: [String] = []
    var weights: [Float] = []
    var langs: [UInt8] = []
    for item in candidates {
        tokens.append(item.token)
        weights.append(item.weight)
        langs.append(item.lang)
        flatVecs.append(contentsOf: item.vec)
    }
    let latin = (text.applyingTransform(.toLatin, reverse: false)?
        .applyingTransform(.stripCombiningMarks, reverse: false) ?? text)
        .lowercased()
    return EncodedItem(
        dense: floatsToBase64(dense),
        tokens: tokens,
        weights: weights,
        langs: langs,
        vecs: floatsToBase64(flatVecs),
        latin: latin,
        isPlace: detectGeographicCity(text),
        isPerson: detectLatinPersonalName(text)
    )
}

let encoder = JSONEncoder()
let decoder = JSONDecoder()

func handleData(_ rawData: Data) -> Data {
    guard let req = try? decoder.decode(RequestPayload.self, from: rawData) else {
        let fail = ResponsePayload(id: nil, ok: false, available: isAvailable, dim: dim, items: [])
        return (try? encoder.encode(fail)) ?? Data("{\"ok\":false}".utf8)
    }
    if req.ping == true {
        let pong = ResponsePayload(id: req.id, ok: isAvailable, available: isAvailable, dim: dim, items: [])
        return (try? encoder.encode(pong)) ?? Data("{\"ok\":false}".utf8)
    }
    guard isAvailable else {
        let unavail = ResponsePayload(id: req.id, ok: false, available: false, dim: dim, items: [])
        return (try? encoder.encode(unavail)) ?? Data("{\"ok\":false}".utf8)
    }
    let items = (req.texts ?? []).map(encodeOne)
    let resp = ResponsePayload(id: req.id, ok: true, available: true, dim: dim, items: items)
    return (try? encoder.encode(resp)) ?? Data("{\"ok\":false}".utf8)
}

if CommandLine.arguments.contains("--serve") {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        let out = handleData(Data(trimmed.utf8))
        out.withUnsafeBytes { ptr in
            if let base = ptr.baseAddress {
                _ = fwrite(base, 1, ptr.count, stdout)
            }
        }
        _ = fputc(0x0A, stdout)
        fflush(stdout)
    }
} else {
    let inputData = FileHandle.standardInput.readDataToEndOfFile()
    let out = handleData(inputData)
    FileHandle.standardOutput.write(out)
}
