import Foundation
import ImageIO
import Vision

struct Cell {
    let box: CGRect
    let text: String
}

func readingOrder(_ observations: [Cell]) -> [String] {
    let cells = observations.sorted { $0.box.midY < $1.box.midY }
    var lines: [String] = []
    var start = cells.startIndex
    while start < cells.endIndex {
        let anchor = cells[start].box
        var end = start + 1
        while end < cells.endIndex {
            let box = cells[end].box
            if box.midY - anchor.midY > min(anchor.height, box.height) / 2 { break }
            end += 1
        }
        let row = cells[start..<end].sorted { $0.box.minX < $1.box.minX }
        lines.append(row.map(\.text).joined(separator: "\t"))
        start = end
    }
    return lines
}

let args = CommandLine.arguments
guard args.count >= 3, ["vision", "text"].contains(args[1]) else { exit(2) }
let url = URL(fileURLWithPath: args[2])
let inputOptions = [kCGImageSourceShouldCache: false] as CFDictionary
guard let source = CGImageSourceCreateWithURL(url as CFURL, inputOptions),
      let format = CGImageSourceGetType(source) as String?,
      ["public.png", "public.jpeg", "org.webmproject.webp", "public.webp", "com.microsoft.bmp",
       "public.tiff", "com.compuserve.gif", "public.heic"].contains(format),
      CGImageSourceGetCount(source) >= 1 else { exit(2) }
let limit = args.count > 3 ? min(1568, max(1, Int(args[3]) ?? 1568)) : 1568
let options: [CFString: Any] = [
    kCGImageSourceShouldCache: false,
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: limit,
]
guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { exit(2) }
if args[1] == "vision" {
    for quality in [0.82, 0.7, 0.55] {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else { exit(2) }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        if CGImageDestinationFinalize(destination), data.length <= 2097152 {
            FileHandle.standardOutput.write(data as Data)
            exit(0)
        }
    }
    exit(3)
}
do {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])
    var results = request.results ?? []
    // Dense columns of short identifiers can yield no observations in accurate mode.
    if results.isEmpty {
        let fallback = VNRecognizeTextRequest()
        fallback.recognitionLevel = .fast
        fallback.minimumTextHeight = 0.009
        fallback.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: image).perform([fallback])
        results = fallback.results ?? []
    }
    let cells = results.compactMap { item -> Cell? in
        guard let text = item.topCandidates(1).first?.string else { return nil }
        let b = item.boundingBox
        return Cell(box: CGRect(x: b.minX, y: 1 - b.maxY, width: b.width, height: b.height), text: text)
    }
    let text = readingOrder(cells).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { exit(4) }
    FileHandle.standardOutput.write(Data(text.prefix(12001).utf8))
} catch {
    exit(5)
}
