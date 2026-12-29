const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs/promises"),
  { SaxesParser } = require("saxes"),
  zip = require("yauzl");
// 文件读取失效必须跨线程保留，不能与仍有权读取的格式错误合并。
const unreadable = { sourceFailed: true, error: "附件读取失败" };
function failure(e) {
  // yauzl 透传系统调用错误，损坏的压缩流也可能带 errno，不能仅凭数字判断。
  if (
    e === unreadable ||
    e?.syscall ||
    Object.hasOwn(require("node:os").constants.errno, e?.code)
  )
    return unreadable;
  return { error: e?.reason || "文件损坏、加密或结构不受支持" };
}
const limit = "超过解压或正文上限";
function rejectFile(reason = "文件损坏或结构不受支持") {
  throw { reason };
}
async function unpack(file, expected) {
  const { Readable } = require("node:stream");
  const keys = ["dev", "ino", "size", "mtimeNs", "ctimeNs"];
  // 依据来自独立头读，不能在这里用待验实体补齐。只有非索引摘录可明确没有清单摘要。
  if (!expected || keys.some(k => typeof expected[k] !== "bigint") ||
      expected.size < 0n || expected.size > 64000000n ||
      !(expected.hash === null || (typeof expected.hash === "string" &&
        /^[a-f0-9]{64}$/.test(expected.hash)))) throw unreadable;
  const size = Number(expected.size), pending = new Set();
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK, R_OK } = fs.constants;
  if (!Number.isInteger(O_NOFOLLOW)) throw unreadable;
  let handle, snapshot, closed = false, failed = false;
  function same(s) {
    if (!s.isFile() || s.nlink !== 1n || keys.some(k => s[k] !== expected[k]))
      throw unreadable;
  }
  async function verify() {
    try {
      // 路径仍可读不能代替已开句柄的身份。两者都须与同一次头读相合。
      same(await fs.lstat(file, { bigint: true }));
      await fs.access(file, R_OK);
      if (handle) same(await handle.stat({ bigint: true }));
    } catch {
      throw unreadable;
    }
  }
  await verify();
  try {
    handle = await fs.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    throw unreadable;
  }
  try {
    await verify();
    async function read(buffer, offset, length, position) {
      try {
        // 只从这一个描述符分次读取。中途失效不得凭末次状态恢复，也不能交付已读前缀。
        for (let done = 0; done < length;) {
          if (closed || failed) throw unreadable;
          await verify();
          if (closed || failed) throw unreadable;
          const n = Math.min(65536, length - done);
          const { bytesRead } = await handle.read(buffer, offset + done, n, position + done);
          if (!Number.isInteger(bytesRead) || bytesRead <= 0 || bytesRead > n) throw unreadable;
          await verify();
          done += bytesRead;
        }
      } catch {
        failed = true;
        throw unreadable;
      }
    }
    if (expected.hash !== null) {
      // 入索引只解析通过原件字节摘要核验的这一份内存，不能另读一遍来替先前的内容背书。
      const bytes = Buffer.allocUnsafe(size);
      await read(bytes, 0, size, 0);
      if (require("node:crypto").createHash("sha256").update(bytes).digest("hex") !== expected.hash)
        throw unreadable;
      snapshot = bytes;
    }
    const reader = new zip.RandomAccessReader();
    async function fill(buffer, offset, length, position) {
      if (closed || failed) throw unreadable;
      if (!Number.isSafeInteger(position) || position < 0 ||
          !Number.isSafeInteger(length) || length < 0 || length > size - position)
        rejectFile();
      if (snapshot) {
        if (snapshot.copy(buffer, offset, position, position + length) !== length) throw unreadable;
        return;
      }
      // 票据摘录只按 ZIP 所需区间读，不为没有清单摘要的外部附件另作整读。
      const task = read(buffer, offset, length, position);
      pending.add(task);
      try { await task; } finally { pending.delete(task); }
    }
    reader.read = (buffer, offset, length, position, callback) =>
      fill(buffer, offset, length, position).then(
        () => callback(null, length, buffer),
        callback,
      );
    reader._readStreamForRange = (start, end) => {
      async function* chunks() {
        for (let pos = start; pos < end;) {
          const chunk = Buffer.allocUnsafe(Math.min(65536, end - pos));
          await fill(chunk, 0, chunk.length, pos);
          pos += chunk.length;
          yield chunk;
        }
      }
      return Readable.from(chunks(), { objectMode: false });
    };
    const archive = await zip.fromRandomAccessReaderPromise(reader, size);
    return await unpackEntries(archive);
  } finally {
    // 解压报错可能早于底层读取结束。先停止发起、收齐在途读取，再末检同一描述符并只关一次。
    closed = true;
    try {
      await Promise.allSettled(pending);
      await verify();
      if (failed) throw unreadable;
    } finally {
      try { await handle.close(); } catch { throw unreadable; }
    }
  }
}
async function unpackEntries(archive) {
  const xml = new Map();
  let total = 0,
    actual = 0;
  try {
    if (archive.entryCount > 3000) rejectFile("超过解压条目上限 3000");
    await new Promise((resolve, reject) => {
      archive
        .on("error", reject)
        .on("end", resolve)
        .on("entry", (entry) => {
          const name = entry.fileName;
          if (entry.isEncrypted()) return reject({ reason: "需要密码" });
          if ((total += entry.uncompressedSize) > 64000000)
            return reject({ reason: "超过解压总量上限 64000000 字节" });
          // 按白名单流式读取到内存，不展开磁盘路径，也不请求外部关系。
          if (
            !/^(word\/document|xl\/(workbook|sharedStrings|worksheets\/[^/]+))\.xml$|^xl\/_rels\/workbook\.xml\.rels$/.test(
              name,
            )
          )
            return archive.readEntry();
          if (xml.has(name) || entry.uncompressedSize > 16000000)
            return reject({
              reason: "重复 XML 或超过解压单项上限 16000000 字节",
            });
          archive.openReadStream(entry, (e, stream) => {
            if (e) return reject(e);
            const chunks = [];
            stream
              .on("error", reject)
              .on("data", (data) => {
                if ((actual += data.length) > 32000000) {
                  stream.destroy();
                  reject({ reason: "超过解压 XML 累计上限 32000000 字节" });
                } else chunks.push(data);
              })
              .on("end", () => {
                xml.set(name, Buffer.concat(chunks).toString("utf8"));
                archive.readEntry();
              });
          });
        });
      archive.readEntry();
    });
    return xml;
  } finally {
    archive.close();
  }
}
function parse(xml, start, end = () => {}, text = () => {}) {
  if (!xml) rejectFile();
  const stack = [];
  const parser = new SaxesParser();
  parser.on("doctype", () => rejectFile());
  parser.on("opentag", (tag) => {
    if (stack.length > 128) rejectFile(limit);
    const name = tag.name.split(":").pop();
    stack.push(name);
    start(name, tag.attributes);
  });
  parser.on("closetag", () => end(stack.pop()));
  parser.on("text", (v) => text(stack.at(-1), v));
  parser.write(xml).close();
}
async function textBytes(file, expected) {
  // 解码成功不代表读完。头读、正文和末检须对应同一实体，不能把合法前缀发布成全文。
  const handle = await fs.open(file, "r");
  try {
    async function verify() {
      const stat = await handle.stat({ bigint: true });
      if (
        !stat.isFile() ||
        !expected ||
        ["dev", "ino", "size", "mtimeNs", "ctimeNs"].some(
          (key) => stat[key] !== expected[key],
        )
      )
        throw unreadable;
    }
    await verify();
    if (expected.size > 6000000n) throw unreadable;
    const data = Buffer.alloc(Number(expected.size));
    for (let offset = 0; offset < data.length;) {
      const length = data.length - offset;
      const { bytesRead } = await handle.read(data, offset, length, offset);
      if (!Number.isInteger(bytesRead) || bytesRead <= 0 || bytesRead > length)
        throw unreadable;
      offset += bytesRead;
    }
    await verify();
    return data;
  } finally {
    await handle.close();
  }
}
async function extract({ file, ext, expected }) {
  const parts = [];
  let size = 0, paragraphsOrCells = 0;
  const add = (loc, text, position, sheetTitle = false) => {
    if (!text.trim()) return;
    if ((size += text.length + loc.length) > 1500000)
      rejectFile("超过正文上限 1500000 单元");
    // 表名要可搜索并计入正文，但不挤占全文件的段格额度。缺少地址的有效格仍要计数。
    if (!sheetTitle && ++paragraphsOrCells > 50000)
      rejectFile("超过段落或单元格上限 50000");
    parts.push({ loc, text, source: "text", ...position });
  };
  if (["txt", "md", "markdown"].includes(ext)) {
    let data;
    try {
      data = await textBytes(file, expected);
    } catch {
      throw unreadable;
    }
    let text;
    try {
      text = new TextDecoder(
        data[0] === 255 && data[1] === 254 ? "utf-16le" : "utf-8",
        { fatal: true },
      ).decode(data);
    } catch {
      rejectFile("请转换为 UTF-8 文本");
    }
    if (text.includes("\0")) rejectFile("不支持的文本编码");
    text
      .split(/\r\n?|\n/)
      .forEach((line, i) => add("正文", line, { paragraph: i + 1 }));
  } else {
    const xml = await unpack(file, expected);
    let value = "",
      i = 0;
    if (ext === "docx") {
      parse(
        xml.get("word/document.xml"),
        (n) => {
          if (n === "p") value = "";
          if (n === "tab" || n === "br") value += " ";
        },
        (n) => {
          if (n === "p") add("段落 " + ++i, value, { paragraph: i });
        },
        (n, v) => {
          if (n === "t") value += v;
        },
      );
    } else {
      const rels = new Map(),
        sheets = new Map(),
        strings = [];
      parse(xml.get("xl/_rels/workbook.xml.rels"), (n, a) => {
        if (n === "Relationship" && a.TargetMode !== "External")
          rels.set(a.Id, a.Target);
      });
      parse(xml.get("xl/workbook.xml"), (n, a) => {
        if (n !== "sheet") return;
        const target = rels.get(a["r:id"]);
        if (!target) rejectFile();
        if (sheets.size >= 256) rejectFile("超过 256 张工作表上限");
        sheets.set(
          target.startsWith("/") ? target.slice(1) : "xl/" + target,
          a.name,
        );
      });
      if (!sheets.size) rejectFile();
      if (xml.has("xl/sharedStrings.xml"))
        parse(
          xml.get("xl/sharedStrings.xml"),
          (n) => {
            if (n === "si") value = "";
          },
          (n) => {
            if (n === "si") strings.push(value);
          },
          (n, v) => {
            if (n === "t") value += v;
          },
        );
      for (const [path, sheet] of sheets) {
        const sheetIndex = ++i;
        add("工作表", sheet, { sheet, sheetIndex }, true);
        let cell;
        parse(
          xml.get(path),
          (n, a) => {
            if (n === "c") {
              cell = a;
              value = "";
            }
          },
          (n) => {
            if (n === "c") {
              const v = cell.t === "s" ? strings[Number(value)] : value;
              if (v == null) rejectFile();
              add(sheet + " · " + (cell.r || "单元格"), v, {
                sheet,
                sheetIndex,
                cell: cell.r || null,
              });
            }
          },
          (n, v) => {
            if (n === "v" || n === "t") value += v;
          },
        );
      }
    }
  }
  return parts;
}
extract(workerData)
  // 仅供读者拒收不认识此契约的旧包。没有现场授权或对象核验时，协议标记本身不授予任何权限。
  .then((parts) => parentPort.postMessage(
    ["docx", "xlsx"].includes(workerData.ext)
      ? { parts, officeChecked: workerData.expected.hash === null ? "identity" : "sha256" }
      : { parts },
  ))
  .catch((e) => parentPort.postMessage(failure(e)));
