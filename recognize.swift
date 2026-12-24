import Foundation
import PDFKit
import Vision
import ImageIO

struct Part: Codable {
    let loc: String
    let text: String
}

func fail(_ code: Int32) -> Never { exit(code) }

// 将竖排方向交给文字框检测器，原字形保持直立，避免直接旋转后无法识别汉字。
func verticalText(_ image: CGImage) -> [String] {
    let detector = VNDetectTextRectanglesRequest()
    detector.reportCharacterBoxes = true
    do {
        try VNImageRequestHandler(cgImage: image, orientation: .left).perform([detector])
    } catch { return [] }
    let width = image.width, height = image.height
    let columns = (detector.results ?? []).prefix(64).filter {
        $0.boundingBox.width * CGFloat(height) > 3 * $0.boundingBox.height * CGFloat(width)
            && ($0.characterBoxes?.count ?? 0) >= 4
    }.sorted { $0.boundingBox.midY > $1.boundingBox.midY }
    guard !columns.isEmpty, let gray = CGContext(data: nil, width: width, height: height,
        bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0)
    else { return [] }
    gray.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    // 行切片引用灰度画布的底层内存，需保证整个扫描期间画布始终存活。
    defer { withExtendedLifetime(gray) {} }
    guard let bytes = gray.data?.assumingMemoryBound(to: UInt8.self) else { return [] }
    var lines = [String]()
    for column in columns.prefix(4) {
        let x0 = (column.topLeft.y + column.bottomLeft.y) * CGFloat(width) / 2
        let x1 = (column.topRight.y + column.bottomRight.y) * CGFloat(width) / 2
        let side = (column.topLeft.y - column.bottomLeft.y) * CGFloat(width)
        let start = column.boundingBox.minX * CGFloat(height)
        let length = column.boundingBox.width * CGFloat(height)
        guard start >= 0, start < CGFloat(height), side >= 14,
              length > 3 * side, abs(x1 - x0) < length * 0.2 else { continue }
        let radius = Int(side * 0.52)
        func center(_ y: Int) -> Int { Int(x0 + (CGFloat(y) - start) * (x1 - x0) / length) }
        func row(_ y: Int) -> UnsafeBufferPointer<UInt8> {
            let x = center(y)
            guard x >= radius, x + radius < width else { return UnsafeBufferPointer(start: nil, count: 0) }
            return UnsafeBufferPointer(start: bytes + y * gray.bytesPerRow + x - radius, count: 2 * radius + 1)
        }
        // 从列内估计前景和底色，减少暗光和拍摄角度对字间留白的影响。
        var bins = [Int](repeating: 0, count: 256), count = 0
        for y in max(0, Int(start))..<min(height, Int(start + length)) {
            for v in row(y) { bins[Int(v)] += 1; count += 1 }
        }
        func percentile(_ target: Int) -> Int {
            var sum = 0
            for i in bins.indices {
                sum += bins[i]
                if sum > target { return i }
            }
            return 255
        }
        let ink = percentile(count / 10), paper = percentile(count * 8 / 10)
        guard paper - ink >= 35 else { continue }
        let threshold = UInt8((ink + paper) / 2)
        var runs = [ClosedRange<Int>]()
        // 检测框可能截掉列首尾，有限延伸后以相邻字间距约束边界。
        for y in max(0, Int(start - 5 * side))..<min(height, Int(start + length + 5 * side)) {
            var dark = 0
            for v in row(y) where v < threshold { dark += 1 }
            guard dark >= max(2, Int(side * 0.04)) else { continue }
            if let last = runs.last, y - last.upperBound <= Int(side * 0.10) {
                runs[runs.count - 1] = last.lowerBound...y
            } else { runs.append(y...y) }
        }
        // 上下结构的单字也可能出现大块留白，只有合并后仍近似方形才连接。
        var joined = [ClosedRange<Int>]()
        for run in runs {
            if let last = joined.last, CGFloat(run.upperBound - last.lowerBound) <= 1.15 * side,
               CGFloat(run.lowerBound - last.upperBound) < 0.3 * side {
                joined[joined.count - 1] = last.lowerBound...run.upperBound
            } else { joined.append(run) }
        }
        var cells = [ClosedRange<Int>]()
        for run in joined where run.count >= Int(side * 0.45) && run.count <= Int(side * 1.55) {
            if let last = cells.last, CGFloat(run.lowerBound - last.upperBound) > side {
                if CGFloat(last.upperBound) > start + length / 2 { break }
                cells.removeAll()
            }
            cells.append(run)
        }
        guard cells.count >= 4, cells.count <= 40,
              let canvas = CGContext(data: nil, width: cells.count * 72 + 32, height: 104,
              bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0)
        else { continue }
        canvas.setFillColor(gray: CGFloat(paper) / 255, alpha: 1)
        canvas.fill(CGRect(x: 0, y: 0, width: canvas.width, height: canvas.height))
        canvas.interpolationQuality = .high
        for (i, cell) in cells.enumerated() {
            let mid = (cell.lowerBound + cell.upperBound) / 2
            let rect = CGRect(x: center(mid) - radius, y: cell.lowerBound - 1, width: radius * 2 + 1, height: cell.count + 2)
            guard let glyph = image.cropping(to: rect) else { continue }
            canvas.draw(glyph, in: CGRect(x: 20 + 72 * i, y: 20, width: 64, height: 64))
        }
        guard let ptr = canvas.data?.assumingMemoryBound(to: UInt8.self) else { continue }
        for i in 0..<(canvas.height * canvas.bytesPerRow) {
            ptr[i] = UInt8(clamping: (Int(ptr[i]) - ink) * 255 / (paper - ink))
        }
        guard let strip = canvas.makeImage() else { continue }
        let request = VNRecognizeTextRequest()
        request.recognitionLanguages = ["zh-Hans", "en-US"]
        do {
            try VNImageRequestHandler(cgImage: strip).perform([request])
        } catch { continue }
        for line in request.results ?? [] {
            guard let candidate = line.topCandidates(1).first else { continue }
            // 只接纳含多个汉字的结果，避免将环境纹理识别成短数字或符号。
            let text = candidate.string
            let han = text.unicodeScalars.filter { (0x3400...0x9fff).contains($0.value) }
            if candidate.confidence >= 0.3 && han.count >= 3 { lines.append(text) }
        }
    }
    return lines
}

func recognize(_ image: CGImage) -> String {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = true
    // 中文优先时易漏读细窄的英文字母，仅对重叠的纯英文行采用英文结果。
    let english = VNRecognizeTextRequest()
    english.recognitionLanguages = ["en-US"]
    english.recognitionLevel = .accurate
    do {
        try VNImageRequestHandler(cgImage: image).perform([request, english])
    } catch { fail(5) }
    let observations = request.results ?? []
    var lines = observations.compactMap {
        line -> String? in
        guard let value = line.topCandidates(1).first?.string else { return nil }
        if value.unicodeScalars.allSatisfy({ $0.isASCII }), value.rangeOfCharacter(from: .letters) != nil,
           let match = english.results?.first(where: {
               let overlap = line.boundingBox.intersection($0.boundingBox)
               return !overlap.isNull && overlap.width * overlap.height > 0.7 * line.boundingBox.width * line.boundingBox.height
           }) {
            return match.topCandidates(1).first?.string ?? value
        }
        return value
    }
    // 仅在无文字或所有已有行都呈竖排时补识别，横排不增加请求，也不替换已有结果。
    if observations.allSatisfy({
        $0.boundingBox.height * CGFloat(image.height) > 3 * $0.boundingBox.width * CGFloat(image.width)
    }) {
        for text in verticalText(image) where !lines.contains(text) {
            lines.append(text)
        }
    }
    return lines.joined(separator: "\n")
}

// 系统解码器的缓存不受 JS 堆限制，单独监测峰值并在宿主退出后停止。
let watchdog = DispatchSource.makeTimerSource(queue: .global())
watchdog.schedule(deadline: .now(), repeating: .milliseconds(200))
watchdog.setEventHandler {
    var stats = rusage()
    var input = pollfd(fd: STDIN_FILENO, events: Int16(POLLHUP), revents: 0)
    if getppid() == 1 || (poll(&input, 1, 0) > 0 && input.revents & Int16(POLLHUP) != 0) { fail(5) }
    if getrusage(RUSAGE_SELF, &stats) == 0 && stats.ru_maxrss > 1200000000 { fail(6) }
}
watchdog.resume()

let url = URL(fileURLWithPath: CommandLine.arguments[1])
var parts = [Part]()
var bytes = 0
func add(_ loc: String, _ text: String) {
    bytes += text.utf8.count
    if bytes > 4000000 { fail(4) }
    parts.append(Part(loc: loc, text: text))
}
if url.pathExtension.lowercased() == "pdf" {
    guard let doc = PDFDocument(url: url) else { fail(2) }
    if doc.isLocked || !doc.allowsCopying { fail(3) }
    if doc.pageCount > 100 { fail(4) }
    for index in 0..<doc.pageCount {
        // 每页释放渲染缓存，避免扫描件随页数累积位图。
        autoreleasepool {
            guard let page = doc.page(at: index) else { fail(2) }
            let loc = "第 \(index + 1) 页"
            let text = page.string ?? ""
            if text.rangeOfCharacter(from: .alphanumerics) != nil {
                add(loc, text)
                return
            }
            let size = page.bounds(for: .cropBox).size
            let scale = 3200 / max(size.width, size.height)
            guard scale.isFinite, size.width > 0, size.height > 0,
                  let bitmap = page.thumbnail(of: CGSize(width: size.width * scale, height: size.height * scale), for: .cropBox).cgImage(forProposedRect: nil, context: nil, hints: nil)
            else { fail(2) }
            add(loc + " · OCR", recognize(bitmap))
        }
    }
} else {
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let kind = CGImageSourceGetType(source) as String?, ["public.png", "public.jpeg"].contains(kind),
          let meta = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let w = meta[kCGImagePropertyPixelWidth] as? Double,
          let h = meta[kCGImagePropertyPixelHeight] as? Double else { fail(2) }
    if w * h > 60000000 { fail(4) }
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 3200]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { fail(2) }
    add("图片 · OCR", recognize(image))
}
FileHandle.standardOutput.write(try JSONEncoder().encode(parts))
