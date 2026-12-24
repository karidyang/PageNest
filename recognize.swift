import Foundation
import PDFKit
import Vision
import ImageIO

struct Part: Codable {
    let loc: String
    let text: String
    let source: String
    let page: Int?
    let box: [CGFloat]?
    let partial: Bool
}
struct Line {
    let text: String
    let box: [CGFloat]?
}
func displayBox(_ r: CGRect) -> [CGFloat]? {
    guard r.width > 0, r.height > 0, r.minX >= 0, r.maxX <= 1, r.minY >= 0, r.maxY <= 1 else { return nil }
    return [r.minX, 1-r.maxY, r.maxX, 1-r.minY]
}

// Vision 在倒置汉字上会扩大候选框。先在原始裁剪方向识别，再与文字层统一到显示坐标。
func rotatedBox(_ box: [CGFloat]?, _ degrees: Int) -> [CGFloat]? {
    guard let b = box else { return nil }
    switch (degrees % 360 + 360) % 360 {
    case 0: return b
    case 90: return [1-b[3], b[0], 1-b[1], b[2]]
    case 180: return [1-b[2], 1-b[3], 1-b[0], 1-b[1]]
    case 270: return [b[1], 1-b[2], b[3], 1-b[0]]
    default: return nil
    }
}
// PDFKit 的行框含字体上下留白，Vision 的框靠近墨迹。只在白底且边缘没有截字时
// 以同一张位图测量两者的实际字形范围，背景或边界不可靠就保留原框。
func inkBox(_ box: [CGFloat]?, image: CGImage, rotation: Int) -> [CGFloat]? {
    guard let b = rotatedBox(box, -rotation) else { return box }
    let w = CGFloat(image.width), h = CGFloat(image.height)
    let region = CGRect(x: b[0]*w, y: b[1]*h, width: (b[2]-b[0])*w, height: (b[3]-b[1])*h).integral
    let margin = min(20, max(3, (min(region.width, region.height) * 0.25).rounded()))
    let padded = region.insetBy(dx: -margin, dy: -margin)
    guard padded.width * padded.height <= 1_500_000,
          CGRect(x: 0,y: 0,width: w,height: h).contains(padded),
          let piece = image.cropping(to: padded),
          let ctx = CGContext(data: nil, width: piece.width, height: piece.height,
            bitsPerComponent: 8, bytesPerRow: piece.width, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0),
          let pixels = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return box }
    defer { withExtendedLifetime(ctx) {} }
    ctx.draw(piece, in: CGRect(x: 0,y: 0,width: piece.width,height: piece.height))
    var x0 = piece.width, y0 = piece.height, x1 = 0, y1 = 0
    for y in 0..<piece.height {
        for x in 0..<piece.width {
            let v = pixels[y*piece.width+x]
            if x == 0 || y == 0 || x == piece.width-1 || y == piece.height-1 {
                if v < 240 { return box }
            } else if v < 230 {
                x0 = min(x0,x); x1 = max(x1,x+1)
                y0 = min(y0,y); y1 = max(y1,y+1)
            }
        }
    }
    guard CGFloat(x1-x0) >= region.width*0.45, CGFloat(y1-y0) >= region.height*0.45 else { return box }
    return rotatedBox([(padded.minX+CGFloat(x0))/w, (padded.minY+CGFloat(y0))/h,
                       (padded.minX+CGFloat(x1))/w, (padded.minY+CGFloat(y1))/h], rotation)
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
        request.revision = VNRecognizeTextRequestRevision3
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

// 由调用方明确持有输入缓冲，避免每页隐式转换另建长期驻留的像素副本。
func inputBuffer(_ image: CGImage) -> CVPixelBuffer? {
    var output: CVPixelBuffer?
    let width = image.width, height = image.height
    guard CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, nil, &output) == kCVReturnSuccess,
          let pixels = output, CVPixelBufferLockBaseAddress(pixels, []) == kCVReturnSuccess else { return nil }
    defer { CVPixelBufferUnlockBaseAddress(pixels, []) }
    guard let address = CVPixelBufferGetBaseAddress(pixels),
          let ctx = CGContext(data: address, width: width, height: height, bitsPerComponent: 8,
                        bytesPerRow: CVPixelBufferGetBytesPerRow(pixels), space: CGColorSpaceCreateDeviceRGB(),
                        bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue)
    else { return nil }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return pixels
}

func recognize(_ image: CGImage, pdf: Bool = false) -> [Line]? {
    let request = VNRecognizeTextRequest()
    request.revision = VNRecognizeTextRequestRevision3
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = true
    // 中文优先时易漏读细窄的英文字母，仅对重叠的纯英文行采用英文结果。
    let english = VNRecognizeTextRequest()
    english.revision = VNRecognizeTextRequestRevision3
    english.recognitionLanguages = ["en-US"]
    english.recognitionLevel = .accurate
    do {
        // 两种语言串行进入 Vision，避免两个请求同时初始化本机词典。
        let handler: VNImageRequestHandler
        if pdf {
            guard let pixels = inputBuffer(image) else { return nil }
            handler = VNImageRequestHandler(cvPixelBuffer: pixels)
        } else {
            handler = VNImageRequestHandler(cgImage: image)
        }
        try handler.perform([request])
        try handler.perform([english])
    } catch { return nil }
    let observations = request.results ?? []
    // 行框可能包含页外留白，直接截断会伪造位置。仅在独立检测的字形范围完整且唯一时采用它。
    lazy var glyphs: [CGRect] = {
        let detector = VNDetectTextRectanglesRequest()
        detector.reportCharacterBoxes = true
        do { try VNImageRequestHandler(cgImage: image).perform([detector]) } catch { return [] }
        return (detector.results ?? []).compactMap { row in
            guard let boxes = row.characterBoxes, !boxes.isEmpty else { return nil }
            let bounds = boxes.reduce(CGRect.null) { $0.union($1.boundingBox) }
            return displayBox(bounds) == nil ? nil : bounds
        }
    }()
    func verifiedBox(_ r: CGRect) -> [CGFloat]? {
        if let box = displayBox(r) { return box }
        guard r.width > 0, r.height > 0 else { return nil }
        let candidates = glyphs.filter {
            r.contains($0) && $0.width >= r.width * 0.85 && $0.height >= r.height * 0.65
        }
        return candidates.count == 1 ? displayBox(candidates[0]) : nil
    }
    var lines = observations.compactMap {
        line -> Line? in
        guard let value = line.topCandidates(1).first?.string else { return nil }
        if value.unicodeScalars.allSatisfy({ $0.isASCII }), value.rangeOfCharacter(from: .letters) != nil,
           let match = english.results?.first(where: {
               let overlap = line.boundingBox.intersection($0.boundingBox)
               return !overlap.isNull && overlap.width * overlap.height > 0.7 * line.boundingBox.width * line.boundingBox.height
           }) {
            return Line(text: match.topCandidates(1).first?.string ?? value, box: verifiedBox(line.boundingBox))
        }
        return Line(text: value, box: verifiedBox(line.boundingBox))
    }
    // 仅在无文字或所有已有行都呈竖排时补识别，横排不增加请求，也不替换已有结果。
    if observations.allSatisfy({
        $0.boundingBox.height * CGFloat(image.height) > 3 * $0.boundingBox.width * CGFloat(image.width)
    }) {
        for text in verticalText(image) where !lines.contains(where: { $0.text == text }) {
            lines.append(Line(text: text, box: nil))
        }
    }
    return lines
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
func add(_ loc: String, _ text: String, _ source: String, _ page: Int?, _ box: [CGFloat]?, _ partial: Bool = false) {
    bytes += text.utf8.count
    if bytes > 4000000 { fail(4) }
    parts.append(Part(loc: loc, text: text, source: source, page: page, box: box, partial: partial))
}
if url.pathExtension.lowercased() == "pdf" {
    guard let doc = PDFDocument(url: url) else { fail(2) }
    if doc.isLocked || !doc.allowsCopying { fail(3) }
    if doc.pageCount > 100 { fail(7) }
    for index in 0..<doc.pageCount {
        // 每页释放渲染缓存，避免扫描件随页数累积位图。
        autoreleasepool {

            let loc = "第 \(index + 1) 页"
            // 空标记不入全文表，仅让调用方知道本页缺区，避免丢掉其他已核页。
            func missing() { add(loc + " · 缺区", "", "ocr", index+1, nil, true) }
            guard let page = doc.page(at: index), let ref = page.pageRef else { missing(); return }
            let crop = ref.getBoxRect(.cropBox)
            guard crop.width > 0, crop.height > 0 else { missing(); return }
            let rotated = page.rotation % 180 != 0
            let size = rotated ? CGSize(width: crop.height, height: crop.width) : crop.size
            let transform = ref.getDrawingTransform(.cropBox, rect: CGRect(origin: .zero, size: size), rotate: 0, preserveAspectRatio: true)
            var electronic = [Line]()
            if page.numberOfCharacters > 0, let selection = page.selection(for: NSRange(location: 0, length: page.numberOfCharacters)) {
                for line in selection.selectionsByLine() {
                    guard let text = line.string, !text.isEmpty else { continue }
                    let rect = line.bounds(for: page).applying(transform)
                    let box = displayBox(CGRect(x: rect.minX/size.width, y: rect.minY/size.height, width: rect.width/size.width, height: rect.height/size.height))
                    electronic.append(Line(text: text, box: box))
                }
            }
            // 文字层可能仅有页码或水印，整页补识别才能覆盖内联图像与嵌套表单。
            let rotation = page.rotation
            page.rotation = 0
            defer { page.rotation = rotation }
            let scale = 3200 / max(crop.width, crop.height)
            guard scale.isFinite, size.width > 0, size.height > 0,
                  let bitmap = page.thumbnail(of: CGSize(width: crop.width * scale, height: crop.height * scale), for: .cropBox).cgImage(forProposedRect: nil, context: nil, hints: nil)
            else {
                for line in electronic { add(loc, line.text, "text", index+1, line.box, true) }
                missing()
                return
            }
            for line in electronic {
                add(loc, line.text, "text", index+1, inkBox(line.box, image: bitmap, rotation: rotation), line.box == nil)
            }
            guard let observed = recognize(bitmap, pdf: true) else { missing(); return }
            var resources: CGPDFDictionaryRef?, objects: CGPDFDictionaryRef?
            let embedded = ref.dictionary.map { CGPDFDictionaryGetDictionary($0, "Resources", &resources) } == true &&
                resources.map { CGPDFDictionaryGetDictionary($0, "XObject", &objects) } == true &&
                objects.map { CGPDFDictionaryGetCount($0) > 0 } == true
            if (embedded || electronic.isEmpty) && observed.allSatisfy({ row in
                electronic.contains(where: { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == row.text })
            }) { missing() }
            for line in observed {
                add(loc + " · OCR", line.text, "ocr", index+1, rotatedBox(inkBox(line.box, image: bitmap, rotation: 0), rotation))
            }
        }
    }
} else {
    var longEdge = false
    // ImageIO 可能在返回尺寸前拒绝超长边，先在固定预算内检查 PNG 头和 JPEG 帧头。
    if let handle = try? FileHandle(forReadingFrom: url) {
        defer { try? handle.close() }
        if let data = try? handle.read(upToCount: 65536) {
            let b = [UInt8](data)
            func value(_ offset: Int, _ length: Int) -> Int {
                b[offset..<(offset+length)].reduce(0) { $0*256+Int($1) }
            }
            func dimensions(_ w: Int, _ h: Int) {
                guard w > 0, h > 0 else { fail(2) }
                if w > 60000000 / h { fail(8) }
                longEdge = max(w,h) > 65535
            }
            if b.count >= 24, b.starts(with: [137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82]) {
                dimensions(value(16,4),value(20,4))
            } else if b.starts(with: [255,216]) {
                var i = 2
                while i+9 <= b.count && b[i] == 255 {
                    if b[i+1] == 255 { i += 1; continue }
                    let code = b[i+1], length = value(i+2,2)
                    if length < 2 || code == 218 || code == 217 { break }
                    if (192...207).contains(code) && ![196,200,204].contains(code) && length >= 8 {
                        dimensions(value(i+7,2),value(i+5,2))
                        break
                    }
                    i += 2+length
                }
            }
        }
    }
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          let kind = CGImageSourceGetType(source) as String?, ["public.png", "public.jpeg"].contains(kind),
          let meta = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let w = meta[kCGImagePropertyPixelWidth] as? Double,
          let h = meta[kCGImagePropertyPixelHeight] as? Double else { fail(longEdge ? 9 : 2) }
    if w * h > 60000000 { fail(8) }
    let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 3200]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { fail(longEdge ? 9 : 2) }
    guard let observed = recognize(image) else { fail(5) }
    for line in observed { add("图片 · OCR", line.text, "ocr", nil, line.box) }
}
FileHandle.standardOutput.write(try JSONEncoder().encode(parts))
