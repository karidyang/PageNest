import Foundation
import PDFKit
import Vision
import ImageIO

struct Part: Codable {
    let loc: String
    let text: String
}

func fail(_ code: Int32) -> Never { exit(code) }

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
    return (request.results ?? []).compactMap {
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
    }.joined(separator: "\n")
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
