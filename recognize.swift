import Foundation
import PDFKit
import Vision
import ImageIO
import CryptoKit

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

// 同一张图可以在不同位置反复绘制。资源字典只能解释 Do，不能代替实际绘制次数。
private final class PDFDrawings {
    struct State {
        var transform: CGAffineTransform
        var clip: CGRect
        var exact = true
        var fontSize: CGFloat = 0
        var horizontalScale: CGFloat = 1
        var spaceWidth: CGFloat?
        var wordSpacing: CGFloat = 0
        var characterSpacing: CGFloat = 0
    }
    struct ImageDraw {
        let rect: CGRect
        let pixelWidth: Int
        let pixelHeight: Int
    }
    var state: State
    var stack = [State]()
    var rectangle: CGRect?
    var complex = false
    var clipping = false
    var pathHasCurve = false
    var pathCurveCount = 0
    var pathHasDiagonal = false
    var pathLineSegments = 0
    var pathSubpaths = 0
    var pathBounds = CGRect.null
    var currentPoint: CGPoint?
    var glyphFilledPaths = 0
    // 持久页级标记：仅在出现密集转曲文字（text_as_path）或超量复杂矢量轮廓时触发整页 OCR；
    // 独立局部矢量图形（圆章/徽标/电子签名）记入 vectorRegions 走局部裁剪 + SHA-256 缓存，避免 30 页办公 PDF 退化。
    var hasComplexVectorPath = false
    var vectorRegions = [CGRect]()
    var glyphBoxes = [CGRect]()
    var smallFilledRects = [CGRect]()
    var regions = [CGRect]()
    var imageDraws = [ImageDraw]()
    typealias Placement = (origin: CGPoint, advance: CGFloat, after: Int?, spaced: Bool)
    // 相邻 Tj、TJ 共用文字矩阵。只在同一定位内累计，避免把前一行的调整给下一行。
    private struct Run {
        var origin: CGPoint?
        var adjustment: CGFloat = 0
        var spaced = false
        var count = 0
        var simple = true
    }
    private var run = Run()
    var placements = [Placement]()
    private var elementBudget = 65536
    private var byteBudget = 4_000_000
    private var textMatrix: CGAffineTransform? {
        didSet { run = Run() }
    }
    // 空显示指令不消费定位。纯调整只移动下次起点，不能凭空产生分栏依据。
    private var pending: CGFloat?
    private(set) var textLimit = false
    var unknown = false
    var budget = 4096
    var forms = 128
    var depth = 0
    let fallbackResources: CGPDFDictionaryRef?

    init(_ crop: CGRect, resources: CGPDFDictionaryRef? = nil) {
        state = State(transform: .identity, clip: crop)
        fallbackResources = resources
    }

    static func owner(_ p: UnsafeMutableRawPointer?) -> PDFDrawings {
        Unmanaged<PDFDrawings>.fromOpaque(p!).takeUnretainedValue()
    }
    func numbers(_ s: CGPDFScannerRef, _ n: Int) -> [CGFloat]? {
        var values = [CGFloat](repeating: 0, count: n)
        for i in values.indices.reversed() {
            guard CGPDFScannerPopNumber(s, &values[i]), values[i].isFinite else {
                unknown = true
                return nil
            }
        }
        return values
    }
    func concatenate(_ v: [CGFloat]) {
        let t = CGAffineTransform(a: v[0], b: v[1], c: v[2], d: v[3], tx: v[4], ty: v[5])
        state.transform = t.concatenating(state.transform)
    }
    func bounds(_ r: CGRect) -> CGRect {
        let t = state.transform
        // 斜切和任意角度的包围盒不能充当真实裁剪区。
        if !(t.b == 0 && t.c == 0 || t.a == 0 && t.d == 0) { state.exact = false }
        let b = r.applying(t)
        guard [b.minX, b.minY, b.maxX, b.maxY].allSatisfy({ $0.isFinite }) else {
            unknown = true
            return .null
        }
        return b
    }
    func recordPoint(_ pt: CGPoint) {
        let p = pt.applying(state.transform)
        guard p.x.isFinite, p.y.isFinite else { return }
        let r = CGRect(x: p.x, y: p.y, width: 0, height: 0)
        pathBounds = pathBounds.isNull ? r : pathBounds.union(r)
    }
    func endPath(painted: Bool, filled: Bool) {
        if clipping {
            if let r = rectangle, !complex { state.clip = state.clip.intersection(r) } else { state.exact = false }
        }
        if painted {
            let isComplex = pathHasCurve
                || (filled && (pathHasDiagonal || pathLineSegments > 4 || pathSubpaths > 1))
                || (pathHasDiagonal && pathLineSegments >= 3)
            let rawBox = pathBounds.isNull ? (rectangle ?? .null) : pathBounds
            let pb = rawBox.isNull ? CGRect.null : rawBox.intersection(state.clip)
            if isComplex {
                if !pb.isNull && !pb.isEmpty {
                    // 1) 普通圆角矩形卡片/表格边框（单子路径、<=4 条圆角弧 + >=2 条直边、无斜线）：直接跳过。
                    let isRoundedRectFrame = pathSubpaths <= 1 && pathHasCurve && pathCurveCount <= 4
                        && !pathHasDiagonal && pathLineSegments >= 2
                        && (!filled || pb.width > 60 || pb.height > 30)
                    // 2) 简单单段/折线描边箭头或流程图连线：直接跳过。
                    let isSimpleStrokedArrow = !filled && !pathHasCurve && pathSubpaths <= 1 && pathLineSegments <= 4
                    if !isRoundedRectFrame && !isSimpleStrokedArrow {
                        if filled && max(pb.width, pb.height) <= 48 && pb.width >= 0.3 && pb.height >= 0.3 {
                            glyphFilledPaths += 1
                            if glyphFilledPaths >= 16 {
                                hasComplexVectorPath = true
                            } else if glyphBoxes.count < 64 {
                                // 不再因 width/height < 6pt 丢弃 8pt 字形或窄笔画（如 I/l/1），统一送整词聚类。
                                glyphBoxes.append(pb)
                            }
                        } else if filled && (pathSubpaths >= 6 || pathCurveCount >= 16 || pathLineSegments >= 24) {
                            // 复合多子路径填充轮廓（整词转曲文字）
                            hasComplexVectorPath = true
                        } else if pb.width >= 8 && pb.height >= 8 && pb.width <= 320 && pb.height <= 320 {
                            // 局部有界矢量图（圆章、徽标、电子签名等）交由局部裁剪 + SHA-256 缓存处理
                            if vectorRegions.count < 64 {
                                vectorRegions.append(pb)
                            } else {
                                hasComplexVectorPath = true
                            }
                        } else if (pathSubpaths >= 4 || pathCurveCount >= 12) && (pb.width > 320 || pb.height > 320) {
                            hasComplexVectorPath = true
                        }
                    }
                }
            } else if filled && !pb.isNull && !pb.isEmpty
                && pb.width >= 0.4 && pb.width <= 14 && pb.height >= 2.5 && pb.height <= 48
                && pb.height >= pb.width * 1.1 && smallFilledRects.count < 128 {
                // 记录无曲线/无斜线的窄竖条填充轮廓（如 Arial/Helvetica 字母 I/l/1），仅在紧邻真实字形时并入整词聚类。
                smallFilledRects.append(pb)
            }
        }
        rectangle = nil
        complex = false
        clipping = false
        pathHasCurve = false
        pathCurveCount = 0
        pathHasDiagonal = false
        pathLineSegments = 0
        pathSubpaths = 0
        pathBounds = .null
        currentPoint = nil
    }
    func draw(_ scanner: CGPDFScannerRef) {
        let parent = CGPDFScannerGetContentStream(scanner)
        var name: UnsafePointer<CChar>?
        var stream: CGPDFStreamRef?
        var type: UnsafePointer<CChar>?
        guard CGPDFScannerPopName(scanner, &name), let name = name,
            let obj = CGPDFContentStreamGetResource(parent, "XObject", name),
            CGPDFObjectGetValue(obj, .stream, &stream), let stream = stream,
            let dict = CGPDFStreamGetDictionary(stream), CGPDFDictionaryGetName(dict, "Subtype", &type), let type = type
        else {
            unknown = true
            return
        }
        if strcmp(type, "Image") == 0 {
            // 缺尺寸或空流的坏图可能只渲染出白底，不能降级成装饰图。
            var pixelW: CGPDFInteger = 0
            var pixelH: CGPDFInteger = 0
            var streamLen: CGPDFInteger = 0
            guard CGPDFDictionaryGetInteger(dict, "Width", &pixelW), pixelW > 0,
                  CGPDFDictionaryGetInteger(dict, "Height", &pixelH), pixelH > 0,
                  CGPDFDictionaryGetInteger(dict, "Length", &streamLen), streamLen > 0 else {
                unknown = true
                return
            }
            let r = bounds(CGRect(x: 0, y: 0, width: 1, height: 1)).intersection(state.clip)
            if !r.isEmpty {
                if regions.count >= 256 {
                    unknown = true
                } else {
                    // 非矩形裁剪（如圆角/圆形红章）与旋转矩阵下的轴对齐包围盒仍是可见区域的超集，无需误判 unknown。
                    regions.append(r)
                    imageDraws.append(ImageDraw(rect: r, pixelWidth: Int(pixelW), pixelHeight: Int(pixelH)))
                }
            }
            return
        }
        // Form 内的矩阵和裁剪不能泄漏到外层；损坏或递归引用只允许有限展开。
        guard strcmp(type, "Form") == 0, depth < 8, forms > 0 else {
            unknown = true
            return
        }
        forms -= 1
        let saved = (state, stack, rectangle, complex, clipping, pathHasCurve, pathCurveCount, pathHasDiagonal, pathLineSegments, pathSubpaths, pathBounds, currentPoint)
        defer { (state, stack, rectangle, complex, clipping, pathHasCurve, pathCurveCount, pathHasDiagonal, pathLineSegments, pathSubpaths, pathBounds, currentPoint) = saved }
        stack = []
        rectangle = nil
        complex = false
        clipping = false
        pathHasCurve = false
        pathCurveCount = 0
        pathHasDiagonal = false
        pathLineSegments = 0
        pathSubpaths = 0
        pathBounds = .null
        currentPoint = nil
        func array(_ key: String, _ count: Int) -> [CGFloat]? {
            var a: CGPDFArrayRef?
            guard CGPDFDictionaryGetArray(dict, key, &a), let a = a, CGPDFArrayGetCount(a) == count else { return nil }
            var v = [CGFloat](repeating: 0, count: count)
            for i in v.indices where !CGPDFArrayGetNumber(a, i, &v[i]) || !v[i].isFinite { return nil }
            return v
        }
        if CGPDFDictionaryGetObject(dict, "Matrix", nil) {
            guard let m = array("Matrix", 6) else {
                unknown = true
                return
            }
            concatenate(m)
        }
        guard let b = array("BBox", 4) else {
            unknown = true
            return
        }
        let clip = bounds(CGRect(x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1]))
        state.clip = state.clip.intersection(clip)
        var resources: CGPDFDictionaryRef?
        if CGPDFDictionaryGetObject(dict, "Resources", nil) {
            guard CGPDFDictionaryGetDictionary(dict, "Resources", &resources), resources != nil else {
                unknown = true
                return
            }
        } else {
            resources = fallbackResources
        }
        guard let effectiveResources = resources else {
            unknown = true
            return
        }
        let child = CGPDFContentStreamCreateWithStream(stream, effectiveResources, parent)
        defer { CGPDFContentStreamRelease(child) }
        scan(child)
    }

    // 简单字体的空格宽度按 PDF 的千分之一字身计算。复合字体和自定义编码
    // 不能假定字节 32 表示空格，缺少依据时不推测可见字的起点。
    private static func spaceWidth(_ scanner: CGPDFScannerRef) -> CGFloat? {
        var key, subtype, encoding, base: UnsafePointer<CChar>?
        var font: CGPDFDictionaryRef?
        let resources = CGPDFScannerGetContentStream(scanner)
        guard CGPDFScannerPopName(scanner, &key), let key,
              let obj = CGPDFContentStreamGetResource(resources, "Font", key),
              CGPDFObjectGetValue(obj, .dictionary, &font), let font,
              CGPDFDictionaryGetName(font, "Subtype", &subtype), let subtype,
              ["Type1", "TrueType", "MMType1"].contains(String(cString: subtype)) else { return nil }
        var entry: CGPDFObjectRef?
        if CGPDFDictionaryGetObject(font, "Encoding", &entry) {
            guard CGPDFDictionaryGetName(font, "Encoding", &encoding), let encoding,
                  ["WinAnsiEncoding", "MacRomanEncoding", "StandardEncoding"].contains(String(cString: encoding))
            else { return nil }
        }
        if CGPDFDictionaryGetObject(font, "Widths", &entry) {
            var widths: CGPDFArrayRef?
            var first: CGPDFInteger = 0
            var width: CGFloat = 0
            guard CGPDFDictionaryGetInteger(font, "FirstChar", &first), (0...32).contains(first),
                  CGPDFDictionaryGetArray(font, "Widths", &widths), let widths,
                  CGPDFArrayGetNumber(widths, 32 - first, &width), width.isFinite, width >= 0 else { return nil }
            return width / 1000
        }
        // PDF 标准西文字体可以省略 Widths，采用其公开 AFM 中 space 的 WX。
        guard strcmp(subtype, "Type1") == 0, CGPDFDictionaryGetName(font, "BaseFont", &base), let base else { return nil }
        switch String(cString: base) {
        case "Helvetica", "Helvetica-Bold", "Helvetica-Oblique", "Helvetica-BoldOblique": return 0.278
        case "Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic": return 0.25
        case "Courier", "Courier-Bold", "Courier-Oblique", "Courier-BoldOblique": return 0.6
        default: return nil
        }
    }

    // PDFKit 折叠词内空白。仅有定位或数值调整时没有字形，不能据此切断可查短语。
    private func show(_ scanner: CGPDFScannerRef, array: Bool) {
        guard let matrix = textMatrix, !textLimit else { return }
        let transform = matrix.concatenating(state.transform)
        func invalidate() { textMatrix = nil; pending = nil; textLimit = true }
        func display(_ string: CGPDFStringRef) {
            let length = CGPDFStringGetLength(string)
            guard length > 0 else { return }
            guard length <= byteBudget, let bytes = CGPDFStringGetBytePtr(string) else { invalidate(); return }
            byteBudget -= length
            let buffer = UnsafeBufferPointer(start: bytes, count: length)
            let first = buffer.firstIndex(where: { $0 > 32 }) ?? length
            // 缩进可能跨多个字符串和绘制指令。空白只推进尚未消费的定位，
            // 等真正出现字形才登记，避免把空绘制误作另一栏。
            if first > 0, let offset = pending {
                if let width = state.spaceWidth, buffer.prefix(first).allSatisfy({ $0 == 32 }) {
                    let step = (width * state.fontSize + state.wordSpacing + state.characterSpacing) * state.horizontalScale
                    let next = offset + CGFloat(first) * step
                    guard next.isFinite else { invalidate(); return }
                    pending = next
                } else {
                    pending = nil
                }
            }
            guard first < length else { run.spaced = true; return }
            guard placements.count < 4096 else { invalidate(); return }
            let simple = buffer.allSatisfy { $0 >= 32 && $0 < 127 }
            if let origin = run.origin {
                let dx = run.adjustment * transform.a
                guard dx.isFinite else { invalidate(); return }
                if dx > 0, transform.b == 0 {
                    // 空格被 PDFKit 折叠后，只有单字节可核的前缀才可按字数对齐。
                    let offset = run.simple && simple ? run.count : nil
                    placements.append((origin, dx, offset, run.spaced || first > 0))
                }
            } else if let offset = pending {
                let origin = CGPoint(x: offset, y: 0).applying(transform)
                if state.clip.contains(origin) {
                    placements.append((origin, 0, nil, false))
                    run.origin = origin
                }
            }
            pending = nil
            run.adjustment = 0
            run.spaced = buffer.last == 32
            run.simple = run.simple && simple
            run.count += buffer.reduce(0) { $0 + ($1 > 32 ? 1 : 0) }
        }
        if !array {
            var string: CGPDFStringRef?
            guard CGPDFScannerPopString(scanner, &string), let string else { invalidate(); return }
            display(string)
            return
        }
        var ref: CGPDFArrayRef?
        guard CGPDFScannerPopArray(scanner, &ref), let ref else { invalidate(); return }
        let count = CGPDFArrayGetCount(ref)
        guard count <= elementBudget else { invalidate(); return }
        elementBudget -= count
        // 各段按当时的字号及水平缩放换算，只有后续实际字形才会消费位移。
        let unit = -state.fontSize * state.horizontalScale / 1000
        for i in 0..<count {
            var value: CGFloat = 0
            if CGPDFArrayGetNumber(ref, i, &value) {
                let next = (pending ?? run.adjustment) + value * unit
                guard next.isFinite else { invalidate(); return }
                if pending != nil { pending = next } else { run.adjustment = next }
            } else {
                var string: CGPDFStringRef?
                guard CGPDFArrayGetString(ref, i, &string), let string else { invalidate(); return }
                display(string)
                if textLimit { return }
            }
        }
    }

    func scan(_ content: CGPDFContentStreamRef) {
        guard let table = CGPDFOperatorTableCreate() else {
            unknown = true
            return
        }
        let outerText = (textMatrix, pending, run)
        textMatrix = nil
        pending = nil
        defer { (textMatrix, pending, run) = outerText }
        depth += 1
        defer {
            depth -= 1
            CGPDFOperatorTableRelease(table)
        }
        CGPDFOperatorTableSetCallback(table, "BT") { _, p in
            let d = PDFDrawings.owner(p)
            d.textMatrix = .identity
            d.pending = 0
        }
        CGPDFOperatorTableSetCallback(table, "Tm") { s, p in
            let d = PDFDrawings.owner(p)
            guard let v = d.numbers(s, 6) else { d.textMatrix = nil; return }
            d.textMatrix = CGAffineTransform(a: v[0], b: v[1], c: v[2], d: v[3], tx: v[4], ty: v[5])
            d.pending = 0
        }
        for op in ["Td", "TD"] {
            CGPDFOperatorTableSetCallback(table, op) { s, p in
                let d = PDFDrawings.owner(p)
                guard let v = d.numbers(s, 2) else { d.textMatrix = nil; return }
                d.textMatrix = d.textMatrix?.translatedBy(x: v[0], y: v[1])
                d.pending = 0
            }
        }
        for op in ["T*", "'", "\"", "ET"] {
            CGPDFOperatorTableSetCallback(table, op) { _, p in PDFDrawings.owner(p).textMatrix = nil }
        }
        CGPDFOperatorTableSetCallback(table, "Tf") { s, p in
            var size: CGFloat = 0
            let d = PDFDrawings.owner(p)
            d.state.spaceWidth = nil
            guard CGPDFScannerPopNumber(s, &size), size.isFinite else { d.textMatrix = nil; return }
            d.state.fontSize = size
            d.state.spaceWidth = PDFDrawings.spaceWidth(s)
        }
        CGPDFOperatorTableSetCallback(table, "Tw") { s, p in
            var value: CGFloat = 0
            if CGPDFScannerPopNumber(s, &value) { PDFDrawings.owner(p).state.wordSpacing = value }
        }
        CGPDFOperatorTableSetCallback(table, "Tc") { s, p in
            var value: CGFloat = 0
            if CGPDFScannerPopNumber(s, &value) { PDFDrawings.owner(p).state.characterSpacing = value }
        }
        CGPDFOperatorTableSetCallback(table, "Tz") { s, p in
            var scale: CGFloat = 0
            if CGPDFScannerPopNumber(s, &scale) { PDFDrawings.owner(p).state.horizontalScale = scale / 100 }
        }
        CGPDFOperatorTableSetCallback(table, "Tj") { s, p in PDFDrawings.owner(p).show(s, array: false) }
        CGPDFOperatorTableSetCallback(table, "TJ") { s, p in PDFDrawings.owner(p).show(s, array: true) }
        CGPDFOperatorTableSetCallback(table, "q") { _, p in
            let d = PDFDrawings.owner(p)
            guard d.stack.count < 128 else {
                d.unknown = true
                return
            }
            d.stack.append(d.state)
        }
        CGPDFOperatorTableSetCallback(table, "Q") { _, p in
            let d = PDFDrawings.owner(p)
            guard let previous = d.stack.popLast() else {
                d.unknown = true
                return
            }
            if d.state.transform != previous.transform { d.textMatrix = nil }
            d.state = previous
        }
        CGPDFOperatorTableSetCallback(table, "cm") { s, p in
            let d = PDFDrawings.owner(p)
            d.textMatrix = nil
            if let v = d.numbers(s, 6) { d.concatenate(v) }
        }
        CGPDFOperatorTableSetCallback(table, "re") { s, p in
            let d = PDFDrawings.owner(p)
            if d.rectangle != nil { d.complex = true }
            if let v = d.numbers(s, 4) {
                let r = d.bounds(CGRect(x: v[0], y: v[1], width: v[2], height: v[3]))
                d.rectangle = r
                if !r.isNull { d.pathBounds = d.pathBounds.isNull ? r : d.pathBounds.union(r) }
            }
        }
        CGPDFOperatorTableSetCallback(table, "m") { s, p in
            let d = PDFDrawings.owner(p)
            d.complex = true
            d.pathSubpaths += 1
            if let v = d.numbers(s, 2) {
                let pt = CGPoint(x: v[0], y: v[1])
                d.recordPoint(pt)
                d.currentPoint = pt
            }
        }
        CGPDFOperatorTableSetCallback(table, "l") { s, p in
            let d = PDFDrawings.owner(p)
            d.complex = true
            d.pathLineSegments += 1
            if let v = d.numbers(s, 2) {
                let next = CGPoint(x: v[0], y: v[1])
                d.recordPoint(next)
                if let prev = d.currentPoint, abs(next.x - prev.x) > 0.01 && abs(next.y - prev.y) > 0.01 {
                    d.pathHasDiagonal = true
                }
                d.currentPoint = next
            }
        }
        CGPDFOperatorTableSetCallback(table, "c") { s, p in
            let d = PDFDrawings.owner(p)
            d.complex = true
            d.pathHasCurve = true
            d.pathCurveCount += 1
            if let v = d.numbers(s, 6) {
                d.recordPoint(CGPoint(x: v[0], y: v[1]))
                d.recordPoint(CGPoint(x: v[2], y: v[3]))
                let next = CGPoint(x: v[4], y: v[5])
                d.recordPoint(next)
                d.currentPoint = next
            }
        }
        for op in ["v", "y"] {
            CGPDFOperatorTableSetCallback(table, op) { s, p in
                let d = PDFDrawings.owner(p)
                d.complex = true
                d.pathHasCurve = true
                d.pathCurveCount += 1
                if let v = d.numbers(s, 4) {
                    d.recordPoint(CGPoint(x: v[0], y: v[1]))
                    let next = CGPoint(x: v[2], y: v[3])
                    d.recordPoint(next)
                    d.currentPoint = next
                }
            }
        }
        for op in ["W", "W*"] {
            CGPDFOperatorTableSetCallback(table, op) { _, p in PDFDrawings.owner(p).clipping = true }
        }
        CGPDFOperatorTableSetCallback(table, "n") { _, p in
            PDFDrawings.owner(p).endPath(painted: false, filled: false)
        }
        for op in ["S", "s"] {
            CGPDFOperatorTableSetCallback(table, op) { _, p in
                PDFDrawings.owner(p).endPath(painted: true, filled: false)
            }
        }
        for op in ["f", "F", "f*", "B", "B*", "b", "b*"] {
            CGPDFOperatorTableSetCallback(table, op) { _, p in
                PDFDrawings.owner(p).endPath(painted: true, filled: true)
            }
        }
        CGPDFOperatorTableSetCallback(table, "BI") { _, p in PDFDrawings.owner(p).unknown = true }
        CGPDFOperatorTableSetCallback(table, "Do") { s, p in
            let d = PDFDrawings.owner(p)
            guard d.budget > 0 else {
                d.unknown = true
                return
            }
            d.budget -= 1
            d.draw(s)
        }
        let scanner = CGPDFScannerCreate(content, table, Unmanaged.passUnretained(self).toOpaque())
        defer { CGPDFScannerRelease(scanner) }
        if !CGPDFScannerScan(scanner) || !stack.isEmpty || clipping { unknown = true }
    }
}

// 在未旋转的 CropBox 位图上核对墨迹。纯色底图、细框和未使用资源不能单独证明有扫描文字。
// 在两方向抽取有连续笔画的行，按实际覆盖密度判断，避免页码或水印替整幅图作证。
private func scanInk(_ region: CGRect, _ image: CGImage) -> [CGPoint]? {
    let pixels = region.applying(CGAffineTransform(scaleX: CGFloat(image.width), y: CGFloat(image.height))).integral
    guard let piece = image.cropping(to: pixels) else { return nil }
    let w = min(192, piece.width)
    let h = min(192, piece.height)
    guard
        let ctx = CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(),
            bitmapInfo: 0), let data = ctx.data?.assumingMemoryBound(to: UInt8.self)
    else { return nil }
    defer { withExtendedLifetime(ctx) {} }
    ctx.draw(piece, in: CGRect(x: 0, y: 0, width: w, height: h))
    // 低对比扫描不能套用黑字阈值，否则淡字会被误当作空白装饰。
    let samples = UnsafeBufferPointer(start: data, count: w * h)
    let contrast = Int(samples.max() ?? 0) - Int(samples.min() ?? 0)
    guard contrast >= 2 else { return [] }
    let weak = contrast < 18
    let edge = weak ? max(2, contrast / 3) : min(24, contrast / 6)
    var directions = 0
    var runs = [Int: Int]()
    var points = [CGPoint]()
    for vertical in [false, true] {
        let start = points.count
        var supported = 0, run = 0
        let count = vertical ? h : w
        for j in 0..<(vertical ? w : h) {
            var edges = [CGPoint]()
            // 缩放后的单个边缘可能跨数个像素，沿同一方向的渐变只算一次。
            var previous = Int(data[vertical ? j : j * w])
            var direction = 0
            for i in 1..<count {
                let x = vertical ? j : i
                let y = vertical ? i : j
                let k = y * w + x
                let delta = Int(data[k]) - previous
                if abs(delta) >= edge {
                    previous = Int(data[k])
                    guard direction != delta.signum() else { continue }
                    direction = delta.signum()
                    edges.append(
                        CGPoint(
                            x: region.minX + (CGFloat(x) + 0.5) * region.width / CGFloat(w),
                            y: region.minY + (CGFloat(y) + 0.5) * region.height / CGFloat(h)))
                }
            }
            if edges.count >= (weak ? 6 : 4) {
                run += 1
                supported = max(supported, run)
                runs[edges.count, default: 0] += 1
                points += edges
            } else { run = 0 }
        }
        // 弱信号需要相邻多条扫描线共同支持，避免单条噪线被放大。
        if weak && supported < 3 { points.removeSubrange(start...) }
        if points.count > start { directions += 1 }
    }
    // 仅有单向平行线且中间大段空白，不能据此把分隔条当作独立文字栏。
    if directions == 1, let repeated = runs.values.max(), repeated >= 6,
       repeated * 10 >= runs.values.reduce(0, +) * 9, inkGroups(points, region).count > 1 { return [] }
    return points
}

// 一次绘制也可包含多个栏目。按墨迹投影的连续留白分段，避免长栏替短栏通过覆盖核验。
private func inkGroups(_ points: [CGPoint], _ region: CGRect) -> [[CGPoint]] {
    guard points.count >= 12, region.width > 0 else { return [points] }
    func bin(_ point: CGPoint) -> Int {
        min(63, max(0, Int((point.x - region.minX) * 64 / region.width)))
    }
    var occupied = [Bool](repeating: false, count: 64)
    for p in points { occupied[bin(p)] = true }
    var group = [Int](repeating: 0, count: 64)
    var last = -1, index = 0
    for i in occupied.indices where occupied[i] {
        if last >= 0 && i - last >= 9 { index += 1 }
        group[i] = index
        last = i
    }
    if index == 0 { return [points] }
    var groups = [[CGPoint]](repeating: [], count: index + 1)
    for p in points { groups[group[bin(p)]].append(p) }
    let substantial = groups.filter { $0.count >= 12 && Set($0.map(bin)).count >= 3 }
    return substantial.count > 1 ? substantial : [points]
}

private func lineRect(_ line: Line) -> CGRect? {
    guard let b = line.box, b.count == 4, b[0] >= 0, b[1] >= 0, b[2] <= 1, b[3] <= 1, b[2] > b[0], b[3] > b[1],
        !line.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return nil }
    return CGRect(x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1])
}

// 保留原始绘制见证，不能因一次区域提取失败就把目标从待核清单里删除。
private func pdfLines(
    _ image: CGImage, drawings: [CGRect], unknown: Bool, text: [Line], evidence: (CGRect, CGImage) -> [CGPoint]?,
    full: (CGImage) -> [Line]?
) -> ([Line], Bool) {
    let electronic = text.compactMap(lineRect)
    var comparisons = 2_000_000
    func sample(_ ink: [CGPoint]) -> [CGPoint] {
        // 限制复杂页的抽样总量，保留小图，不按面积一刀切。
        let count = min(128, ink.count)
        return (0..<count).map { ink[$0 * ink.count / count] }
    }
    // 同一次绘制中，明显分离的墨迹需要各自的定位证据。分界取完整墨迹间隙的中点，
    // 仅约束覆盖投票，原始返回行仍可发布，不能用一条跨区大框证明两侧都已识别。
    typealias Target = (region: CGRect, points: [CGPoint], lower: CGFloat, upper: CGFloat)
    func groups(_ region: CGRect, _ ink: [CGPoint]) -> [Target] {
        let parts = inkGroups(ink, region)
        var cuts = [-CGFloat.infinity]
        for (a, b) in zip(parts, parts.dropFirst()) {
            if let end = a.map(\.x).max(), let start = b.map(\.x).min() {
                cuts.append((end + start) / 2)
            }
        }
        cuts.append(.infinity)
        return parts.indices.map { (region, sample(parts[$0]), cuts[$0], cuts[$0 + 1]) }
    }
    var targets = [Target]()
    for region in drawings {
        guard let ink = evidence(region, image) else {
            targets.append((region, [], -.infinity, .infinity))
            continue
        }
        if !ink.isEmpty { targets += groups(region, ink) }
    }
    func belongs(_ line: Line, _ region: CGRect) -> Bool {
        guard let b = lineRect(line) else { return false }
        let i = region.intersection(b)
        guard !i.isEmpty else { return false }
        if i.width * i.height >= b.width * b.height * 0.65 { return true }
        // 小字框的上下留白可占数个像素。只在短边很小、中心在区内且几乎包住
        // 整幅绘制时反向核验；不能把邻栏或包住多区的大框算作本区文字。
        guard min(region.width * CGFloat(image.width), region.height * CGFloat(image.height)) <= 32,
              region.contains(CGPoint(x: b.midX, y: b.midY)),
              b.width <= region.width * 1.6, b.height <= region.height * 1.6,
              i.width * i.height >= region.width * region.height * 0.9,
              comparisons >= drawings.count else { return false }
        comparisons -= drawings.count
        return !drawings.contains { other in
            other != region && b.contains(CGPoint(x: other.midX, y: other.midY))
        }
    }
    func covered(_ target: Target, by rows: [Line]) -> Bool {
        let (region, points, lower, upper) = target
        func independent(_ box: CGRect) -> Bool { box.minX >= lower && box.maxX <= upper }
        // 对异常密集页设上限，耗尽时不冒充覆盖成功。
        comparisons -= rows.count + electronic.count
        guard comparisons >= 0 else { return false }
        let boxes = rows.filter { belongs($0, region) }.compactMap(lineRect)
        // 电子文字和它自己的 OCR 回声不能单独证明扫描正文已识别。
        let local = electronic.filter { $0.intersects(region) }
        let cost = boxes.count * local.count + points.count * (boxes.count + local.count)
        guard cost <= comparisons else {
            comparisons = 0
            return false
        }
        comparisons -= cost
        let scan = boxes.filter { b in !local.contains { e in e.contains(CGPoint(x: b.midX, y: b.midY)) } }
        if points.isEmpty { return false }
        // 密集电子文字层也可能覆盖扫描件；单行标题或零散页码不计作正文。
        let candidates = (local.count >= 3 ? scan + local : scan).filter(independent)
        let count = points.filter { p in candidates.contains { $0.contains(p) } }.count
        return count * 2 >= points.count
    }
    // 首轮保持原长边和整页上下文；仅在首轮失败、空结果或仍有未覆盖墨迹缺口时追加一次不同尺度整页重试。
    let primary = full(image)
    var lines = primary ?? []
    var gaps = targets.filter { !covered($0, by: lines) }
    if !gaps.isEmpty || primary == nil || (unknown && lines.isEmpty) {
        let w = max(1, image.width * 3 / 4)
        let h = max(1, image.height * 3 / 4)
        guard
            let ctx = CGContext(
                data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
        else { return (lines, true) }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        guard let resized = ctx.makeImage(), let extra = full(resized) else { return (lines, true) }
        // 提取丢失时按原绘制位置在补识别位图上重新核验，不能只靠一个词判整区成功。
        gaps = gaps.flatMap { target -> [Target] in
            guard target.points.isEmpty, let ink = scanInk(target.region, resized) else { return [target] }
            return groups(target.region, ink)
        }
        if lines.isEmpty {
            lines = extra
        } else {
            // 坐标未知时不能截掉补回的有效行。两轮重复在统一显示坐标后由分块层判断。
            // 只有含定位锚点且整批逐项完全重复才可略过回放。无框单行不能凭同词推定同一处。
            let replay = lines.count == extra.count && lines.contains { lineRect($0) != nil }
                && zip(lines, extra).allSatisfy { $0.text == $1.text && $0.box == $1.box }
            for row in extra where !replay {
                if row.box == nil {
                    lines.append(row)
                } else if unknown || gaps.contains(where: { belongs(row, $0.region) }) {
                    lines.append(row)
                }
            }
        }
    }
    let missing = unknown || gaps.contains(where: { !covered($0, by: lines) })
    return (lines, missing || (lines.isEmpty && text.isEmpty))
}

// PDFKit 会把同一基线的独立栏拼成一行。只按可核的电子空白宽度拆分，
// 不从 OCR 反推文字或切割框；索引不一致、竖排或预算不足时保留原选区。
private func fragments(_ line: PDFSelection, on page: PDFPage, placements: [PDFDrawings.Placement], budget: inout Int) -> [PDFSelection] {
    let bounds = line.bounds(for: page)
    guard budget > 0, bounds.height > 0, bounds.width > 3 * bounds.height,
          line.numberOfTextRanges(on: page) == 1, let string = line.string else { return [line] }
    let range = line.range(at: 0, on: page)
    let text = string as NSString
    guard range.location != NSNotFound, text.length <= range.length,
          NSMaxRange(range) <= page.numberOfCharacters else { return [line] }

    var start = 0, i = 0, visible = 0
    var spans = [NSRange]()
    while i < text.length {
        let space = text.rangeOfCharacter(from: .whitespaces, options: [], range: NSRange(location: i, length: text.length - i))
        if space.location == NSNotFound { break }
        visible += space.location - i
        i = NSMaxRange(space)
        while i < text.length, let u = UnicodeScalar(text.character(at: i)), CharacterSet.whitespaces.contains(u) { i += 1 }
        if space.location == 0 || i == text.length { continue }
        guard budget > 0 else { return [line] }
        budget -= 1
        let gap = NSRange(location: range.location + space.location, length: i - space.location)
        guard let selection = page.selection(for: gap),
              selection.string?.trimmingCharacters(in: .whitespaces).isEmpty == true,
              selection.bounds(for: page).width >= 3 * bounds.height else { continue }
        // 大空白还须有右侧的独立绘制，或同一行内与实测空白宽度吻合的 TJ 位移。
        let blank = selection.bounds(for: page)
        let tolerance = bounds.height * 0.1
        guard placements.contains(where: { mark in
            let p = mark.origin
            guard p.y >= bounds.minY, p.y <= bounds.maxY else { return false }
            if mark.advance == 0 { return abs(p.x - blank.maxX) <= tolerance }
            guard p.x >= bounds.minX - tolerance, p.x < blank.minX else { return false }
            // 同行可能有多个等宽空隙，不能把后一个 TJ 位移借给前面的普通词距。
            let aligned = abs(p.x - bounds.minX) <= tolerance
            if aligned, let after = mark.after, after != visible { return false }
            if abs(mark.advance - blank.width) <= tolerance { return true }
            // 显式空格本身也占宽。只有位移本身已达分栏尺度、前缀与行首对应，
            // 且空白容得下该位移时才拆；普通微调不能借单串宽词距越过阈值。
            return mark.spaced && aligned && mark.after == visible
                && mark.advance >= 3 * bounds.height && mark.advance <= blank.width + tolerance
        }) else { continue }
        spans.append(NSRange(location: start, length: space.location - start))
        start = i
    }
    guard !spans.isEmpty else { return [line] }
    spans.append(NSRange(location: start, length: text.length - start))
    var result = [PDFSelection]()
    for span in spans {
        let piece = NSRange(location: range.location + span.location, length: span.length)
        guard let part = page.selection(for: piece), part.string == text.substring(with: span),
              !part.bounds(for: page).isEmpty else { return [line] }
        result.append(part)
    }
    return result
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

// 极速全分辨率原像素对比度检测（绝不做 96x96 降采样，防止大白底角落浅灰细字被平均抹平）。
// 仅当原分辨率全图各通道最大差值均 < 8（真正纯白/纯色底）才快返 false；存在任意局部对比度即刻早退返回 true。
private func hasVisibleInk(_ image: CGImage) -> Bool {
    let w = image.width, h = image.height
    guard w > 0, h > 0 else { return false }
    let alphaInfo = image.alphaInfo
    let opaque = alphaInfo == .none || alphaInfo == .noneSkipLast || alphaInfo == .noneSkipFirst
    let bpc = image.bitsPerComponent
    let bpp = image.bitsPerPixel
    if opaque, bpc == 8, (bpp == 8 || bpp == 24 || bpp == 32),
       let cfData = image.dataProvider?.data,
       let ptr = CFDataGetBytePtr(cfData) {
        let totalBytes = CFDataGetLength(cfData)
        let rowStride = image.bytesPerRow
        let bytesPerPixel = bpp / 8
        if rowStride >= w * bytesPerPixel && totalBytes >= (h - 1) * rowStride + w * bytesPerPixel {
            if bytesPerPixel == 1 {
                var minV = Int(ptr[0]), maxV = minV
                for y in 0..<h {
                    let base = y * rowStride
                    for x in 0..<w {
                        let v = Int(ptr[base + x])
                        if v < minV { minV = v } else if v > maxV { maxV = v }
                        if maxV - minV >= 8 { return true }
                    }
                }
                return false
            } else {
                let chOffset = (alphaInfo == .noneSkipFirst && bytesPerPixel == 4) ? 1 : 0
                var min0 = Int(ptr[chOffset]), max0 = min0
                var min1 = Int(ptr[chOffset + 1]), max1 = min1
                var min2 = Int(ptr[chOffset + 2]), max2 = min2
                for y in 0..<h {
                    let rowBase = y * rowStride + chOffset
                    var idx = rowBase
                    let end = rowBase + w * bytesPerPixel
                    while idx < end {
                        let c0 = Int(ptr[idx])
                        let c1 = Int(ptr[idx + 1])
                        let c2 = Int(ptr[idx + 2])
                        if c0 < min0 { min0 = c0 } else if c0 > max0 { max0 = c0 }
                        if c1 < min1 { min1 = c1 } else if c1 > max1 { max1 = c1 }
                        if c2 < min2 { min2 = c2 } else if c2 > max2 { max2 = c2 }
                        if max0 - min0 >= 8 || max1 - min1 >= 8 || max2 - min2 >= 8 { return true }
                        idx += bytesPerPixel
                    }
                }
                return false
            }
        }
    }
    // 含透明通道或非 8-bit 像素格式：1:1 原分辨率白底合成后逐像素检测（不做降采样）。
    guard let ctx = CGContext(
        data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
          let data = ctx.data?.assumingMemoryBound(to: UInt8.self)
    else { return true }
    defer { withExtendedLifetime(ctx) {} }
    ctx.setFillColor(CGColor(gray: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    var min0 = Int(data[0]), max0 = min0
    var min1 = Int(data[1]), max1 = min1
    var min2 = Int(data[2]), max2 = min2
    let end = w * h * 4
    var idx = 0
    while idx < end {
        let c0 = Int(data[idx])
        let c1 = Int(data[idx + 1])
        let c2 = Int(data[idx + 2])
        if c0 < min0 { min0 = c0 } else if c0 > max0 { max0 = c0 }
        if c1 < min1 { min1 = c1 } else if c1 > max1 { max1 = c1 }
        if c2 < min2 { min2 = c2 } else if c2 > max2 { max2 = c2 }
        if max0 - min0 >= 8 || max1 - min1 >= 8 || max2 - min2 >= 8 { return true }
        idx += 4
    }
    return false
}

// 核对电子文字层是否疑似自定义编码乱码/私用区字符，若疑似不可读则回退整页 OCR 兜底。
private func hasSuspiciousElectronicText(_ lines: [Line]) -> Bool {
    var total = 0, bad = 0
    for line in lines {
        for u in line.text.unicodeScalars {
            if u.properties.isWhitespace { continue }
            total += 1
            let v = u.value
            if v == 0xFFFD || (v >= 0xE000 && v <= 0xF8FF) || (v >= 0xF0000 && v <= 0xFFFFD) {
                bad += 1
            }
        }
    }
    return total == 0 || (bad > 0 && bad * 5 >= total)
}

private struct CandidateRegion {
    let rect: CGRect
    let sourceScale: CGFloat
    let maxPixelDim: Int
    let isVector: Bool
    let isGlyphCluster: Bool
    let glyphCount: Int
}

// 按基线对齐与按字高比例的字距将零散小填充轮廓（含紧邻窄竖条如 I/l/1）聚合成整词/整行候选区域。
private func clusterGlyphBoxes(_ glyphs: [CGRect], narrowRects: [CGRect]) -> [(rect: CGRect, count: Int)] {
    guard !glyphs.isEmpty else { return [] }
    var items: [(rect: CGRect, count: Int)] = glyphs.map { ($0, 1) }
    // 仅吸纳与真实字形同行且紧邻的窄矩形笔画（如无衬线字母 I），避免普通表格边框触发 OCR。
    for nr in narrowRects {
        let nearGlyph = glyphs.contains { g in
            let maxH = max(g.height, nr.height)
            let minH = max(1.0, min(g.height, nr.height))
            let yAligned = abs(g.midY - nr.midY) <= maxH * 0.75
                || (min(g.maxY, nr.maxY) - max(g.minY, nr.minY)) >= -minH * 0.25
            let hGap = max(0, max(g.minX, nr.minX) - min(g.maxX, nr.maxX))
            return yAligned && maxH <= max(minH * 3.5, 16.0) && hGap <= max(maxH * 1.6, 10.0)
        }
        if nearGlyph {
            items.append((nr, 1))
        }
    }
    var changed = true
    while changed {
        changed = false
        var i = 0
        while i < items.count {
            var j = i + 1
            while j < items.count {
                let a = items[i].rect
                let b = items[j].rect
                let maxH = max(a.height, b.height)
                let minH = max(1.0, min(a.height, b.height))
                let vOverlap = min(a.maxY, b.maxY) - max(a.minY, b.minY)
                let sameLine = vOverlap >= -minH * 0.35 || abs(a.midY - b.midY) <= maxH * 0.75
                let heightCompatible = maxH <= max(minH * 4.5, 18.0)
                let hGap = max(0, max(a.minX, b.minX) - min(a.maxX, b.maxX))
                let maxGap = max(maxH * 1.8, 10.0)
                if sameLine && heightCompatible && hGap <= maxGap {
                    items[i] = (a.union(b), items[i].count + items[j].count)
                    items.remove(at: j)
                    changed = true
                } else {
                    j += 1
                }
            }
            i += 1
        }
    }
    return items
}

// 仅在必要时对 PDF 单个嵌入图像或矢量文字区域裁剪渲染；对小字号与窄条按短边下限高倍放大，确保 Vision 清晰可辨。
private func renderCropRegion(_ ref: CGPDFPage, subRect: CGRect, maxDim: CGFloat, preferredScale: CGFloat = 4.0) -> CGImage? {
    guard subRect.width > 0.5, subRect.height > 0.5 else { return nil }
    let minSide = min(subRect.width, subRect.height)
    let shortEdgeBoost: CGFloat = minSide < 24 ? (120.0 / max(1.0, minSide)) : 4.0
    let wantedScale = max(4.0, min(24.0, max(preferredScale, shortEdgeBoost)))
    let scale = max(1.0, min(wantedScale, maxDim / max(subRect.width, subRect.height)))
    let cw = max(16, min(Int(maxDim), Int((subRect.width * scale).rounded())))
    let ch = max(16, min(Int(maxDim), Int((subRect.height * scale).rounded())))
    guard cw > 0, ch > 0,
          let ctx = CGContext(
              data: nil, width: cw, height: ch, bitsPerComponent: 8, bytesPerRow: 0,
              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
    else { return nil }
    ctx.setFillColor(CGColor(gray: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: cw, height: ch))
    ctx.interpolationQuality = .high
    ctx.scaleBy(x: CGFloat(cw) / subRect.width, y: CGFloat(ch) / subRect.height)
    ctx.translateBy(x: -subRect.minX, y: -subRect.minY)
    ctx.drawPDFPage(ref)
    return ctx.makeImage()
}

// 合并高度重叠或紧邻的嵌入图与矢量区域，保留最高源图清晰度与转曲文字标记，避免切片拼接图重复局部 OCR。
private func mergeCandidateRegions(_ items: [CandidateRegion]) -> [CandidateRegion] {
    var merged = [CandidateRegion]()
    for item in items {
        var curRect = item.rect
        var curScale = item.sourceScale
        var curMaxPx = item.maxPixelDim
        var curIsVector = item.isVector
        var curIsGlyph = item.isGlyphCluster
        var curGlyphCount = item.glyphCount
        var changed = true
        while changed {
            changed = false
            for idx in merged.indices {
                let other = merged[idx]
                let pad: CGFloat = (curIsGlyph || other.isGlyphCluster) ? 4.0 : 2.0
                if curRect.insetBy(dx: -pad, dy: -pad).intersects(other.rect) {
                    let u = curRect.union(other.rect)
                    let areaU = u.width * u.height
                    let areaSum = curRect.width * curRect.height + other.rect.width * other.rect.height
                    if areaU <= areaSum * 1.65 {
                        curRect = u
                        curScale = max(curScale, other.sourceScale)
                        curMaxPx = max(curMaxPx, other.maxPixelDim)
                        curIsVector = curIsVector && other.isVector
                        curIsGlyph = curIsGlyph || other.isGlyphCluster
                        curGlyphCount += other.glyphCount
                        merged.remove(at: idx)
                        changed = true
                        break
                    }
                }
            }
        }
        merged.append(CandidateRegion(
            rect: curRect,
            sourceScale: curScale,
            maxPixelDim: curMaxPx,
            isVector: curIsVector,
            isGlyphCluster: curIsGlyph,
            glyphCount: curGlyphCount
        ))
    }
    return merged
}

private func boxesOverlap(_ a: [CGFloat], _ b: [CGFloat]) -> CGFloat {
    let ix = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    let iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    let inter = ix * iy
    guard inter > 0 else { return 0 }
    let aa = (a[2] - a[0]) * (a[3] - a[1])
    let ab = (b[2] - b[0]) * (b[3] - b[1])
    let denom = aa + ab - inter
    return denom > 0 ? inter / denom : 0
}

private func normText(_ s: String) -> String {
    s.precomposedStringWithCanonicalMapping.lowercased().components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
}

// 使用 256 位完整像素 SHA-256（宽高 + 全量 RGBA 像素）作为局部裁剪缓存键，彻底杜绝 64 位碰撞风险。
private func sha256ImagePixels(_ image: CGImage) -> Data? {
    let w = image.width, h = image.height
    guard w > 0, h > 0, w * h <= 1024 * 1024,
          let ctx = CGContext(
              data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
          let data = ctx.data
    else { return nil }
    defer { withExtendedLifetime(ctx) {} }
    ctx.setFillColor(CGColor(gray: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    var hasher = SHA256()
    var dims = [UInt32(w).littleEndian, UInt32(h).littleEndian]
    withUnsafeBytes(of: &dims[0]) { hasher.update(bufferPointer: $0) }
    withUnsafeBytes(of: &dims[1]) { hasher.update(bufferPointer: $0) }
    hasher.update(bufferPointer: UnsafeRawBufferPointer(start: data, count: w * h * 4))
    return Data(hasher.finalize())
}

func recognize(_ image: CGImage, pdf: Bool = false) -> [Line]? {
    if !hasVisibleInk(image) { return [] }
    let request = VNRecognizeTextRequest()
    request.revision = VNRecognizeTextRequestRevision3
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = true
    let handler: VNImageRequestHandler
    if pdf {
        guard let pixels = inputBuffer(image) else { return nil }
        handler = VNImageRequestHandler(cvPixelBuffer: pixels)
    } else {
        handler = VNImageRequestHandler(cgImage: image)
    }
    do {
        try handler.perform([request])
    } catch { return nil }
    let observations = request.results ?? []
    // 按需第二遍英文精修：仅首遍为空、存在低置信度拉丁/英文行（Vision 置信度 < 0.5）或存在极短易混淆纯英文词时才补跑 en-US。
    let needEnglish = observations.isEmpty || observations.contains { obs in
        guard let top = obs.topCandidates(1).first else { return false }
        let s = top.string
        let hasAsciiLetter = s.unicodeScalars.contains {
            ($0.value >= 65 && $0.value <= 90) || ($0.value >= 97 && $0.value <= 122)
        }
        guard hasAsciiLetter else { return false }
        let allAscii = s.unicodeScalars.allSatisfy { $0.isASCII }
        return (allAscii && top.confidence < 0.5) || top.confidence < 0.35
    }
    var englishResults: [VNRecognizedTextObservation]? = nil
    if needEnglish {
        let english = VNRecognizeTextRequest()
        english.revision = VNRecognizeTextRequestRevision3
        english.recognitionLanguages = ["en-US"]
        english.recognitionLevel = .accurate
        do {
            try handler.perform([english])
            englishResults = english.results
        } catch { return nil }
    }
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
           let match = englishResults?.first(where: {
               let overlap = line.boundingBox.intersection($0.boundingBox)
               return !overlap.isNull && overlap.width * overlap.height > 0.7 * line.boundingBox.width * line.boundingBox.height
           }) {
            return Line(text: match.topCandidates(1).first?.string ?? value, box: verifiedBox(line.boundingBox))
        }
        return Line(text: value, box: verifiedBox(line.boundingBox))
    }
    if observations.isEmpty, let enObs = englishResults, !enObs.isEmpty {
        for line in enObs {
            guard let value = line.topCandidates(1).first?.string else { continue }
            lines.append(Line(text: value, box: verifiedBox(line.boundingBox)))
        }
    }
    // 仅在无文字或所有已有行都呈竖排时补识别，横排不增加请求，也不替换已有结果。
    if lines.isEmpty || observations.allSatisfy({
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
    // 文档级局部小图识别缓存：使用 256 位 SHA-256 像素指纹，同时记录识别行与墨迹计数，
    // 命中缓存时免去重复 Vision 调用，但每页仍独立执行电子层覆盖与 partial 缺区记账。
    struct CachedCropResult {
        let lines: [Line]
        let inkCount: Int
    }
    var cropCache = [Data: CachedCropResult]()

    struct PendingScan {
        let index: Int
        let loc: String
        let crop: CGRect
        let rotation: Int
        let bitmap: CGImage
        let regions: [CGRect]
        let unknown: Bool
        let textLimit: Bool
        let electronic: [Line]
        let text: [Line]
    }
    var scanBatch = [PendingScan]()
    func flushScanBatch() {
        guard !scanBatch.isEmpty else { return }
        let items = scanBatch
        scanBatch.removeAll(keepingCapacity: true)
        var results = [([Line], Bool)](repeating: ([], false), count: items.count)
        if items.count == 1 {
            let item = items[0]
            results[0] = autoreleasepool {
                pdfLines(item.bitmap, drawings: item.regions, unknown: item.unknown,
                         text: item.text, evidence: scanInk, full: { recognize($0, pdf: true) })
            }
        } else {
            // 最多 2 路并发仅对已脱离 PDFKit 的独立 CGImage 执行 Vision OCR，主线程按严格页序写回。
            results.withUnsafeMutableBufferPointer { buf in
                DispatchQueue.concurrentPerform(iterations: items.count) { k in
                    let item = items[k]
                    buf[k] = autoreleasepool {
                        pdfLines(item.bitmap, drawings: item.regions, unknown: item.unknown,
                                 text: item.text, evidence: scanInk, full: { recognize($0, pdf: true) })
                    }
                }
            }
        }
        for (k, item) in items.enumerated() {
            func missing() { add(item.loc + " · 缺区", "", "ocr", item.index + 1, nil, true) }
            for line in item.electronic {
                add(item.loc, line.text, "text", item.index + 1, inkBox(line.box, image: item.bitmap, rotation: item.rotation), line.box == nil)
            }
            var (observed, partial) = results[k]
            // 若 2048px 首轮未能识别到任何文字（或仍存在未覆盖缺区）且画面有墨迹，在主线程回退 3200px 高清兜底重试一次。
            if (observed.isEmpty || partial) && hasVisibleInk(item.bitmap) && (!item.regions.isEmpty || item.unknown || item.electronic.isEmpty) {
                autoreleasepool {
                    if let page = doc.page(at: item.index) {
                        let savedRot = page.rotation
                        page.rotation = 0
                        defer { page.rotation = savedRot }
                        let hiScale = 3200 / max(item.crop.width, item.crop.height)
                        if hiScale.isFinite,
                           let hiBitmap = page.thumbnail(of: CGSize(width: item.crop.width * hiScale, height: item.crop.height * hiScale), for: .cropBox).cgImage(forProposedRect: nil, context: nil, hints: nil) {
                            let (hiObserved, hiPartial) = pdfLines(hiBitmap, drawings: item.regions, unknown: item.unknown,
                                                                   text: item.text, evidence: scanInk, full: { recognize($0, pdf: true) })
                            if !hiObserved.isEmpty && (observed.isEmpty || (!hiPartial && partial) || hiObserved.count > observed.count) {
                                observed = hiObserved
                                partial = hiPartial
                            }
                        }
                    }
                }
            }
            if partial || item.textLimit { missing() }
            for line in observed {
                add(item.loc + " · OCR", line.text, "ocr", item.index + 1, rotatedBox(inkBox(line.box, image: item.bitmap, rotation: 0), item.rotation), line.box == nil)
            }
        }
    }

    for index in 0..<doc.pageCount {
        // 每页释放渲染缓存，避免扫描件随页数累积位图。
        autoreleasepool {

            let loc = "第 \(index + 1) 页"
            // 空标记不入全文表，仅让调用方知道本页缺区，避免丢掉其他已核页。
            func missing() { add(loc + " · 缺区", "", "ocr", index+1, nil, true) }
            guard let page = doc.page(at: index), let ref = page.pageRef else { flushScanBatch(); missing(); return }
            let crop = ref.getBoxRect(.cropBox)
            guard crop.width > 0, crop.height > 0 else { flushScanBatch(); missing(); return }
            let rotated = page.rotation % 180 != 0
            let size = rotated ? CGSize(width: crop.height, height: crop.width) : crop.size
            let transform = ref.getDrawingTransform(.cropBox, rect: CGRect(origin: .zero, size: size), rotate: 0, preserveAspectRatio: true)
            var pageResources: CGPDFDictionaryRef?
            if let pageDict = ref.dictionary {
                _ = CGPDFDictionaryGetDictionary(pageDict, "Resources", &pageResources)
            }
            let drawings = PDFDrawings(crop, resources: pageResources)
            let stream = CGPDFContentStreamCreateWithPage(ref)
            drawings.scan(stream)
            CGPDFContentStreamRelease(stream)
            var electronic = [Line]()
            if page.numberOfCharacters > 0, let selection = page.selection(for: NSRange(location: 0, length: page.numberOfCharacters)) {
                var budget = 2048
                for selectionLine in selection.selectionsByLine() {
                    for line in fragments(selectionLine, on: page, placements: drawings.placements, budget: &budget) {
                        guard let text = line.string, !text.isEmpty else { continue }
                        let rect = line.bounds(for: page).applying(transform)
                        let box = displayBox(CGRect(x: rect.minX/size.width, y: rect.minY/size.height, width: rect.width/size.width, height: rect.height/size.height))
                        electronic.append(Line(text: text, box: box))
                    }
                }
            }
            // A1 智能分流：
            // 1) 纯电子文本页（无嵌入图像、无未知图形、电子文字层健康）：0 光栅化、0 Vision OCR 直接输出。
            // 2) 图文混排办公页（健康电子文字层 + 局部嵌入图像且总占比 <= 45%）：仅对可能含字的嵌入区域局部裁剪识别并与电子层合并去重。
            // 3) 纯扫描页 / 大图占比页 / 未知图形 / 无或异常电子文字层：按合理分辨率（2048px，必要时回退 3200px）受控最多 2 路并发识别，100% 保留页序与缺区语义。
            let rotation = page.rotation
            let electronicHealthy = !electronic.isEmpty && !hasSuspiciousElectronicText(electronic)
            let cropArea = crop.width * crop.height
            let imageDraws = drawings.imageDraws

            if electronicHealthy && imageDraws.isEmpty && !drawings.unknown && !drawings.hasComplexVectorPath
                && drawings.vectorRegions.isEmpty && drawings.glyphBoxes.isEmpty {
                flushScanBatch()
                for line in electronic {
                    add(loc, line.text, "text", index+1, line.box, line.box == nil)
                }
                if drawings.textLimit { missing() }
                return
            }

            var rawCandidates: [CandidateRegion] = imageDraws.compactMap { draw in
                let r = draw.rect.intersection(crop)
                guard !r.isEmpty, r.width > 1.0, r.height > 1.0 else { return nil }
                // 仅在页面尺寸与源像素尺寸同时极小无法承载可读文字时跳过，严禁仅凭短边 <10pt 丢弃高分窄条图。
                if draw.pixelWidth <= 4 && draw.pixelHeight <= 4 { return nil }
                if r.width < 4.0 && r.height < 4.0 && draw.pixelWidth < 16 && draw.pixelHeight < 16 { return nil }
                let srcScale = max(
                    CGFloat(draw.pixelWidth) / max(1.0, draw.rect.width),
                    CGFloat(draw.pixelHeight) / max(1.0, draw.rect.height)
                )
                return CandidateRegion(
                    rect: r,
                    sourceScale: srcScale,
                    maxPixelDim: max(draw.pixelWidth, draw.pixelHeight),
                    isVector: false,
                    isGlyphCluster: false,
                    glyphCount: 0
                )
            }
            for vr in drawings.vectorRegions {
                let r = vr.intersection(crop)
                guard !r.isEmpty, r.width >= 6.0, r.height >= 6.0 else { continue }
                rawCandidates.append(CandidateRegion(
                    rect: r,
                    sourceScale: 4.0,
                    maxPixelDim: 200,
                    isVector: true,
                    isGlyphCluster: false,
                    glyphCount: 0
                ))
            }
            let glyphClusters = clusterGlyphBoxes(drawings.glyphBoxes, narrowRects: drawings.smallFilledRects)
            for cluster in glyphClusters {
                let r = cluster.rect.intersection(crop)
                guard !r.isEmpty, r.width >= 1.0, r.height >= 1.0 else { continue }
                if cluster.count >= 2 {
                    let neededScale = max(6.0, min(20.0, 128.0 / max(4.0, r.height)))
                    rawCandidates.append(CandidateRegion(
                        rect: r,
                        sourceScale: neededScale,
                        maxPixelDim: 320,
                        isVector: true,
                        isGlyphCluster: true,
                        glyphCount: cluster.count
                    ))
                } else if r.width >= 4.0 && r.height >= 4.0 {
                    rawCandidates.append(CandidateRegion(
                        rect: r,
                        sourceScale: max(4.0, min(16.0, 96.0 / max(4.0, r.height))),
                        maxPixelDim: 200,
                        isVector: true,
                        isGlyphCluster: false,
                        glyphCount: 1
                    ))
                }
            }
            let candidateRegions = mergeCandidateRegions(rawCandidates)
            let regionAreaSum = candidateRegions.reduce(CGFloat(0)) { $0 + $1.rect.width * $1.rect.height }
            let useLocalCrop = electronicHealthy && !drawings.unknown && !drawings.hasComplexVectorPath
                && regionAreaSum <= cropArea * 0.45 && candidateRegions.count <= 24

            if useLocalCrop {
                let normalize = CGAffineTransform(a: 1/crop.width, b: 0, c: 0, d: -1/crop.height,
                                                  tx: -crop.minX/crop.width, ty: crop.maxY/crop.height)
                let electronicNorm: [(norm: String, box: [CGFloat]?)] = electronic.map { (normText($0.text), $0.box) }
                var cropMissing = false
                var fallbackFullPage = false
                var localOcrAdds = [(String, String, String, Int, [CGFloat]?, Bool)]()
                page.rotation = 0
                for cand in candidateRegions {
                    let rect = cand.rect
                    let minSide = min(rect.width, rect.height)
                    let padX = cand.isGlyphCluster
                        ? (minSide < 32 ? max(8.0, min(24.0, rect.height * 1.1)) : max(4.0, min(12.0, rect.width * 0.08)))
                        : min(4.0, max(1.5, rect.width * 0.08))
                    let padY = cand.isGlyphCluster
                        ? (minSide < 32 ? max(6.0, min(20.0, rect.height * 0.85)) : max(4.0, min(12.0, rect.height * 0.08)))
                        : min(4.0, max(1.5, rect.height * 0.25))
                    let padded = rect.insetBy(dx: -padX, dy: -padY).intersection(crop)
                    let isHighResNarrow = (cand.isGlyphCluster && minSide < 32) || cand.sourceScale > 4.5 || minSide < 20.0
                    let primaryMaxDim: CGFloat = isHighResNarrow ? 2048 : 1600
                    let retryMaxDim: CGFloat = isHighResNarrow ? 3200 : 2400
                    let effectiveScale: CGFloat = (cand.isGlyphCluster && minSide >= 32) ? 4.0 : cand.sourceScale
                    guard let cropImg = renderCropRegion(ref, subRect: padded, maxDim: primaryMaxDim, preferredScale: effectiveScale) else {
                        if cand.isGlyphCluster { fallbackFullPage = true; break }
                        cropMissing = true
                        continue
                    }
                    if !hasVisibleInk(cropImg) { continue }
                    // 仅对非转曲文字集群的简单页眉小徽标或普通矢量装饰豁免无字缺区；短转曲文字集群绝不静默丢弃。
                    let smallDecorCandidate = !cand.isGlyphCluster && (cand.isVector || (rect.width <= 48 && rect.height <= 48 && cand.maxPixelDim <= 160))
                    let cacheKey = sha256ImagePixels(cropImg)
                    var cropLines: [Line]?
                    var inkCount = 0
                    if let key = cacheKey, let cached = cropCache[key] {
                        cropLines = cached.lines
                        inkCount = cached.inkCount
                    } else {
                        let ink = scanInk(CGRect(x: 0, y: 0, width: 1, height: 1), cropImg)
                        inkCount = ink?.count ?? -1
                        if inkCount == 0 {
                            cropLines = []
                            if let key = cacheKey, cropCache.count < 64 {
                                cropCache[key] = CachedCropResult(lines: [], inkCount: 0)
                            }
                        } else {
                            cropLines = recognize(cropImg, pdf: true)
                            if (cropLines == nil || cropLines!.isEmpty) && !smallDecorCandidate {
                                if let hi = renderCropRegion(ref, subRect: padded, maxDim: retryMaxDim, preferredScale: max(cand.sourceScale, 12.0)) {
                                    cropLines = recognize(hi, pdf: true)
                                }
                            }
                            if let valid = cropLines, let key = cacheKey, cropCache.count < 64 {
                                cropCache[key] = CachedCropResult(lines: valid, inkCount: inkCount)
                            }
                        }
                    }
                    guard let observedCrop = cropLines else {
                        if cand.isGlyphCluster { fallbackFullPage = true; break }
                        if !smallDecorCandidate { cropMissing = true }
                        continue
                    }
                    if observedCrop.isEmpty {
                        // 短转曲文字集群局部裁剪未检出任何文字且含墨迹时，宁可回退整页 OCR 也不静默返回 partial=false。
                        if cand.isGlyphCluster && (inkCount < 0 || inkCount >= 12) {
                            let normR = padded.applying(normalize)
                            let rBox = rotatedBox([normR.minX, normR.minY, normR.maxX, normR.maxY], rotation)
                            let coveredByElec = rBox.map { rb in
                                electronic.contains { e in
                                    guard let eb = e.box else { return false }
                                    return boxesOverlap(rb, eb) >= 0.3
                                }
                            } ?? false
                            if !coveredByElec {
                                fallbackFullPage = true
                                break
                            }
                        }
                        // 无论是否命中缓存，均对当前页独立执行电子层覆盖与 partial 缺区评估。
                        if !smallDecorCandidate && (inkCount < 0 || inkCount >= 24) {
                            let normR = padded.applying(normalize)
                            let rBox = rotatedBox([normR.minX, normR.minY, normR.maxX, normR.maxY], rotation)
                            let coveredByElec = rBox.map { rb in
                                electronic.contains { e in
                                    guard let eb = e.box else { return false }
                                    return boxesOverlap(rb, eb) >= 0.3
                                }
                            } ?? false
                            if !coveredByElec {
                                cropMissing = true
                            }
                        }
                        continue
                    }
                    if cand.isGlyphCluster && cand.glyphCount >= 3 {
                        let visibleChars = observedCrop.reduce(0) { acc, row in
                            acc + row.text.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) || $0.value >= 0x4E00 }.count
                        }
                        if visibleChars < 2 {
                            // 疑似多字形短词裁剪截断，回退整页 OCR 保障整词召回。
                            fallbackFullPage = true
                            break
                        }
                    }
                    let normSub = padded.applying(normalize)
                    for row in observedCrop {
                        let mappedBox: [CGFloat]?
                        if let b = row.box, b.count == 4 {
                            let px0 = max(0, min(1, normSub.minX + b[0] * normSub.width))
                            let py0 = max(0, min(1, normSub.minY + b[1] * normSub.height))
                            let px1 = max(0, min(1, normSub.minX + b[2] * normSub.width))
                            let py1 = max(0, min(1, normSub.minY + b[3] * normSub.height))
                            mappedBox = (px1 > px0 && py1 > py0) ? rotatedBox([px0, py0, px1, py1], rotation) : nil
                        } else {
                            mappedBox = nil
                        }
                        // 与电子文字层完全重合的同文回声去重，保留嵌入图内独有文字（如印章、截图正文）。
                        let rn = normText(row.text)
                        if let mb = mappedBox, electronicNorm.contains(where: { e in
                            e.norm == rn && e.box != nil && boxesOverlap(mb, e.box!) >= 0.65
                        }) {
                            continue
                        }
                        localOcrAdds.append((loc + " · OCR", row.text, "ocr", index+1, mappedBox, mappedBox == nil))
                    }
                }
                page.rotation = rotation
                if !fallbackFullPage {
                    flushScanBatch()
                    for line in electronic {
                        add(loc, line.text, "text", index+1, line.box, line.box == nil)
                    }
                    for item in localOcrAdds {
                        add(item.0, item.1, item.2, item.3, item.4, item.5)
                    }
                    if cropMissing || drawings.textLimit { missing() }
                    return
                }
            }

            // 整页光栅化与完整覆盖核验路径（扫描件、unknown 内容流、无电子文字层或大图占比页）。
            page.rotation = 0
            defer { page.rotation = rotation }
            let targetMaxPx: CGFloat = 2048
            let scale = targetMaxPx / max(crop.width, crop.height)
            guard scale.isFinite, size.width > 0, size.height > 0,
                  let bitmap = page.thumbnail(of: CGSize(width: crop.width * scale, height: crop.height * scale), for: .cropBox).cgImage(forProposedRect: nil, context: nil, hints: nil)
            else {
                flushScanBatch()
                for line in electronic { add(loc, line.text, "text", index+1, line.box, true) }
                missing()
                return
            }
            // 空白页且无未知标记与电子文字层时直接快返，跳过整页 OCR。
            if electronic.isEmpty && !drawings.unknown && !hasVisibleInk(bitmap) {
                flushScanBatch()
                if drawings.textLimit { missing() }
                return
            }
            // 位图已临时归零旋转。先按原裁剪原点计覆盖，只有发布行框时才旋转回显示页。
            let normalize = CGAffineTransform(a: 1/crop.width, b: 0, c: 0, d: -1/crop.height,
                                              tx: -crop.minX/crop.width, ty: crop.maxY/crop.height)
            let regions = drawings.regions.map { $0.applying(normalize) }
            let text = electronic.map { Line(text: $0.text, box: rotatedBox($0.box, -rotation)) }
            scanBatch.append(PendingScan(
                index: index, loc: loc, crop: crop, rotation: rotation, bitmap: bitmap,
                regions: regions, unknown: drawings.unknown, textLimit: drawings.textLimit,
                electronic: electronic, text: text
            ))
            if scanBatch.count >= 2 {
                flushScanBatch()
            }
        }
    }
    flushScanBatch()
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
        kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 2400]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { fail(longEdge ? 9 : 2) }
    guard var observed = recognize(image) else { fail(5) }
    if observed.isEmpty && hasVisibleInk(image) && max(w, h) > 2400 {
        let hiOpts: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true, kCGImageSourceThumbnailMaxPixelSize: 3200]
        if let hiImage = CGImageSourceCreateThumbnailAtIndex(source, 0, hiOpts as CFDictionary),
           let hiObserved = recognize(hiImage) {
            observed = hiObserved
        }
    }
    for line in observed { add("图片 · OCR", line.text, "ocr", nil, line.box) }
}
FileHandle.standardOutput.write(try JSONEncoder().encode(parts))
