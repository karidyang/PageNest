import Darwin
import Foundation
// 普通 rename 可能替换刚被抢占的空目录，发布必须由系统原子拒绝覆盖。
let args = CommandLine.arguments
guard args.count == 4 else { exit(2) }
let result = args[1] == "publish" ? renamex_np(args[2], args[3], UInt32(RENAME_EXCL)) : clonefile(args[2], args[3], 0)
if result != 0 { exit(errno) }
