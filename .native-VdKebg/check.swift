import Foundation
struct Part: Codable {
    let loc: String
    let text: String
    let source: String
    let page: Int?
    let box: [CGFloat]?
    let partial: Bool
}
func fail(_ code: Int32) -> Never { exit(code) }
var parts = [Part]()
var bytes = 0
func add(_ loc: String, _ text: String, _ source: String, _ page: Int?, _ box: [CGFloat]?, _ partial: Bool = false) {
    bytes += text.utf8.count
    if bytes > 4000000 { fail(4) }
    parts.append(Part(loc: loc, text: text, source: source, page: page, box: box, partial: partial))
}
let n=Int(CommandLine.arguments[1])!
add("test",String(repeating:"字",count:n/3)+String(repeating:"X",count:n%3),"text",1,nil)
print(bytes)