const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs/promises"),
  { SaxesParser } = require("saxes"),
  zip = require("yauzl");
const limit = "超过解压或正文上限";
function rejectFile(reason = "文件损坏或结构不受支持") {
  throw { reason };
}
async function unpack(file) {
  const archive = await new Promise((resolve, reject) =>
    zip.open(file, { lazyEntries: true }, (e, z) =>
      e ? reject(e) : resolve(z),
    ),
  );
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
async function extract({ file, ext }) {
  const parts = [];
  let size = 0;
  const add = (loc, text, position) => {
    if (!text.trim()) return;
    if ((size += text.length + loc.length) > 1500000)
      rejectFile("超过正文上限 1500000 单元");
    if (parts.length >= 50000) rejectFile("超过段落或单元格上限 50000");
    parts.push({ loc, text, source: "text", ...position });
  };
  if (["txt", "md", "markdown"].includes(ext)) {
    const data = await fs.readFile(file);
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
    const xml = await unpack(file);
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
        add("工作表", sheet, { sheet, sheetIndex });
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
  .then((parts) => parentPort.postMessage({ parts }))
  .catch((e) =>
    parentPort.postMessage({
      error: e.reason || "文件损坏、加密或结构不受支持",
    }),
  );
