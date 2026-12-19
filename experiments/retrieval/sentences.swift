import Foundation
import NaturalLanguage

struct Input: Decodable {
    let documents: [String]
    let queries: [String]
}

struct Output: Encodable {
    let revision: Int
    let dimension: Int
    let loadMs: Double
    let buildMs: Double
    let queryMs: [Double]
    let scores: [[Double]]
}

func now() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }

let input = try JSONDecoder().decode(Input.self, from: FileHandle.standardInput.readDataToEndOfFile())
let started = now()
guard let model = NLEmbedding.sentenceEmbedding(for: .simplifiedChinese, revision: 1) else {
    fatalError("本机没有简体中文句向量版本 1")
}
let loaded = now()

func unit(_ text: String) -> [Double] {
    guard let vector = model.vector(for: text), vector.count == model.dimension else {
        fatalError("样本无法生成完整向量")
    }
    let norm = vector.reduce(0) { $0 + $1 * $1 }.squareRoot()
    precondition(norm > 0 && norm.isFinite)
    return vector.map { $0 / norm }
}

let documents = input.documents.map(unit)
let built = now()
var times: [Double] = []
let scores = input.queries.map { query in
    let start = now()
    let vector = unit(query)
    let similarities = documents.map { document in
        zip(document, vector).reduce(0.0) { $0 + $1.0 * $1.1 }
    }
    times.append(now() - start)
    return similarities
}
let result = Output(revision: model.revision, dimension: model.dimension,
                    loadMs: loaded - started, buildMs: built - loaded, queryMs: times, scores: scores)
FileHandle.standardOutput.write(try JSONEncoder().encode(result))
