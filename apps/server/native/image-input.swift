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

let targetSpan = 800

// 只在分界点附近的连续空隙切图，找不到时保留整段，避免切断文字。
func spans(_ edges: [Bool], padding: Int) -> [Range<Int>] {
    let count = (edges.count + targetSpan - 1) / targetSpan
    var cuts = [0]
    for i in 1..<count {
        let center = edges.count * i / count
        let radius = edges.count / (4 * count)
        for delta in 0...radius {
            if let x = [center - delta, center + delta].first(where: { x in
                !edges[(x - padding)..<(x + padding)].contains(true)
            }) {
                cuts.append(x)
                break
            }
        }
    }
    cuts.append(edges.count)
    return zip(cuts, cuts.dropFirst()).map { $0..<$1 }
}

func textRegions(_ image: CGImage) -> [CGRect] {
    let w = image.width, h = image.height
    let full = CGRect(x: 0, y: 0, width: w, height: h)
    guard max(w, h) > targetSpan,
          let gray = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w,
                               space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
          let pixels = gray.data?.assumingMemoryBound(to: UInt8.self) else { return [full] }
    var columns = [Bool](repeating: false, count: w)
    var rows = [Bool](repeating: false, count: h)
    gray.draw(image, in: full)
    withExtendedLifetime(gray) {
        for y in 0..<h {
            for x in 0..<w {
                let i = y * w + x
                // 沿切线再检查与首像素的反差，避免把粗笔画中间的平坦区域当作空隙。
                let shade = Int(pixels[i])
                if (x > 0 && pixels[i] != pixels[i - 1]) || abs(shade - Int(pixels[x])) > 64 { columns[x] = true }
                if (y > 0 && pixels[i] != pixels[i - w]) || abs(shade - Int(pixels[y * w])) > 64 { rows[y] = true }
            }
        }
    }
    let widths = spans(columns, padding: 32)
    return spans(rows, padding: 3).flatMap { y in
        widths.map { x in CGRect(x: x.lowerBound, y: y.lowerBound, width: x.count, height: y.count) }
    }
}

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let source = CGImageSourceCreateWithData(input as CFData, nil),
      CGImageSourceGetCount(source) == 1,
      CGImageSourceGetStatus(source) == .statusComplete,
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Int,
      let height = properties[kCGImagePropertyPixelHeight] as? Int,
      width > 0, height > 0, width <= 16384, height <= 16384, width * height <= 16777216 else { exit(2) }
let mode = CommandLine.arguments.last
let maxEdge = max(width, height)
let keepLongEdge = mode == "text" && width * height <= 2048 * 2048
let limit = mode == "thumbnail"
    ? min(320, maxEdge)
    : mode == "text"
        ? (keepLongEdge ? min(5120, maxEdge) : 2048)
        : min(1568, maxEdge)
let options: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: limit,
]
guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { exit(2) }
if mode != "text" {
    var encoded: Data?
    for quality in [0.85, 0.7, 0.55] {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else { exit(2) }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        if CGImageDestinationFinalize(destination), data.length <= 2097152 {
            encoded = data as Data
            break
        }
    }
    guard let out = encoded else { exit(3) }
    FileHandle.standardOutput.write(out)
} else {
    var cells: [Cell] = []
    do {
        for region in textRegions(image) {
            try autoreleasepool {
                guard let part = image.cropping(to: region) else { exit(2) }
                let request = VNRecognizeTextRequest()
                request.recognitionLevel = .accurate
                request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
                request.usesLanguageCorrection = false
                try VNImageRequestHandler(cgImage: part).perform([request])
                for item in request.results ?? [] {
                    guard let text = item.topCandidates(1).first?.string else { continue }
                    // Vision 坐标从左下角起算，裁剪坐标从原图左上角起算。
                    let b = item.boundingBox
                    let box = CGRect(x: region.minX + b.minX * region.width,
                                     y: region.minY + (1 - b.maxY) * region.height,
                                     width: b.width * region.width, height: b.height * region.height)
                    cells.append(Cell(box: box, text: text))
                }
            }
        }
        let text = readingOrder(cells).joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { exit(4) }
        FileHandle.standardOutput.write(Data(text.prefix(12001).utf8))
    } catch {
        exit(5)
    }
}
