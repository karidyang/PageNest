const $ = (id) => document.getElementById(id),
  esc = (v) =>
    String(v ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    ),
  icons = {
    home: "M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-8H9v8H4a1 1 0 0 1-1-1Z",
    inbox: "M3 14 6 4h12l3 10v6H3ZM3 14h5l2 3h4l2-3h5",
    star: "m12 2 3 6.5 7 1-5.1 5 1.2 7-6.1-3.3-6.1 3.3 1.2-7-5.1-5 7-1Z",
    all: "M4 5h4v14H4zm6 0h4v14h-4zm6 1 4 13",
    trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7",
    plus: "M12 5v14M5 12h14",
    search: "M17 10A7 7 0 1 1 3 10a7 7 0 1 1 14 0m-2 5 6 6",
    side: "M3 4h18v16H3zM9 4v16",
    x: "M6 6l12 12M6 18 18 6",
    left: "m14 6-6 6 6 6",
    right: "m10 6 6 6-6 6",
    grid: "M3 3h7v7H3zm11 0h7v7h-7zM3 14h7v7H3zm11 0h7v7h-7z",
    list: "M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11",
    doc: "M5 3h9l5 5v13H5zM14 3v6h5M9 13h6M9 17h4",
    img: "M3 4h18v16H3zM3 17l6-6 4 4 3-3 5 5M15 8h.5",
    chat: "M21 11a9 8 0 0 1-11 8l-6 2 1-5a9 8 0 1 1 16-5ZM8 11h.2m3.8 0h.2m3.8 0h.2",
    note: "M4 3h16v12l-6 6H4zM14 21v-6h6M8 8h8m-8 4h4",
    up: "M12 15V4m-5 5 5-5 5 5M4 15v5h16v-5",
    ok: "m4 12 5 5L20 6",
    sort: "M8 19V5L4 9M16 5v14l4-4",
    folder:
      "M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z",
    sheet: "M3 4h18v16H3zM3 9h18M3 14h18M10 9v11",
    edit: "m4 16 12-12 4 4L8 20l-5 1ZM13 7l4 4",
    info: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 11v5m0-9v.3",
    undo: "M4 5v6h6M4 11c8-10 18-4 16 4-1 4-5 6-10 5",
    clip: "M20 12 11 21A6 6 0 0 1 3 13L14 2a4 4 0 0 1 6 6L10 18a2 2 0 0 1-3-3l9-9",
    spark: "M10 3Q9 12 2 13q7 1 8 9 1-8 8-9-7-1-8-10ZM19 2v6m-3-3h6",
    layers: "M12 2 2 7l10 5 10-5ZM2 12l10 5 10-5M2 17l10 5 10-5",
    monitor: "M2 4h20v13H2zM12 17v4m-5 0h10",
    newFolder:
      "M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM12 11v6m-3-3h6",
    down: "M5 9l7 7 7-7",
    arrow: "M4 12h16m-6-6 6 6-6 6",
    box: "M3 8h18v12H3ZM2 4h20v4H2zm7 8h6",
    gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM19.4 13a7.5 7.5 0 0 0 0-2l2-1.6-2-3.4-2.4 1a7 7 0 0 0-1.7-1L15 3h-4l-.4 2.6a7 7 0 0 0-1.7 1l-2.4-1-2 3.4 2 1.6a7.5 7.5 0 0 0 0 2l-2 1.6 2 3.4 2.4-1a7 7 0 0 0 1.7 1L11 21h4l.4-2.6a7 7 0 0 0 1.7-1l2.4 1 2-3.4Z",
    open: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
    briefcase: "M3 7h18v13H3zM8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18",
    cube: "M12 3 20 7.5v9L12 21 4 16.5v-9ZM12 12l8-4.5M12 12v9M12 12 4 7.5",
    palette:
      "M4 4h7v7H4zm9 0h7v7h-7zM4 13h7v7H4zm9 3.5a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0",
  };

function i(n) {
  return (
    '<svg aria-hidden="true" class="i" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linejoin="round" stroke-linecap="round" viewBox="0 0 24 24"><path d="' +
    icons[n] +
    '"/></svg>'
  );
}
function ic(n, a, t, c = "") {
  return (
    '<button type="button" class="ic ' +
    c +
    '" data-a="' +
    a +
    '" title="' +
    t +
    '" aria-label="' +
    t +
    '">' +
    i(n) +
    "</button>"
  );
}

Object.assign(icons, {
  menu: "M4 6h16M4 12h16M4 18h16",
  minus: "M5 12h14",
  square: "M6 6h12v12H6z",
});
const themes = [
  {
    c: "#C27C00",
    tint: "#FFF6E0",
    from: "#FFC83D",
    to: "#E08A00",
    ico: "briefcase",
    name: "琥珀",
  },
  {
    c: "#0E7A4E",
    tint: "#E7F6EE",
    from: "#4FD18B",
    to: "#0F8A55",
    ico: "cube",
    name: "翠绿",
  },
  {
    c: "#0067C0",
    tint: "#E8F2FC",
    from: "#60CDFF",
    to: "#0067C0",
    ico: "palette",
    name: "天蓝",
  },
  {
    c: "#BF0077",
    tint: "#FCE8F3",
    from: "#FF6FB5",
    to: "#C2185B",
    ico: "layers",
    name: "莓红",
  },
  {
    c: "#5C2E91",
    tint: "#F1EAFA",
    from: "#B392F0",
    to: "#6B3FB8",
    ico: "folder",
    name: "紫罗兰",
  },
];
const colors = themes.map((t) => t.c);
const projVars = (k) => {
  const t = themes[k] || themes[0];
  return (
    "--p-accent:" +
    t.c +
    ";--p-tint:" +
    t.tint +
    ";--p-from:" +
    t.from +
    ";--p-to:" +
    t.to
  );
};
function tileIcon(k, ico, size = "") {
  const t = themes[k] || themes[0];
  return (
    '<span class="fx-tile ' +
    size +
    '" style="' +
    projVars(k) +
    '">' +
    i(ico || t.ico) +
    "</span>"
  );
}

function winFolder() {
  return '<svg class="win-folder" viewBox="0 0 32 32" aria-hidden="true"><path d="M3 8.5A2.5 2.5 0 0 1 5.5 6h6.4l2.6 2.6h12A2.5 2.5 0 0 1 29 11.1V24a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 3 24Z" fill="url(#wf-back)"/><path d="M3 13a2 2 0 0 1 2-2h22a2 2 0 0 1 2 2v11a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 3 24Z" fill="url(#wf-front)"/></svg>';
}
function extOf(n) {
  return (String(n || "").match(/\.([a-z0-9]{2,8})$/i) || [
    "",
    "",
  ])[1].toLowerCase();
}
const directory = (id) => folders.find((f) => f.id === id),
  children = (p, h) => folders.filter((f) => f.p === p && f.parent === h);
function ancestors(id) {
  let a = [];
  while (id) {
    let f = directory(id);
    if (!f) break;
    a.unshift(f);
    id = f.parent;
  }
  return a;
}
function pathName(p, h = 0) {
  return [proj(p), ...ancestors(h).map((f) => f.n)].join(" / ");
}
function pathValue(p, h = 0) {
  return p + "|" + h;
}
function destParts() {
  return $("dest").value.split("|").map(Number);
}
const kinds = ["全部", "组合资料", "文件", "图片", "聊天", "笔记"],
  names = {
    home: "首页",
    inbox: "收集箱",
    all: "全部资料",
    star: "我的收藏",
    trash: "回收站",
    settings: "设置",
  };
let picks = null;
let page = "home",
  filter = "全部",
  mode = "grid",
  rev = false,
  selected = 0,
  modal = "",
  draft = [],
  working = 0,
  chosenColor = 0,
  timer;
const projectId = () => (page[0] === "p" ? Number(page.slice(1)) : -1),
  proj = (n) => projects[n]?.n || "收集箱",
  col = (n) => colors[projects[n]?.k] || "#94a3b8",
  get = (id) => items.find((r) => r.id == id),
  dot = (p) => '<span class="dot" style="--c:' + col(p) + '"></span>';
const listed = (where = page) =>
  items.filter((r) =>
    where === "trash"
      ? r.deleted
      : !r.deleted &&
        (where === "star"
          ? r.fav
          : where === "inbox"
            ? r.p === -1
            : where[0] === "p"
              ? r.p === Number(where.slice(1))
              : true),
  );
function msg(t, command, execute) {
  clearNotice();
  const toast = $("toast"),
    notice = (timer = {});
  toast.textContent = t;
  if (command) {
    toast.insertAdjacentHTML("beforeend", btn(command, "撤销"));
    const button = toast.lastElementChild,
      session = accessToken;
    // 提示区不随页面重绘，旧按钮不能借用新库的同号记录或归档历史。
    notice.button = button;
    notice.expires = Date.now() + 10000;
    button.dataset.notice = "1";
    notice.run = (target) => {
      if (
        switching ||
        timer !== notice ||
        (notice.recycle && (!notice.current?.() || button.disabled || Date.now() >= notice.expires)) ||
        session !== accessToken ||
        target !== button ||
        !button.isConnected ||
        button.dataset.a !== command
      )
        return;
      clearNotice();
      return execute(session);
    };
  }
  notice.timeout = setTimeout(
    () => {
      if (timer !== notice) return;
      const back = notice.recycle && $("toast").contains(document.activeElement);
      clearNotice();
      if (back && !modal) $("head").querySelector('[data-a="search"]')?.focus();
    },
    command ? 10000 : 2600,
  );
}
function clearNotice() {
  clearTimeout(timer?.timeout);
  if (timer?.rebuild) $("toast").classList.remove("aboveRebuild");
  if (timer?.recycle) {
    $("toast").classList.remove("recycle");
    $("toast").removeAttribute("tabindex");
  }
  if (timer) timer.run = null;
  timer = null;
  $("toast").textContent = "";
}

function terms(s) {
  const set = new Set();
  for (const w of String(s)
    .slice(0, 8500)
    .toLowerCase()
    .replace(
      /\.(?:xlsx?|docx?|pdf|png|jpe?g|gif|csv|pptx?|webp|txt|zip)\b/g,
      "",
    )
    .match(/[\u3400-\u9fff]+|[a-z]{2,}/g) || []) {
    if (/^[a-z]/.test(w)) set.add(w);
    else for (let j = 1; j < w.length; j++) set.add(w.slice(j - 1, j + 1));
  }
  return [...set];
}
function corpus(r) {
  return [
    r.title,
    r.text,
    r.note,
    ...r.files.map((f) => f.original || f.name),
  ].join(" ");
}
function buildModel(omit = 0) {
  const docs = [],
    df = new Map(),
    byTerm = new Map(),
    vectors = new Set();
  function add(p, h, txt, title, kind) {
    let tokens = terms(txt);
    if (!tokens.length) return;
    // 同一路径下关键词完全相同的样本对排名贡献相同，只保留最近一条用于解释。
    const signature = JSON.stringify([p, h, kind, tokens]);
    if (vectors.has(signature)) return;
    vectors.add(signature);
    docs.push({ p, h, tokens, title, kind, txt, val: pathValue(p, h) });
    for (let t of tokens) df.set(t, (df.get(t) || 0) + 1);
  }
  projects.forEach((p, j) => add(j, 0, p.n, p.n, "项目名"));
  folders.forEach((f) => add(f.p, f.id, f.n, f.n, "目录名"));

  for (let r of listed("all"))
    if (r.p >= 0 && r.id !== omit)
      add(r.p, r.dir || 0, corpus(r), r.title, "同类资料");
  const weight = (t) =>
    Math.log((docs.length + 1) / ((df.get(t) || 0) + 1)) + 1;
  const norm = (ts) =>
    Math.sqrt(ts.reduce((acc, t) => acc + weight(t) ** 2, 0));
  docs.forEach((d) => {
    d.norm = norm(d.tokens);
    for (const token of d.tokens) {
      if (!byTerm.has(token)) byTerm.set(token, []);
      byTerm.get(token).push(d);
    }
  });
  return (str) => {
    let q = terms(str),
      length = norm(q),
      keys = new Set(q),
      rank = new Map();
    const candidates = new Set();
    for (const token of q)
      for (const d of byTerm.get(token) || []) candidates.add(d);
    for (let d of candidates) {
      let hit = d.tokens.filter((t) => keys.has(t));
      if (!hit.length) continue;
      let score =
        hit.reduce((a, t) => a + weight(t) ** 2, 0) / (length * d.norm);

      if (d.kind === "项目名") score *= 0.8;
      if (hit.length >= 3) score *= 1.17;
      if (!rank.has(d.val) || rank.get(d.val).score < score)
        rank.set(d.val, { ...d, score, hit });
    }
    let [best, next] = [...rank.values()].sort((a, b) => b.score - a.score);
    if (!best || best.score < 0.096)
      return { good: false, level: "none", why: "线索不足，保留当前位置。" };
    const strong =
        best.score >= 0.195 && (best.hit.length >= 2 || best.score >= 0.52),
      lead = !next || best.score >= next.score * 1.18,
      close = !!next && next.score >= 0.096 && !lead;
    const good = strong && lead,
      level = good ? "good" : close ? "close" : "none";
    const lower = str.toLowerCase();
    let pieces = best.txt
      .toLowerCase()
      .split(/[^\u3400-\u9fffa-z]+/)
      .filter(
        (w) =>
          w.length >= 2 &&
          lower.includes(w) &&
          !["pdf", "txt", "xlsx", "png", "docx"].includes(w),
      );
    if (!pieces.length) {
      for (let w of lower.match(/[\u3400-\u9fff]+|[a-z]+/g) || []) {
        let part = "";
        for (let j = 1; j < w.length; j++) {
          let two = w.slice(j - 1, j + 1);
          if (best.hit.includes(two)) {
            part = part ? part + w[j] : two;
          } else if (part) {
            pieces.push(part);
            part = "";
          }
        }
        if (part) pieces.push(part);
      }
    }
    const words = [...new Set(pieces.length ? pieces : best.hit)]
      .sort((a, b) => b.length - a.length)
      .slice(0, 3)
      .join("、");
    return {
      ...best,
      good,
      level,
      alt: close ? { p: next.p, h: next.h, val: next.val } : null,
      why:
        (level === "close"
          ? "两个候选接近 · "
          : !good
            ? "线索不足，保留当前位置 · "
            : "") +
        "匹配“" +
        words +
        "”" +
        (best.kind === "同类资料" ? "，与《" + best.title + "》相似" : ""),
    };
  };
}

let plan = [],
  draftModel = null,
  rec = null,
  pinned = false,
  basePath = "",
  autoFilled = false,
  initialForm = "",
  discarding = false,
  purgeIds = null,
  multiMode = "split",
  transfer = "copy",
  perFile = [];
let suggestionCache;
const suggestions = () => {
  if (suggestionCache?.db === settings) return suggestionCache.list;
  let predict = train();
  const list = listed("inbox").map((r) => ({ r, rec: predict(corpus(r)) }));
  suggestionCache = { db: settings, list };
  return list;
};
const LEVEL = {
  good: ["ready", "已匹配"],
  close: ["near", "候选接近"],
  none: ["", "线索不足"],
};

let reviewingOne;
function batch(one = 0) {
  reviewingOne = one;
  let predict = train(one);
  plan = (one ? [get(one)] : listed("inbox")).map((r) => {
    let rec = predict(corpus(r)),
      before = pathValue(r.p, r.dir || 0);
    return {
      r,
      rec,
      offline: rec,
      before,
      to: rec.level === "good" ? rec.val : before,
    };
  });
  renderReview();
}
function renderReview() {
  const one = reviewingOne,
    scroll = document.querySelector(".review")?.scrollTop || 0;
  const review = plan
    .map((v, j) => {
      let { r, rec } = v,
        [cls, label] = LEVEL[rec.level];
      let cands =
        rec.level === "close"
          ? [rec, rec.alt]
          : rec.level === "none" && rec.val
            ? [rec]
            : [];
      return (
        '<section class="propose" data-level="' +
        rec.level +
        '"><div class="row">' +
        type(r) +
        '<b class="tr grow" title="' +
        esc(r.title) +
        '">' +
        esc(r.title) +
        '</b><span class="status ' +
        cls +
        '">' +
        (rec.unavailable ? "暂不可用" : label) +
        "</span></div>" +
        '<div class="small reason">' +
        esc(
          pathName(r.p, r.dir) +
            " · " +
            (v.result ? "" : "离线匹配 · ") +
            rec.why,
        ) +
        modelButtons(v, j) +
        "</div>" +
        (cands.length
          ? '<div class="row cands">' +
            (rec.level === "none" ? '<span class="small">可参考</span>' : "") +
            cands
              .map(
                (c, k) =>
                  '<button data-a="candidate:' +
                  j +
                  ":" +
                  k +
                  '" class="chip">' +
                  esc(pathName(c.p, c.h)) +
                  "</button>",
              )
              .join("") +
            "</div>"
          : "") +
        '<div class="row choose"><span class="small">' +
        (one ? "移到" : "归入") +
        '</span><select class="grow" id="choose' +
        j +
        '" aria-label="为第' +
        (j + 1) +
        '条选择位置">' +
        options(...v.to.split("|").map(Number)) +
        '</select><button data-a="skip:' +
        j +
        '" class="skip">跳过</button></div></section>'
      );
    })
    .join("");
  const cnt = (k) => plan.filter((v) => v.rec.level === k).length;
  openDialog(
    "batch",
    one ? "AI 分类建议" : "AI 自动分类",
    '<div class="batchhead">' +
      i("spark") +
      "<div><b>" +
      (one
        ? "选择新的存放位置"
        : "收集箱共 " +
          plan.length +
          " 条：" +
          cnt("good") +
          " 条已匹配 · " +
          cnt("close") +
          " 条候选接近 · " +
          cnt("none") +
          " 条线索不足") +
      '</b><p>默认离线匹配，归档前可改选或跳过。模型仅分析点击的条目。</p></div></div><div class="review">' +
      (review ||
        '<div class="empty">收集箱已整理完。<p>粘贴一段聊天，或添加本地文件。</p><button data-a="add" class="outline">快速收集</button></div>') +
      '</div><div class="row actions batchactions"><small class="grow" id="batchStat"></small><button data-a="close" class="outline">取消</button><button class="forest" id="apply" data-a="apply">确认归档</button></div>',
    true,
  );
  document.querySelector(".review").scrollTop = scroll;
  plan.forEach((v, j) => {
    $("choose" + j).onchange = () => {
      v.pinned = true;
      v.to = $("choose" + j).value;
      batchCount();
    };
  });
  batchCount();
}
function batchCount() {
  let n = plan.filter((v) => v.before !== v.to).length;
  $("batchStat").textContent = "可撤销最近一次归档，重启后仍有效";
  $("apply").textContent = "确认归档 " + n + " 条";
  $("apply").disabled = !n || !!analysisJob;
}
const pad = (n) => String(n).padStart(2, "0");
function fmtTime(t) {
  const d = new Date(t);
  const now = new Date(),
    yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const day =
    d.toDateString() === now.toDateString()
      ? "今天"
      : d.toDateString() === yesterday.toDateString()
        ? "昨天"
        : "";
  if (day) return day + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  return (
    (d.getFullYear() === new Date().getFullYear()
      ? ""
      : d.getFullYear() + "年") +
    (d.getMonth() + 1) +
    "月" +
    d.getDate() +
    "日 " +
    pad(d.getHours()) +
    ":" +
    pad(d.getMinutes())
  );
}
function isAutoOrganizeUndoForProject(u, pid) {
  return Boolean(
    u &&
      u.kind === "auto-organize" &&
      Number.isInteger(pid) &&
      pid >= 0 &&
      Number.isInteger(u.organize?.projectIndex) &&
      u.organize.projectIndex === pid,
  );
}
function undoOrganizeProjectName(u) {
  const org = u?.organize || {};
  const list =
    typeof projects !== "undefined" && Array.isArray(projects)
      ? projects
      : settings?.projects;
  const liveName =
    Number.isInteger(org.projectIndex) &&
    typeof list?.[org.projectIndex]?.n === "string"
      ? list[org.projectIndex].n
      : "";
  const persisted =
    typeof org.projectName === "string" ? org.projectName.trim() : "";
  return liveName || persisted || "原项目";
}
function undoBar() {
  const u = machine().undo;
  if (!u) return "";
  if (u.kind === "auto-organize") {
    const org = u.organize || {};
    const projName = undoOrganizeProjectName(u);
    const extra = [
      org.templateName ? esc(org.templateName) : "",
      org.createdFolders?.length ? "新建 " + org.createdFolders.length + " 个目录" : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      '<div class="undobar org-undobar" id="undoBar">' +
      i("undo") +
      '<div class="grow"><b>最近一次智能整理<span class="undo-proj-tag">项目「' +
      esc(projName) +
      '」</span></b><span class="small">' +
      fmtTime(u.at) +
      " · " +
      u.count +
      " 条资料" +
      (extra ? " · " + extra : "") +
      '</span></div><button class="outline" id="autoOrganizeUndoBtn" data-a="autoOrganizeUndo">撤销本次整理</button></div>'
    );
  }
  return (
    '<div class="undobar" id="undoBar">' +
    i("undo") +
    '<div class="grow"><b>最近一次 AI 归档</b><span class="small">' +
    fmtTime(u.at) +
    " · " +
    u.count +
    ' 条资料</span></div><button class="outline" data-a="undo">撤销本次归档</button></div>'
  );
}

function formState() {
  return JSON.stringify(
    ["title", "text", "kind", "note", "src", "dest", "tags", "summary"]
      .map((id) => $(id).value)
      .concat(
        draft.map((f) => [f.key || f.ticket, f.name, f.size]),
        [
          transfer,
          multiMode,
          ...perFile.map((v) => v.to),
          !!$("syncName")?.checked,
        ],
      ),
  );
}
const isMulti = () => !working && draft.length > 1;
const mayPrefill = () => settings.prefill && !working && basePath === "-1|0";
function chipHTML(c, k, on) {
  return (
    '<button class="chip' +
    (on ? " on" : "") +
    '" data-a="useAI:' +
    k +
    '">' +
    (on ? i("ok") : "") +
    esc(pathName(c.p, c.h)) +
    "</button>"
  );
}
function draftHints() {
  if (modal !== "capture") return;
  const split = isMulti() && multiMode === "split";
  // 文本或附件变化后旧回答不能覆盖新草稿，也不能沿用已失效的推荐。
  if (
    draftResult &&
    (split ||
      JSON.stringify(currentInput()) !== JSON.stringify(draftResult.input))
  ) {
    stopAnalysis();
    draftResult = null;
  }
  $("destRow").hidden = split;
  $("aiHint").hidden = split;
  multiBox();
  if (split) {
    $("prefillTag").hidden = true;
    updateMove();
    return;
  }
  let query = [
    $("title").value,
    $("text").value,
    $("note").value,
    ...draft.map((f) => f.original || f.name),
  ]
    .join(" ")
    .trim();
  rec = draftResult?.rec || draftModel(query);
  if (!pinned && !rec.unavailable) {
    let auto = mayPrefill() && rec.level === "good";
    $("dest").value = auto ? rec.val : basePath;
    autoFilled = auto;
  }
  $("prefillTag").hidden = !autoFilled;
  let cur = $("dest").value,
    body;
  if (!query)
    body =
      '<p class="small">输入正文或添加文件后，根据本机目录与已有资料推荐位置。</p>';
  else if (rec.level === "good")
    body =
      '<div class="suggestion"><div class="row cands">' +
      chipHTML(rec, 0, cur === rec.val) +
      '</div><div class="small">' +
      esc(rec.why) +
      "</div></div>";
  else if (rec.level === "close")
    body =
      '<div class="suggestion"><div class="small">两个候选接近，未自动填入，请选择：</div><div class="row cands">' +
      chipHTML(rec, 0, cur === rec.val) +
      chipHTML(rec.alt, 1, cur === rec.alt.val) +
      '</div><div class="small">' +
      esc(rec.why) +
      "</div></div>";
  else
    body =
      '<p class="small">' +
      esc(rec.why) +
      "</p>" +
      (rec.val ? chipHTML(rec, 0, cur === rec.val) : "");
  let state =
    pinned && !working
      ? "已手动选择"
      : !settings.prefill
        ? "预填已关闭"
        : draftResult?.result
          ? "模型建议"
          : "离线匹配";
  if (autoFilled) state = "已预填";
  if (!draftResult?.result && state !== "离线匹配")
    state = "离线匹配 · " + state;
  $("aiHint").innerHTML =
    '<div class="row">' +
    i("spark") +
    '<b class="grow">AI 分类建议</b><span class="small">' +
    state +
    "</span></div>" +
    body +
    modelButtons(draftResult) +
    (rec.unavailable ? btn("retryAI", "重试分类") : "") +
    (autoFilled || (pinned && cur !== basePath)
      ? '<button class="resetdest" data-a="skipAI">不用预填，恢复原位置</button>'
      : "");
  updateMove();
}
function multiBox() {
  const el = $("multiBox");
  if (!el) return;
  if (!isMulti()) {
    el.innerHTML = "";
    return;
  }
  const fs = draft;
  let html = "";
  if (multiMode === "split") {
    perFile = fs.map((f) => {
      let old = perFile.find((v) => v.f === f);
      let rc = draftModel([f.name, $("text").value, $("note").value].join(" ")),
        auto = !pinned && mayPrefill() && rc.good;
      return old?.pinned
        ? { ...old, rc }
        : {
            f,
            rc,
            to: auto ? rc.val : pinned ? $("dest").value : basePath,
            auto,
            pinned: false,
          };
    });
    html +=
      '<p class="small">每个文件单独分类，标题留空时使用文件名。正文、备注、来源、标签和摘要将复制到各条。</p>' +
      perFile
        .map((v, j) => {
          const [cls, label] = LEVEL[v.rc.level];
          return (
            '<div class="perfile" data-level="' +
            v.rc.level +
            '"><div class="row">' +
            i(isImg(v.f.name) ? "img" : "clip") +
            '<b class="tr grow">' +
            esc(v.f.name) +
            " · " +
            ($("text").value.trim()
              ? "组合资料"
              : isImg(v.f.name)
                ? "图片"
                : "文件") +
            '</b><span class="status ' +
            cls +
            '">' +
            label +
            '</span></div><div class="row choose"><select id="pf' +
            j +
            '" class="grow" aria-label="' +
            esc(v.f.name) +
            " · " +
            ($("text").value.trim()
              ? "组合资料"
              : isImg(v.f.name)
                ? "图片"
                : "文件") +
            ' 的保存位置">' +
            options(...v.to.split("|").map(Number)) +
            "</select>" +
            (v.auto && !v.pinned && v.to === v.rc.val
              ? '<span class="prefill">' + i("spark") + "AI 预填</span>"
              : "") +
            "</div>" +
            '<div class="small">' +
            esc(v.rc.why) +
            "</div>" +
            (v.rc.val && v.rc.val !== v.to && v.rc.level !== "close"
              ? btn("pfpick:" + j + ":0", pathName(v.rc.p, v.rc.h), "chip")
              : "") +
            (v.rc.level === "close"
              ? '<div class="row cands">' +
                [v.rc, v.rc.alt]
                  .map(
                    (c, k) =>
                      '<button class="chip' +
                      (v.to === c.val ? " on" : "") +
                      '" data-a="pfpick:' +
                      j +
                      ":" +
                      k +
                      '">' +
                      esc(pathName(c.p, c.h)) +
                      "</button>",
                  )
                  .join("") +
                "</div>"
              : "") +
            "</div>"
          );
        })
        .join("");
  }
  el.innerHTML = html;
  if (multiMode === "split")
    perFile.forEach((v, j) => {
      const s = $("pf" + j);
      if (s)
        s.onchange = () => {
          v.to = s.value;
          v.pinned = true;
          draftHints();
        };
    });
}
function guard() {
  if (saving || ($("apply") && $("overlay").inert)) return;
  if (purgeIds) {
    continueEdit();
    return;
  }
  if (modal === "setup") return;
  if (
    modal === "capture" &&
    (initialForm !== formState() ||
      (!working &&
        ($("text").value.trim() || draft.length || $("title").value.trim())))
  ) {
    if (discarding) {
      continueEdit();
      return;
    }
    discarding = true;
    $("guard").innerHTML =
      '<div class="cover"><section class="dialog confirm" role="alertdialog" aria-label="放弃更改"><h2>放弃这次更改？</h2><p>' + ($("saveStatus")?.dataset.blocked ? "关闭将丢失当前草稿，不会撤销已经提交的操作。请先复制需要保留的内容。" : "未保存的正文、附件和备注将丢失。原文件不会被移动。") + '</p><div class="row"><button class="outline danger" data-a="discard">放弃更改</button><div class="grow"></div><button class="primary" id="stay" data-a="stay">继续编辑</button></div></section></div>';
    $("overlay").inert = true;
    $("stay").focus();
    return;
  }
  // 关闭搜索或核对提示后只回到仍在本页的入口，避免换库后借旧入口抢焦点。
  const back = modal === "search" && !switching ? searchOpener :
    (modal === "delete" || $("moveWarning")) && !switching ? $("body").querySelector('[data-a="detail:' + selected + '"]') ||
      $("head").querySelector('[data-a="search"]') : null;
  // 搜索可能已让给其他弹窗或焦点。关闭前保存归属，关闭后再确认没有新的返回目标。
  const origin = modal === "search" && rollbackSearch;
  const inside = origin && origin.input === $("q") && !discarding && !$("guard").firstElementChild &&
    $("overlay").contains(document.activeElement);
  closeDialog();
  if (document.activeElement !== document.body) return;
  if (origin && (!inside || !back || !settingsForeground() || !settingsView?.current() ||
      origin.status !== $("privacyStatus") || origin.session !== accessToken ||
      origin.root !== device.lib?.path || origin.id !== settings.id)) return;
  if (back?.isConnected) back.focus({ preventScroll: true });
  else if (origin) focusSettingsStatus(origin.status);
}
function continueEdit() {
  purgeIds = null;
  $("overlay").inert = false;
  discarding = false;
  $("guard").innerHTML = "";
  if (!modal) {
    $("body").parentNode.inert = false;
    $("side").inert = false;
    $("head").inert = false;
  }
  if (modal === "capture") $("text").focus();
}

function navCount(v) {
  const n = listed(v).length;
  return v === "inbox"
    ? n
      ? '<span class="badge-attn">' + n + "</span>"
      : ""
    : "<small>" + n + "</small>";
}
function nav(n, v, ico, show = false) {
  return (
    '<button class="nav ' +
    (v === page ? "active" : "") +
    '" data-a="go:' +
    v +
    '" ' +
    (v[0] === "p" || v === "inbox"
      ? 'data-p="' + (v === "inbox" ? -1 : v.slice(1)) + '"'
      : "") +
    ">" +
    ico +
    '<span class="tr grow" title="' +
    esc(n) +
    '">' +
    esc(n) +
    "</span>" +
    (show ? navCount(v) : "") +
    "</button>"
  );
}
const navSq = (n) => '<span class="nav-sq" style="--c:' + col(n) + '"></span>';
function totalProjectLooseCount() {
  return items.filter((r) => !r.deleted && r.p >= 0 && (r.dir || 0) === 0).length;
}
function sidebar() {
  const looseAll = totalProjectLooseCount();
  $("side").innerHTML =
    ["home", "inbox", "all", "star"]
      .map((n) => nav(names[n], n, i(n), n === "inbox"))
      .join("") +
    '<button class="nav nav-org" id="sideAutoOrganizeBtn" data-a="openAutoOrganizeGlobal">' +
    i("spark") +
    '<span class="tr grow">智能整理</span>' +
    (looseAll ? '<span class="org-nav-count">' + looseAll + "</span>" : "") +
    "</button>" +
    '<div class="nav-sep"></div><div class="cap row"><span class="grow">我的项目</span>' +
    ic("plus", "new", "新建项目") +
    "</div>" +
    projects.map((p, n) => nav(p.n, "p" + n, navSq(n), true)).join("") +
    '<div class="nav-sep"></div><div class="cap">按类型浏览</div>' +
    kinds
      .slice(1)
      .map(
        (n, j) =>
          '<button class="nav ' +
          (page === "all" && filter === n ? "active" : "") +
          '" data-a="kind:' +
          n +
          '">' +
          i(["layers", "doc", "img", "chat", "note"][j]) +
          '<span class="grow">' +
          n +
          "</span></button>",
      )
      .join("") +
    '<div class="bottom">' +
    nav("回收站", "trash", i("trash")) +
    nav("设置", "settings", i("gear")) +
    "</div>";
}
function head() {
  const win = pc === 1,
    shortcut = win ? "Ctrl" : "⌘";
  const traffic = "<span class=traffic></span>",
    caps = "<span class=caption-btns></span>";
  const appIcon =
    '<img class="app-mark-img" src="assets/svg/pagenest-logo-mark-fullbleed.svg" width="22" height="22" alt="" aria-hidden="true" draggable="false">';
  $("head").innerHTML =
    '<div class="tb-left">' +
    (win ? "" : traffic) +
    ic("menu", "side", "切换导航") +
    '<span class="app-mark">' +
    appIcon +
    '</span><span class="app-name">拾页</span><span class="app-lib">' +
    machine().label +
    " 本机资料库</span></div>" +
    '<button class="finder" data-a="search" aria-label="搜索本机资料">' +
    i("search") +
    '<span class="grow" style="text-align:left">搜索资料、附件或备注</span><kbd>' +
    shortcut +
    " K</kbd></button>" +
    '<div class="tb-right">' +
    (win ? caps : "") +
    "</div>";
}

const isImg = (n) => /\.(png|jpe?g|gif|webp|bmp|avif|heic)$/i.test(n || ""),
  isText = (n) => /\.(txt|md|markdown)$/i.test(n || "");
function diskName(r) {
  return r && (r.kind === "文件" || r.kind === "图片")
    ? r.files.length === 1
      ? r.files[0].name
      : r.files.length
        ? ""
        : r.fname || ""
    : "";
}
const single = (r) =>
  !!r &&
  (r.kind === "文件" || r.kind === "图片") &&
  r.files.length <= 1 &&
  !!diskName(r);
function kb(n) {
  n = +n || 0;
  return n < 1024
    ? n + " B"
    : n >= 1048576
      ? (n / 1048576).toFixed(1) + " MB"
      : Math.max(1, Math.ceil(n / 1024)) + " KB";
}
function sizeOf(r) {
  return (
    r.files.reduce((a, f) => a + (+f.size || 0), 0) +
    (r.files.length ? 0 : r.fsize || 0) +
    new Blob([r.text || "", r.note || ""]).size
  );
}
function extInfo(n) {
  const x = extOf(n),
    map = {
      pdf: ["PDF 文档", "#C42B1C", "doc"],
      doc: ["Word 文档", "#185ABD", "doc"],
      docx: ["Word 文档", "#185ABD", "doc"],
      xls: ["Excel 表格", "#107C41", "sheet"],
      xlsx: ["Excel 表格", "#107C41", "sheet"],
      csv: ["CSV 表格", "#107C41", "sheet"],
      ppt: ["演示文稿", "#C43E1C", "doc"],
      pptx: ["演示文稿", "#C43E1C", "doc"],
      zip: ["压缩包", "#616161", "doc"],
      jpg: ["图片", "#7A4FBF", "doc"],
      jpeg: ["图片", "#7A4FBF", "doc"],
      png: ["图片", "#7A4FBF", "doc"],
      gif: ["图片", "#7A4FBF", "doc"],
      webp: ["图片", "#7A4FBF", "doc"],
      bmp: ["图片", "#7A4FBF", "doc"],
      avif: ["图片", "#7A4FBF", "doc"],
      heic: ["图片", "#7A4FBF", "doc"],
      txt: ["文本", "#5C5C5C", "doc"],
      md: ["Markdown", "#5C5C5C", "doc"],
      markdown: ["Markdown", "#5C5C5C", "doc"],
    },
    m = map[x] || ["文件", "#616161", "doc"];
  return { x: (x || "FILE").toUpperCase(), label: m[0], c: m[1], shape: m[2] };
}
function fileCard(name, size) {
  const e = extInfo(name);
  const body =
    e.shape === "sheet"
      ? '<div class="paper-grid"><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i><i></i></div>'
      : '<div class="paper-lines"><i style="width:92%"></i><i style="width:78%"></i><i style="width:85%"></i><i style="width:54%"></i></div>';
  return (
    '<div class="preview"><div class="sheet-stage"><div class="paper-mock"><div class="paper-top"><span class="ext-tag" style="--e:' +
    e.c +
    '">' +
    e.x +
    '</span><span class="paper-size">' +
    kb(size) +
    '</span></div><div class="paper-name tr">' +
    esc(name) +
    "</div>" +
    body +
    "</div></div></div>"
  );
}
const fm = () => (pc ? "资源管理器" : "访达");
function md(s) {
  let out = "",
    list = "";
  const inl = (t) =>
    esc(t)
      .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
      .replace(/`([^`]+)`/g, "<code>$1</code>");
  const close = () => {
    let c = list ? "</" + list + ">" : "";
    list = "";
    return c;
  };
  for (const line of String(s || "").split("\n")) {
    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)/))) {
      out +=
        close() +
        "<h" +
        (m[1].length + 2) +
        ">" +
        inl(m[2]) +
        "</h" +
        (m[1].length + 2) +
        ">";
    } else if ((m = line.match(/^\s*[-*]\s+(.*)/))) {
      if (list !== "ul") out += close() + "<ul>";
      list = "ul";
      out += "<li>" + inl(m[1]) + "</li>";
    } else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) {
      if (list !== "ol") out += close() + "<ol>";
      list = "ol";
      out += "<li>" + inl(m[1]) + "</li>";
    } else if (!line.trim()) out += close();
    else out += close() + "<p>" + inl(line) + "</p>";
  }
  return out + close();
}
const textOf = (r) =>
  r.files.length === 1 && r.files[0].content != null
    ? r.files[0].content
    : r.text;
function textView(name, src) {
  return (
    '<div class="mdview">' +
    (src == null || src === ""
      ? '<p class="small">空文件</p>'
      : /\.(md|markdown)$/i.test(name)
        ? md(src)
        : "<pre>" + esc(src) + "</pre>") +
    "</div>"
  );
}

function preview(r) {
  if (r.kind === "组合资料" && r.text) {
    return (
      '<div class="preview"><div class="bundle-preview"><div class="k-label">' +
      i("chat") +
      esc(r.src || "文字摘录") +
      "</div><p>" +
      esc(r.text) +
      '</p><div class="bundle-atts">' +
      r.files
        .slice(0, 2)
        .map(
          (f) =>
            '<span class="tr">' +
            i(isImg(f.name) ? "img" : "clip") +
            esc(f.name) +
            "</span>",
        )
        .join("") +
      "</div></div></div>"
    );
  }
  return standardPreview(r);
}
function standardPreview(r) {
  let file = r.files.find((f) => f.url),
    t = esc(r.text),
    dn = diskName(r);
  if (file)
    return (
      '<div class="preview"><img loading="lazy" src="' +
      esc(file.url || file.data) +
      '" alt="所选图片"></div>'
    );

  if (dn && isText(dn)) {
    const src = textOf(r);
    return (
      '<div class="preview"><div class="doc-preview"><div class="k-label">' +
      i("note") +
      (/\.txt$/i.test(dn) ? "纯文本" : "Markdown") +
      "</div><p>" +
      esc(
        String(src || "")
          .replace(/^\s*(?:[-*]|\d+[.)])\s+/gm, "· ")
          .replace(/[#*`]/g, "")
          .replace(/\n\s*\n+/g, "\n")
          .trim() || "暂无正文",
      ) +
      "</p></div></div>"
    );
  }
  if (dn && isImg(dn))
    return (
      '<div class="preview imgph">' +
      i("img") +
      '<small class="tr" style="max-width:90%">' +
      esc(dn) +
      "</small></div>"
    );
  if (dn) return fileCard(dn, sizeOf(r));
  const cls =
    r.kind === "聊天" ? "is-chat" : r.kind === "笔记" ? "is-note" : "";
  return (
    '<div class="preview"><div class="doc-preview ' +
    cls +
    '"><div class="k-label">' +
    i(r.kind === "聊天" ? "chat" : r.kind === "文件" ? "clip" : "note") +
    (r.kind === "聊天"
      ? "聊天摘录"
      : r.kind === "文件"
        ? "本地附件"
        : r.kind === "组合资料"
          ? "组合资料"
          : "文字笔记") +
    "</div><p>" +
    (t || esc(r.files.map((f) => f.name).join("、")) || "暂无正文") +
    "</p></div></div>"
  );
}
function type(r) {
  let n =
    r.kind === "组合资料"
      ? ["layers", "#0E7A4E"]
      : r.kind === "聊天"
        ? ["chat", "#005FB8"]
        : r.kind === "笔记"
          ? ["note", "#9D5D00"]
          : r.kind === "图片"
            ? ["img", "#7A4FBF"]
            : isText(diskName(r))
              ? ["note", "#5C5C5C"]
              : /xlsx|xls|csv/i.test(diskName(r) || r.title)
                ? ["sheet", "#107C41"]
                : [
                    "doc",
                    /pdf/i.test(diskName(r) || r.title) ? "#C42B1C" : "#185ABD",
                  ];
  return '<span class="type" style="--t:' + n[1] + '">' + i(n[0]) + "</span>";
}
const meta = (r) =>
    '<div class="meta" title="' +
    esc(r.kind + " · " + pathName(r.p, r.dir)) +
    '">' +
    dot(r.p) +
    '<span class="tr">' +
    esc(
      pathName(r.p, r.dir) +
        (r.kind === "组合资料" ? " · " + r.files.length + " 个附件" : ""),
    ) +
    '</span><span>·</span><span style="flex:none">' +
    r.when +
    "</span></div>",
  star = (r) =>
    r.deleted
      ? ""
      : ic(
          "star",
          "fav:" + r.id,
          r.fav ? "取消收藏" : "收藏",
          "star " + (r.fav ? "on" : ""),
        );
function selectionBar() {
  return (
    '<div class="selection-bar row"><div class="grow" aria-live="polite"><b>已选 ' +
    picks.size +
    " 条</b><small>按点选顺序合并</small></div>" +
    btn("stopPicking", "取消选择") +
    '<button class="primary" data-a="mergePreview" ' +
    (picks.size < 2 ? "disabled" : "") +
    ">合并资料</button></div>"
  );
}
function togglePick(id) {
  // 单次勾选只更新受影响的序号，避免重建长列表导致失焦和滚动跳动。
  const button = $("body").querySelector('[data-a="chooseItem:' + id + '"]');
  if (!button) return;
  if (picks.delete(id)) {
    let index = 0;
    for (const key of picks.keys()) picks.set(key, ++index);
    for (const badge of $("body").querySelectorAll(
      '[aria-pressed="true"] .pick-number',
    )) {
      badge.textContent =
        picks.get(+badge.closest("[data-id]").dataset.id) || "";
    }
  } else {
    picks.set(id, picks.size + 1);
    button.querySelector(".pick-number").textContent = picks.size;
  }
  button.setAttribute("aria-pressed", String(picks.has(id)));
  const bar = $("body").querySelector(".selection-bar");
  bar.querySelector("b").textContent = "已选 " + picks.size + " 条";
  bar.querySelector('[data-a="mergePreview"]').disabled = picks.size < 2;
}
function pickAttributes(r, selectable) {
  if (!selectable) return 'data-a="detail:' + r.id + '"';
  return (
    'data-a="chooseItem:' +
    r.id +
    '" aria-pressed="' +
    picks.has(r.id) +
    '" aria-label="选择 ' +
    esc(r.title) +
    '"'
  );
}
function pickIndicator(r) {
  const order = picks.get(r.id);
  return (
    '<span class="pick-number" aria-hidden="true">' + (order || "") + "</span>"
  );
}
function tile(r) {
  return (
    '<div class="tile ' +
    (!picks && selected === r.id ? "chosen" : "") +
    '" data-id="' +
    r.id +
    '" draggable="' +
    !picks +
    '"><button class="hit" ' +
    pickAttributes(r, picks) +
    ">" +
    (picks ? pickIndicator(r) : "") +
    preview(r) +
    '<div class="info"><div class="row">' +
    type(r) +
    '<span class="info-title tr">' +
    esc(r.title) +
    "</span></div>" +
    meta(r) +
    "</div></button>" +
    (picks ? "" : star(r)) +
    "</div>"
  );
}
function row(r, selectable = false) {
  return (
    '<div class="entry ' +
    (!selectable && selected === r.id ? "selected" : "") +
    '" draggable="' +
    !selectable +
    '" data-id="' +
    r.id +
    '"><button ' +
    pickAttributes(r, selectable) +
    ">" +
    (selectable ? pickIndicator(r) : "") +
    type(r) +
    '<div class="grow"><div class="tr"><b>' +
    esc(r.title) +
    "</b></div>" +
    meta(r) +
    "</div></button>" +
    (selectable ? "" : star(r)) +
    "</div>"
  );
}
function detail(r) {
  return (
    '<div class="row">' +
    type(r) +
    '<h2 class="grow">' +
    esc(r.title) +
    "</h2>" +
    star(r) +
    "</div>" +
    '<button class="where" data-a="locate:' +
    r.id +
    '">' +
    i("folder") +
    esc(
      r.deleted
        ? "回收站 · 原位置 " + pathName(r.p, r.dir)
        : pathName(r.p, r.dir),
    ) +
    "</button>" +
    "<small>" +
    esc(new Date(r.created).toLocaleString()) +
    " · 来源 " +
    esc(r.src || "未知") +
    "</small>" +
    splitUndoBar(r) +
    mergeUndoBar(r) +
    '<p class="detailtext">' +
    esc(r.text) +
    "</p>" +
    (!r.deleted && r.files.length > 1
      ? '<div class="row split-action"><span class="grow">' +
        r.files.length +
        " 个附件</span>" +
        btn("split:" + r.id, "一键拆分") +
        "</div>"
      : "") +
    attachmentList(r) +
    (r.tags || r.summary
      ? '<p class="detailtext">' +
        esc(r.tags) +
        "<br>" +
        esc(r.summary) +
        "</p>"
      : "") +
    (r.note
      ? '<div class="line"></div><small>我的备注</small><p class="detailtext">' +
        esc(r.note) +
        "</p>"
      : "") +
    '<div class="row actions">' +
    (r.deleted
      ? '<button class="primary" data-a="restore:' +
        r.id +
        '">' +
        i("undo") +
        '恢复资料</button><span class="grow"></span><button class="outline danger" data-a="purge:' +
        r.id +
        '">' +
        i("trash") +
        "永久删除</button>"
      : '<button class="primary" data-a="move:' +
        r.id +
        '">' +
        i("folder") +
        (r.p === -1 ? "归入项目" : "移动到") +
        '</button><button class="outline" data-a="edit:' +
        r.id +
        '">' +
        i("edit") +
        '编辑</button><button class="outline tone" data-a="batch:' +
        r.id +
        '">' +
        i("spark") +
        'AI 分类</button><span class="grow"></span>' +
        ic("trash", "del:" + r.id, "移入回收站", "danger")) +
    "</div>"
  );
}

const KIND_COLORS = {
  组合资料: "#0E7A4E",
  文件: "#185ABD",
  图片: "#8764B8",
  聊天: "#0099BC",
  笔记: "#E3A100",
};
function kindBar(rs) {
  return (
    '<div class="kind-bar" aria-hidden="true">' +
    Object.keys(KIND_COLORS)
      .map((k) => {
        const n = rs.filter((r) => r.kind === k).length;
        return n
          ? '<i style="flex:' + n + ";background:" + KIND_COLORS[k] + '"></i>'
          : "";
      })
      .join("") +
    "</div>"
  );
}
function legend(rs) {
  return (
    '<div class="kind-legend">' +
    Object.keys(KIND_COLORS)
      .map((k) => {
        const n = rs.filter((r) => r.kind === k).length;
        return n
          ? '<span><i style="background:' +
              KIND_COLORS[k] +
              '"></i>' +
              k +
              " " +
              n +
              "</span>"
          : "";
      })
      .join("") +
    "</div>"
  );
}

function projectCard(p, n) {
  const rs = listed("p" + n),
    dirs = folders.filter((f) => f.p === n).length,
    latest = rs.length
      ? fmtTime(rs.reduce((max, r) => Math.max(max, r.updated), 0))
      : "暂无更新";
  return (
    '<button data-a="go:p' +
    n +
    '" data-p="' +
    n +
    '" class="project">' +
    '<div class="proj-top">' +
    tileIcon(p.k) +
    '<div class="grow"><div class="proj-title tr">' +
    esc(p.n) +
    '</div><div class="proj-sub">' +
    rs.length +
    " 份资料 · " +
    (dirs ? dirs + " 个文件夹" : "无子文件夹") +
    "</div></div>" +
    i("right") +
    "</div>" +
    kindBar(rs) +
    '<div class="proj-foot"><span>最近更新</span><span>' +
    esc(latest) +
    "</span></div>" +
    "</button>"
  );
}

function listView(rs) {
  return mode === "grid"
    ? '<div class="tiles">' + rs.map(tile).join("") + "</div>"
    : '<div class="list">' + rs.map((r) => row(r, picks)).join("") + "</div>";
}

function projectTop(p, rs) {
  const childrenHere = children(p, here),
    k = projects[p].k,
    t = themes[k] || themes[0];
  const all = listed().filter(
    (r) => !here || ancestors(r.dir).some((f) => f.id === here),
  );
  const crumbs =
    '<nav class="breadcrumb" aria-label="当前位置"><button data-a="go:p' +
    p +
    '" class="crumb">' +
    esc(proj(p)) +
    "</button>" +
    ancestors(here)
      .map(
        (f) =>
          '<span class="crumb-sep" aria-hidden="true">' +
          i("right") +
          '</span><button class="crumb" data-a="folder:' +
          f.id +
          '">' +
          esc(f.n) +
          "</button>",
      )
      .join("") +
    "</nav>";
  const looseCount = items.filter(
    (r) => !r.deleted && r.p === p && (r.dir || 0) === 0,
  ).length;
  const ph =
    '<div class="page-head">' +
    crumbs +
    '<div class="page-cmds">' +
    (here
      ? '<button class="btn" data-a="up">' + i("left") + "上一级</button>"
      : "") +
    '<button class="btn org-entry-btn" id="autoOrganizeBtn" data-a="openAutoOrganize">' +
    i("spark") +
    "智能整理" +
    (looseCount
      ? '<span class="org-count-badge"> · ' + looseCount + "</span>"
      : "") +
    '</button><button class="btn" data-a="mkdir">' +
    i("newFolder") +
    '新建文件夹</button><button class="btn accent" data-a="add">' +
    i("plus") +
    "快速收集</button></div></div>";
  const hero =
    '<section class="proj-hero card">' +
    tileIcon(k, here ? "folder" : t.ico, "lg") +
    '<div class="grow"><div class="hero-title tr">' +
    (here ? "文件夹概览" : "项目概览") +
    '</div><div class="hero-sub">' +
    machine().label +
    " 本机资料库 · 当前目录 <b>" +
    rs.length +
    "</b> 条 · 含子目录共 <b>" +
    all.length +
    '</b> 条</div></div><div class="hero-mix">' +
    kindBar(all) +
    legend(all) +
    "</div></section>";
  let fh =
    '<div class="sec-head"><h2>文件夹</h2><span class="sec-num">' +
    childrenHere.length +
    '</span></div><div class="folders">';
  fh +=
    childrenHere
      .map((f) => {
        const cnt = items.filter(
            (r) =>
              !r.deleted &&
              r.p === p &&
              ancestors(r.dir).some((v) => v.id === f.id),
          ).length,
          num = children(p, f.id).length;
        return (
          '<button class="dir" data-a="folder:' +
          f.id +
          '" data-p="' +
          p +
          '" data-dir="' +
          f.id +
          '">' +
          winFolder() +
          '<div class="grow"><h3 class="tr">' +
          esc(f.n) +
          '</h3><small class="tr">' +
          (num + " 个子文件夹 · ") +
          cnt +
          " 条资料</small></div>" +
          i("right") +
          "</button>"
        );
      })
      .join("") ||
    '<button class="firstdir" data-a="mkdir">' +
      i("plus") +
      "在这里新建子文件夹</button>";
  return (
    ph +
    (isAutoOrganizeUndoForProject(machine().undo, projectId()) ? undoBar() : "") +
    hero +
    fh +
    "</div>"
  );
}

const stat = (n, l, cls) =>
  '<div class="ai-stat ' +
  cls +
  '"><b>' +
  n +
  "</b><span>" +
  l +
  "</span></div>";
function sourceBar() {
  const rs = suggestions(),
    n = rs.filter((v) => v.rec.level === "good").length,
    c = rs.filter((v) => v.rec.level === "close").length,
    u = rs.length - n - c,
    shortcut = pc ? "Ctrl+V" : "⌘V";
  return (
    '<section class="quick-grid" aria-label="收集与整理">' +
    '<div class="qcard drop-pad" data-p="' +
    projectId() +
    '" data-dir="' +
    here +
    '">' +
    '<div class="q-head">' +
    tileIcon(2, "up") +
    '<div class="grow"><h3 class="q-title">收集资料</h3><p class="q-desc">把文件拖到这里，或按 ' +
    shortcut +
    " 粘贴聊天和截图。默认复制并保留原件，多文件默认分别保存。</p></div></div>" +
    '<div class="q-actions"><button class="btn accent" data-a="chooseFiles">' +
    i("up") +
    '选择文件</button><button class="btn" data-a="add">' +
    i("note") +
    "新建笔记</button></div>" +
    "</div>" +
    '<div class="qcard ai-card">' +
    '<div class="q-head"><span class="fx-tile ai">' +
    i("spark") +
    '</span><div class="grow"><h3 class="q-title">AI 自动分类</h3><p class="q-desc">收集箱共 ' +
    rs.length +
    " 条资料，只在本机匹配，归档后可以撤销。</p></div></div>" +
    '<div class="ai-stats">' +
    stat(n, "可直接归档", "ok") +
    stat(c, "候选接近", "near") +
    stat(u, "需手动确认", "none") +
    '<button class="btn accent" data-a="batch">' +
    (rs.length ? "查看建议" : "打开面板") +
    "</button></div>" +
    "</div>" +
    "</section>" +
    (machine().undo?.kind === "auto-organize" ? "" : undoBar())
  );
}

function stats(rs) {
  const files = rs.flatMap((r) => [...r.files, ...r.removed]);
  return {
    n: rs.length,
    files: files.length,
    bytes:
      files.reduce((n, f) => n + f.size, 0) +
      rs.reduce((n, r) => n + new Blob([r.text, r.note]).size, 0),
  };
}
function trashBar() {
  const rs = listed("trash"),
    s = stats(rs);
  return (
    '<div class="trashbar">' +
    i("info") +
    '<div class="grow"><b>回收站中的资料会一直保留</b><span class="small">只有手动永久删除或清空后才会从磁盘移除。当前 ' +
    s.n +
    " 条资料 · " +
    s.files +
    " 个附件 · " +
    kb(s.bytes) +
    '</span></div><button class="outline danger" data-a="purge:all" ' +
    (rs.length ? "" : "disabled") +
    ">" +
    i("trash") +
    "清空回收站</button></div>"
  );
}
function lockForConfirm(html, focus = "stay") {
  clearNotice();
  discarding = true;
  $("guard").innerHTML = '<div class="cover">' + html + "</div>";
  $("overlay").inert = true;
  if (!modal) $("body").parentNode.inert = true;
  $("side").inert = true;
  $("head").inert = true;
  $(focus)?.focus();
}
function askPurge(x) {
  const rs = x === "all" ? listed("trash") : [get(x)].filter(Boolean);
  if (!rs.length) return;
  purgeIds = rs.map((r) => r.id);
  const s = stats(rs);
  lockForConfirm(
    '<section class="dialog confirm purge" role="alertdialog" aria-label="永久删除"><h2>' +
      (x === "all" ? "清空回收站？" : "永久删除这条资料？") +
      "</h2>" +
      (x === "all"
        ? ""
        : '<p class="tr" style="padding:8px 0 0">' +
          esc(rs[0].title) +
          "</p>") +
      '<div class="purgestat"><div><b id="pN">' +
      s.n +
      '</b><small>条资料</small></div><div><b id="pF">' +
      s.files +
      '</b><small>个附件</small></div><div><b id="pB">' +
      kb(s.bytes) +
      '</b><small>占用空间</small></div></div><p class="warnline">' +
      i("info") +
      '此操作不可撤销。资料和附件将从磁盘永久删除，无法再恢复。</p><div class="row"><button class="outline danger" data-a="purgeOk">永久删除</button><div class="grow"></div><button class="primary" id="stay" data-a="stay">取消</button></div></section>',
  );
}
function viewToggle() {
  return (
    '<div class="seg-view" role="group" aria-label="切换视图"><button class="' +
    (mode === "grid" ? "sel" : "") +
    '" data-a="grid" aria-pressed="' +
    (mode === "grid") +
    '">' +
    i("grid") +
    '卡片</button><button class="' +
    (mode === "list" ? "sel" : "") +
    '" data-a="list" aria-pressed="' +
    (mode === "list") +
    '">' +
    i("list") +
    "列表</button></div>"
  );
}

// 搜索框可以覆盖设置页，两个按钮各自关联就近的说明，避免读到被遮住的提示。
const indexAuthNotice = "仅在本机离线建立搜索索引，重开自动续建；向 AI 发送内容仍需单独勾选。";
function rebuildControl(id, cls, label = "重建索引") {
  return (
    '<div class="row rebuild-control"><small class="grow" id="' +
    id +
    '">' +
    indexAuthNotice +
    '</small><button class="' +
    cls +
    '" data-a="rebuildIndex" aria-describedby="' +
    id +
    '">' +
    esc(label) +
    "</button></div>"
  );
}

// 页面只负责沿用原来的忙态和提示。真正发送的函数由隔离预加载仅在本次原生分发栈内给出。
function bindRebuildControl(entry) {
  const session = accessToken, fromSearch = entry === "searchRebuild";
  const anchor = $(entry);
  const buttons = fromSearch
    ? (anchor?.nextElementSibling ? [anchor.nextElementSibling] : [])
    : Array.from(anchor?.previousElementSibling?.querySelectorAll?.('button[data-a="rebuildIndex"]') || []);
  let followUp = false,
    lastPressedBtn = null;
  for (const button of buttons) {
    button.onmousedown = e => {
      lastPressedBtn = button;
      followUp = e.button === 0 && e.detail > 1;
      if (followUp) e.preventDefault();
    };
    button.onkeydown = () => {
      lastPressedBtn = button;
      followUp = false;
    };
  }
  desktop.bindRebuild(entry, session, (submit, retryPrepare) => {
    if (followUp) return;
    if (session !== accessToken || switching || saving || discarding ||
        (fromSearch ? modal !== "search" :
          modal || !settingsView?.current() ||
          (innerWidth <= 740 && !$("demo").classList.contains("compact")))) return;
    if (!submit) {
      if (retryPrepare === true) bindRebuildControl(entry);
      clearRebuildMessage();
      return showRebuildMessage(rebuildRound,"请确认完整说明可见并核对本库状态，操作未发出");
    }
    act("rebuildIndex", submit, lastPressedBtn ? { target: lastPressedBtn } : undefined);
  });
}

// 键盘进入或状态迟到重新换行时，只跟随仍持有焦点的入口，不能把按下中的指针目标移走。
function revealRebuild(button) {
  if (button?.matches(".rebuild-control button:focus-visible, .privacy-actions button:focus-visible"))
    button.parentElement.scrollIntoView({ block: "nearest" });
}
document.addEventListener("focusin", (event) => revealRebuild(event.target));

function fmtCacheSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return Math.round(n) + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, "") + " KB";
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1).replace(/\.0$/, "") + " MB";
  return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

function settingsPage() {
  const m = machine(),
    lib = m.lib || {},
    u = m.undo;
  return (
    '<div class="settings"><h2>设置</h2><p class="small">' +
    m.label +
    " 本机设置，不影响另一台电脑的资料库。</p>" +
    '<section class="setcard privacy-card" id="privacyCard">' +
    '<div class="privacy-head"><h3>隐私与索引缓存</h3><span class="privacy-badge badge-muted" id="privacyBadge">核对中</span></div>' +
    '<p class="small privacy-summary" id="privacyStatus">正在核对本库索引状态…</p>' +
    '<div class="privacy-progress-wrap" id="privacyProgressWrap" hidden></div>' +
    '<div class="privacy-issues-wrap" id="privacyIssuesWrap" hidden></div>' +
    '<div class="row privacy-actions" id="privacyActions"></div>' +
    '<small class="privacy-auth" id="settingsRebuild">' + indexAuthNotice + '</small>' +
    '<details class="privacy-details" id="privacyDetails"><summary>查看索引位置与格式说明</summary><div class="privacy-details-body" id="privacyDetailsBody"></div></details>' +
    '</section>' +
    // 先完整呈现本地索引说明，避免模型卡换行把授权条件挤出首屏。
    modelCard() +
    '<section class="setcard" id="setLib"><div class="row"><span class="symbol">' +
    i("folder") +
    '</span><div class="grow"><h3>资料库位置</h3><div class="libpath">' +
    esc(lib.path || "未创建") +
    "</div><small>" +
    esc(lib.full || "") +
    (lib.free ? " · 剩余 " + lib.free : "") +
    '</small></div></div><div class="row setbtns"><button class="outline" data-a="reveal:lib">' +
    i("folder") +
    "在" +
    fm() +
    "中显示</button></div></section>" +
    '<section class="setcard"><div class="row"><span class="symbol">' +
    i("spark") +
    '</span><div class="grow"><h3>AI 自动预填目录</h3><small>开启时，新建或导入资料且未指定目录、匹配明确时自动填入目录。关闭后只显示建议，手动选择始终优先。</small></div><button class="toggle ' +
    (settings.prefill ? "on" : "") +
    '" id="prefillSwitch" role="switch" aria-checked="' +
    settings.prefill +
    '" data-a="togglePrefill" aria-label="AI 自动预填目录"><span></span></button></div></section>' +
    '<section class="setcard"><div class="row"><span class="symbol">' +
    i("undo") +
    '</span><div class="grow"><h3>' +
    (u?.kind === "auto-organize"
      ? '最近一次智能整理<span class="undo-proj-tag">项目「' +
        esc(undoOrganizeProjectName(u)) +
        "」</span>"
      : "最近一次 AI 归档") +
    "</h3><small>" +
    (u
      ? u.kind === "auto-organize"
        ? "项目「" +
          esc(undoOrganizeProjectName(u)) +
          "」 · " +
          fmtTime(u.at) +
          " · " +
          u.count +
          " 条资料" +
          (u.organize?.templateName ? " · " + esc(u.organize.templateName) : "") +
          "。刷新或重启后仍可撤销，已二次编辑的条目将安全跳过。"
        : fmtTime(u.at) +
          " · " +
          u.count +
          " 条资料。刷新或重启后仍可撤销，直到下一次 AI 归档替换它。"
      : "暂无可撤销的整理或归档。") +
    "</small></div>" +
    (u
      ? u.kind === "auto-organize"
        ? '<button class="outline" id="settingsAutoOrganizeUndoBtn" data-a="autoOrganizeUndo">撤销本次整理</button>'
        : '<button class="outline" data-a="undo">撤销</button>'
      : "") +
    "</div></section>" +
    '<section class="setcard"><div class="row"><span class="symbol">' +
    i("trash") +
    '</span><div class="grow"><h3>回收站</h3><small>资料和附件一直保留，只有手动永久删除或清空后才会从磁盘移除。</small></div><button class="outline" data-a="go:trash">打开回收站</button></div></section>' +
    '<section class="setcard"><h3>本地备份与恢复</h3><p class="small">包含项目、资料、附件、收藏和回收站。请选择库外空目录，建议使用其他磁盘。</p><div class="row"><button class="primary" data-a="backup">完整备份</button><button class="outline" data-a="recover">恢复备份</button><button class="outline" data-a="open">打开已有库</button>' +
    '<span id="rollbackButton" hidden></span></div><p class="small" id="snapshotTime" hidden></p>' +
    (typeof libraryActionError === "string" && libraryActionError
      ? '<p class="liberr" id="settingsLibError" role="alert">' +
        esc(libraryActionError) +
        "</p>"
      : "") +
    "</section></div>"
  );
}
function mkdir() {
  openDialog(
    "mkdir",
    "新建文件夹",
    '<p class="where">' +
      i("folder") +
      esc(pathName(projectId(), here)) +
      '</p><label for="dirname">文件夹名称</label><input id="dirname" maxlength="48" placeholder="例如，客户沟通">' +
      footer("makedir", "新建并打开"),
  );
  $("dirname").focus();
}
async function makeDir() {
  let n = $("dirname").value.trim(),
    p = projectId();
  if (!n || /[\\/:*?"<>|]/.test(n) || n === "." || n === "..") {
    msg("请输入有效的文件夹名称");
    return;
  }
  if (children(p, here).some((f) => f.n.toLowerCase() === n.toLowerCase())) {
    msg("此处已有同名文件夹");
    return;
  }
  await change("folder", { n, p, parent: here });
  go("p" + p, folders.at(-1).id);
}

function render(reset = false, afterRecycle = false) {
  let y = reset ? 0 : $("body").scrollTop;
  settingsView = undefined;
  sidebar();
  // 同库回收和恢复不改标题栏。保留后继搜索的返回焦点，并在同步后按当前输入撤换旧名单。
  if (!afterRecycle) head();
  else if (modal === "search") {
    if ($("indexState").contains(document.activeElement) || $("matches").contains(document.activeElement))
      $("q").focus();
    lookup();
  }
  if (page === "settings") {
    $("body").innerHTML = settingsPage();
    refreshSettingsStatus();
    $("body").scrollTop = y;
    persist();
    return;
  }
  const p = projectId(),
    local = listed().filter((r) => p < 0 || (r.dir || 0) === here);
  let rs = local.filter((r) => filter === "全部" || r.kind === filter);
  if (rev) rs.reverse();
  if (picks) {
    const visible = new Set(rs.map((r) => r.id));
    if ([...picks.keys()].some((id) => !visible.has(id))) picks = null;
  }
  let title = page === "home" ? "最近收集" : p >= 0 ? "当前目录" : "资料";
  const looseAll = totalProjectLooseCount();
  let pageHead =
    '<div class="page-head"><h1 class="page-title">' +
    esc(names[page] || "") +
    '</h1><div class="page-cmds">' +
    (page === "all"
      ? '<button class="btn org-entry-btn" id="allAutoOrganizeBtn" data-a="openAutoOrganizeGlobal">' +
        i("spark") +
        "智能整理" +
        (looseAll
          ? '<span class="org-count-badge"> · ' + looseAll + "</span>"
          : "") +
        "</button>"
      : "") +
    '<button class="btn accent" data-a="add">' +
    i("plus") +
    "快速收集</button></div></div>";
  let top =
    page === "home"
      ? pageHead +
        '<div class="sec-head"><h2>我的项目</h2><span class="sec-num">' +
        projects.length +
        '</span><div class="grow"></div><button class="link-btn" data-a="projects">查看全部' +
        i("right") +
        '</button></div><div class="projectgrid">' +
        (projects.slice(0, 3).map(projectCard).join("") ||
          '<button class="firstdir" data-a="new">＋ 新建项目</button><button class="firstdir" data-a="inboxAdd">先存入收集箱</button>') +
        "</div>"
      : pageHead;
  if (p >= 0) top = projectTop(p, local);
  let capture = page === "trash" ? trashBar() : sourceBar();
  let tabs =
    '<div class="pivot" role="tablist">' +
    kinds
      .map(
        (k) =>
          '<button role="tab" aria-selected="' +
          (filter === k) +
          '" class="' +
          (filter === k ? "sel" : "") +
          '" data-a="filter:' +
          k +
          '">' +
          k +
          "</button>",
      )
      .join("") +
    "</div>";
  let bar =
    '<div class="tools"><div class="tools-title"><h2>' +
    esc(title) +
    '</h2><span class="sec-num">' +
    rs.length +
    "</span></div>" +
    tabs +
    '<div class="tools-right">' +
    (page !== "trash" && rs.length && !picks ? btn("multi", "多选") : "") +
    ic(
      "sort",
      "reverse",
      rev ? "改为最新优先" : "改为最早优先",
      rev ? "active" : "",
    ) +
    viewToggle() +
    "</div></div>";
  $("body").innerHTML =
    top +
    capture +
    bar +
    (picks ? selectionBar() : "") +
    (rs.length
      ? listView(rs)
      : '<div class="empty">' +
        i("inbox") +
        "<p>" +
        (filter !== "全部"
          ? "这里还没有这类资料"
          : page === "trash"
            ? "回收站是空的"
            : page === "star"
              ? "点击资料上的星标，稍后从这里找回。"
              : "这里还没有资料，试试拖入文件或粘贴内容。") +
        "</p>" +
        (filter !== "全部"
          ? '<button class="outline" data-a="filter:全部">查看全部</button>'
          : "") +
        "</div>");
  $("body").scrollTop = y;

  persist();
}

function settingsForeground() {
  return !modal && !saving && !discarding && document.hasFocus() &&
    document.visibilityState === "visible" &&
    (innerWidth > 740 || $("demo").classList.contains("compact"));
}

const checkingRollback = "正在核对索引状态和回退条件…";
function focusSettingsStatus(status) {
  // 关闭搜索时核对可能已经结束。只扩写等待提示，不能把已到的结果改回等待。
  if (status.textContent === "正在核对本库索引状态…" || status.textContent === "正在核对…")
    status.textContent = checkingRollback;
  status.tabIndex = -1;
  status.setAttribute("aria-live", "polite");
  status.addEventListener("blur", () => status.removeAttribute("aria-live"), { once: true });
  status.focus({ preventScroll: true });
  if (document.activeElement === status) status.scrollIntoView({ block: "start" });
}

function buildPrivacyState(r, migration, elapsedMs) {
  const sizeNum = Number.isSafeInteger(r?.size) && r.size >= 0 ? r.size : 0;
  const sizeLabel = fmtCacheSize(sizeNum);
  const snapshot =
    migration?.rule === 3 &&
    migration.id &&
    typeof r?.snapshot === "string" &&
    r.snapshot.startsWith("/") &&
    r.snapshot.endsWith("/snapshot-" + migration.id);
  const snapshotDetail = snapshot
    ? "升级快照 " +
      (r.time || "时间未知") +
      " " +
      r.snapshot +
      " · " +
      ([
        r.snapshotBytes,
        r.snapshotUsage?.logical,
        r.snapshotUsage?.total,
      ].every((n) => Number.isSafeInteger(n) && n >= 0)
        ? "附件分配 " +
          r.snapshotBytes +
          " 字节 · 附件逻辑 " +
          r.snapshotUsage.logical +
          " 字节 · 快照总分配 " +
          r.snapshotUsage.total +
          " 字节（含清单和目录，不含外部日志。克隆块可能共享，分配量不代表可回收空间）"
        : "占用未知") +
      "。降级前请另存新增及变更资料，使用独立旧版配置恢复至空目录。"
    : "";
  let badge = "暂不可用",
    badgeClass = "badge-danger",
    summary = "暂时无法读取索引状态，请稍后重试或重新打开资料库。",
    actionsHtml = '<button class="outline" data-a="refreshIndexStatus">重新核对</button>',
    hasRebuild = false,
    issuesHtml = "",
    issuesCount = 0,
    progressHtml = "";

  if (r && r.reason === undefined) {
    if (r.awaiting === true) {
      badge = "待处理";
      badgeClass = "badge-warn";
      summary = "上次缓存清理尚未完成确认，搜索索引已暂停，请先取消后再操作。";
      actionsHtml = '<button id="cancelPending" class="primary" data-a="cancelPending">取消未完成的清理</button>';
    } else if (r.residual) {
      badge = "异常已保护";
      badgeClass = "badge-danger";
      const retryable = /缓存清理未完成|空间回收失败/.test(String(r.residual));
      summary = retryable
        ? "缓存清理未完成或存在残留，已停止读写，请重试清空。"
        : "索引状态异常已保护，为防误读已停用，请在下方说明中核对详情。";
      actionsHtml = retryable
        ? '<button class="outline danger" data-a="clearIndex">重试清空缓存</button>'
        : "";
    } else if (r.firstIndex === true) {
      badge = "未开启";
      badgeClass = "badge-muted";
      summary = "新资料库尚未开启全文索引，开启后存入资料将自动建立索引。";
      actionsHtml = '<button class="primary" data-a="rebuildIndex" aria-describedby="settingsRebuild">开启搜索索引</button>';
      hasRebuild = true;
    } else if (r.untracked === true) {
      badge = "未开启";
      badgeClass = "badge-muted";
      summary = "本库尚未开启全文索引，目前仅支持按标题和文件名搜索。";
      actionsHtml = '<button class="primary" data-a="rebuildIndex" aria-describedby="settingsRebuild">开启并建立索引</button>';
      hasRebuild = true;
    } else if (r.paused === true) {
      if (r.residualCache === true || sizeNum > 0) {
        badge = "停建（缓存残留）";
        badgeClass = "badge-warn";
        summary = "索引已停建，但存在未清理缓存残留（" + sizeLabel + "），请检查权限后重试清空。";
        actionsHtml =
          '<button class="outline danger" data-a="clearIndex">重试清空缓存</button>' +
          '<button class="primary" data-a="rebuildIndex" aria-describedby="settingsRebuild">重新建立索引</button>';
      } else {
        badge = "已停建";
        badgeClass = "badge-muted";
        summary = "已清空索引缓存并停止建索引（重开不会自动恢复），目前仅可按名称搜索。";
        actionsHtml = '<button class="primary" data-a="rebuildIndex" aria-describedby="settingsRebuild">重新建立索引</button>';
      }
      hasRebuild = true;
    } else if (!r.failed && validProgress(r)) {
      const safeTotal = Number.isSafeInteger(r.total) && r.total >= 0 ? r.total : 0;
      const safeDone = safeTotal > 0 ? Math.min(Number.isSafeInteger(r.done) && r.done >= 0 ? r.done : 0, safeTotal) : 0;
      const parsedIssues =
        Array.isArray(r.errors) && r.errors.length > 0 ? indexIssues(r.errors) : null;
      if (parsedIssues && typeof renderIndexIssuesHtml === "function") {
        issuesCount = r.errors.length;
        issuesHtml = renderIndexIssuesHtml(r.errors, { interactive: true });
      }
      if (r.working === true) {
        badge = "建立中";
        badgeClass = "badge-info";
        summary = "正在为资料建立搜索索引 · 已完成 " + safeDone + "/" + safeTotal + " 份 · 缓存 " + sizeLabel;
        if (typeof formatIndexProgress === "function") {
          progressHtml = formatIndexProgress(r, elapsedMs);
        } else {
          const pct = safeTotal > 0 ? Math.min(100, Math.max(0, Math.round((safeDone * 100) / safeTotal))) : 0;
          const sec = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? Math.max(0, Math.floor(elapsedMs / 1000)) : -1;
          const elStr = sec < 0 ? "" : (sec < 60 ? "已用 " + sec + " 秒" : "已用 " + Math.floor(sec / 60) + " 分 " + (sec % 60 < 10 ? "0" : "") + (sec % 60) + " 秒");
          const curName =
            r.current && typeof r.current.name === "string" && r.current.name.trim()
              ? r.current.name.trim()
              : "";
          const curSec =
            curName && Number.isFinite(r.current?.elapsedMs) && r.current.elapsedMs >= 0
              ? Math.max(0, Math.floor(r.current.elapsedMs / 1000))
              : -1;
          const curElStr =
            curSec < 0
              ? ""
              : curSec < 60
                ? "已用 " + curSec + " 秒"
                : "已用 " + Math.floor(curSec / 60) + " 分 " + (curSec % 60 < 10 ? "0" : "") + (curSec % 60) + " 秒";
          const curHtml = curName
            ? '<div class="privacy-progress-current" id="privacyProgressCurrent">当前正在处理：' +
              esc(curName) +
              (curElStr ? "（" + curElStr + "）" : "") +
              "</div>"
            : "";
          progressHtml =
            '<div class="privacy-progress" id="privacyProgress">' +
            '<div class="privacy-progress-meta">' +
            '<span class="privacy-progress-pct" id="privacyProgressPct">进度 ' + pct + '%（' + safeDone + '/' + safeTotal + '）</span>' +
            (elStr ? '<span class="privacy-progress-elapsed" id="privacyProgressElapsed">' + elStr + '</span>' : "") +
            '</div>' +
            '<div class="privacy-progress-track" role="progressbar" aria-label="全文索引建立进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '">' +
            '<div class="privacy-progress-fill" style="width:' + pct + '%"></div>' +
            '</div>' +
            curHtml +
            '<p class="small privacy-progress-tip">纯文本与文档会快速完成，扫描件与图片识别耗时较长，可继续正常使用应用</p>' +
            '</div>';
        }
        actionsHtml =
          '<button class="outline" data-a="refreshIndexStatus">刷新进度</button>' +
          '<button class="outline danger" data-a="pauseIndex">停止并清空缓存</button>';
      } else if (r.errors.length > 0 || safeDone < safeTotal) {
        const onlyFilenameOnly = Boolean(
          parsedIssues?.counts &&
            parsedIssues.counts.anomalies === 0 &&
            parsedIssues.counts.partial === 0 &&
            parsedIssues.counts.limitExceeded === 0 &&
            parsedIssues.counts.filenameOnly > 0 &&
            safeDone + parsedIssues.counts.filenameOnly >= safeTotal,
        );
        badge = onlyFilenameOnly ? "已开启" : "部分异常";
        badgeClass = onlyFilenameOnly ? "badge-ok" : "badge-warn";
        const issue = parsedIssues?.summary || "";
        summary =
          "已索引 " + safeDone + "/" + safeTotal + " 份，" +
          (issue || "仍有内容未计入") +
          " · 缓存 " + sizeLabel;
        actionsHtml =
          '<button class="primary" data-a="rebuildIndex" aria-describedby="settingsRebuild">更新索引</button>' +
          '<button class="outline" data-a="rebuildIndex" aria-describedby="settingsRebuild">清空并重建</button>' +
          '<button class="outline" data-a="refreshIndexStatus">重新核对</button>' +
          '<button class="outline danger" data-a="clearIndex">清空缓存并停建</button>';
        hasRebuild = true;
      } else {
        badge = "已开启";
        badgeClass = "badge-ok";
        summary = "已就绪，新增或修改资料会自动更新 · 已索引 " + safeDone + "/" + safeTotal + " 份 · 缓存 " + sizeLabel;
        actionsHtml =
          '<button class="outline" data-a="rebuildIndex" aria-describedby="settingsRebuild">清空并重建</button>' +
          '<button class="outline" data-a="refreshIndexStatus">重新核对</button>' +
          '<button class="outline danger" data-a="clearIndex">清空缓存并停建</button>';
        hasRebuild = true;
      }
    }
  }

  const detailLines = [
    r?.cache
      ? '<p class="small"><b>索引文件位置：</b><code class="privacy-path">' + esc(r.cache) + "</code>（" + sizeLabel + " · " + sizeNum + " B）</p>"
      : "",
    '<p class="small"><b>隐私与清理边界：</b>本机明文索引仅用于搜索。清空成功后保持停建，重启也不会自行恢复。清空保留原件和备份，不擦除系统快照。</p>',
    '<p class="small"><b>格式与识别说明：</b>旧 DOC、XLS 仅按文件名搜索，请用可信软件另存为 DOCX、XLSX。图片仅 PNG、JPEG 支持识别，其他格式可保存，预览取决于系统。</p>',
    r?.residual ? '<p class="small warn"><b>当前保护详情：</b>' + esc(r.residual) + "</p>" : "",
    snapshotDetail ? '<p class="small" id="privacySnapshotDetail"><b>升级快照：</b>' + esc(snapshotDetail) + "</p>" : "",
  ].filter(Boolean).join("");

  return { badge, badgeClass, summary, actionsHtml, hasRebuild, detailLines, snapshot, issuesHtml, issuesCount, progressHtml };
}

function isTransientUnavailable(r) {
  return Boolean(
    r &&
      r.reason === undefined &&
      r.failed === true &&
      !r.paused &&
      !r.residual &&
      !r.awaiting &&
      !r.firstIndex &&
      !r.untracked,
  );
}

function refreshSettingsStatus(opts) {
  const prevView = settingsView;
  const preserveDom = opts?.recover === true && prevView?.attached?.();
  const prevActionsHtml = preserveDom ? prevView.lastActionsHtml : null;
  const prevIssuesOpen = preserveDom ? !!prevView.issuesOpen : false;
  const prevIssuesHtml = preserveDom ? prevView.lastIssuesHtml : null;
  const prevWorkingSince = preserveDom && prevView?.working ? (prevView.workingSince || 0) : 0;
  prevView?.clear?.(preserveDom ? { keepDom: true } : undefined);
  const status = $("privacyStatus");
  const badgeEl = $("privacyBadge");
  const actionsEl = $("privacyActions");
  const progressWrap = $("privacyProgressWrap");
  const issuesWrap = $("privacyIssuesWrap");
  const detailsBody = $("privacyDetailsBody");
  const setBadge = (text, cls) => {
    if (!badgeEl) return;
    badgeEl.textContent = text;
    if (badgeEl.className !== undefined) badgeEl.className = "privacy-badge " + cls;
  };
  const slot = $("rollbackButton"),
    note = $("snapshotTime");
  const session = accessToken,
    generation = indexGeneration,
    db = settings,
    root = device.lib?.path,
    id = db.id,
    rev = db.rev;
  const isWorking = (r) =>
    typeof queryWorking === "function"
      ? queryWorking(r)
      : !!(
          r &&
          r.reason === undefined &&
          !r.failed &&
          !r.paused &&
          !r.awaiting &&
          !r.residual &&
          r.working === true
        );
  // 打开库时的登记可能已失效。时间、统计和回退入口须来自同一份当前应答。
  const pendingTimers = new Set();
  const pendingWaiters = new Set();
  const view = {
    timer: null,
    pollCount: 0,
    transientCount: 0,
    working: false,
    inFlight: false,
    initialPending: false,
    initialRetryCount: 0,
    pendingResume: false,
    lastActionsHtml: prevActionsHtml,
    issuesOpen: prevIssuesOpen,
    lastIssuesHtml: prevIssuesHtml,
    workingSince: prevWorkingSince,
    lastProgressHtml: null,
    resumePoll: null,
    trackTimer: null,
    cancelTimer: null,
    current: () =>
      !view.invalid &&
      generation === indexGeneration &&
      settings === db &&
      settings.rev === rev &&
      view.attached(),
    attached: () =>
      settingsView === view &&
      page === "settings" &&
      !switching &&
      accessToken === session &&
      device.lib?.path === root &&
      settings.id === id &&
      status.isConnected !== false &&
      status === $("privacyStatus"),
    async onSync() {
      if (view.invalid || (settings === db && settings.rev === rev)) return;
      view.clear();
      // 直接同步及 await change 后的重绘都可接管。仅原页仍保留时补查一次。
      await Promise.resolve();
      await Promise.resolve();
      if (view.attached()) refreshSettingsStatus();
    },
    clear(clearOpts) {
      // 停发已经推进代次，旧答失效仍可能是原设置页。只接住前景即将消失的回退焦点。
      const keepDom = clearOpts?.keepDom === true;
      const follow = !keepDom && view.available && view.attached() && settingsForeground() &&
        document.activeElement === slot.querySelector('button[data-a="rollbackCopy"]');
      view.invalid = true;
      view.inFlight = false;
      view.initialPending = false;
      view.pendingResume = false;
      view.working = false;
      view.transientCount = 0;
      view.available = false;
      view.lastActionsHtml = null;
      view.lastIssuesHtml = null;
      view.issuesOpen = false;
      view.workingSince = 0;
      view.lastProgressHtml = null;
      view.timer = null;
      for (const waiter of Array.from(pendingWaiters)) waiter.cancel();
      pendingWaiters.clear();
      for (const entry of Array.from(pendingTimers)) {
        pendingTimers.delete(entry);
        if (typeof clearTimeout === "function") clearTimeout(entry.tid);
        entry.onCancel?.();
      }
      pendingTimers.clear();
      if (progressWrap) {
        progressWrap.innerHTML = "";
        progressWrap.hidden = true;
      }
      if (!keepDom) {
        status.textContent = "";
        setBadge("核对中", "badge-muted");
        if (actionsEl) actionsEl.innerHTML = "";
        if (issuesWrap) {
          issuesWrap.innerHTML = "";
          issuesWrap.hidden = true;
        }
        if (detailsBody) detailsBody.innerHTML = "";
        slot.innerHTML = "";
        note.textContent = "";
        slot.hidden = note.hidden = true;
        if (follow) focusSettingsStatus(status);
      }
    },
  };
  const scheduleTimer = (fn, ms, onCancel) => {
    if (!view.current() || typeof setTimeout !== "function") return null;
    let entry;
    const tid = setTimeout(() => {
      pendingTimers.delete(entry);
      if (view.timer === tid) view.timer = null;
      return fn();
    }, ms);
    entry = { tid, onCancel: typeof onCancel === "function" ? onCancel : null };
    pendingTimers.add(entry);
    return tid;
  };
  const cancelTimer = (tid) => {
    if (tid === null || tid === undefined) return;
    let removed = null;
    for (const entry of pendingTimers) {
      if (entry.tid === tid) {
        pendingTimers.delete(entry);
        removed = entry;
        break;
      }
    }
    if (typeof clearTimeout === "function") clearTimeout(tid);
    if (view.timer === tid) view.timer = null;
    return removed;
  };
  const waitMs = (ms) =>
    new Promise((resolve) => {
      if (!view.current() || typeof setTimeout !== "function") return resolve();
      let settled = false;
      const waiter = {
        tid: null,
        cancel() {
          if (settled) return;
          settled = true;
          pendingWaiters.delete(waiter);
          if (waiter.tid !== null) {
            const id = waiter.tid;
            waiter.tid = null;
            cancelTimer(id);
          }
          resolve();
        },
      };
      pendingWaiters.add(waiter);
      waiter.tid = scheduleTimer(() => {
        waiter.tid = null;
        if (settled) return;
        settled = true;
        pendingWaiters.delete(waiter);
        resolve();
      }, ms);
    });
  view.trackTimer = scheduleTimer;
  view.cancelTimer = cancelTimer;
  settingsView = view;
  if (!preserveDom) {
    setBadge("核对中", "badge-muted");
    if (actionsEl) actionsEl.innerHTML = "";
    status.textContent = status.hasAttribute("aria-live") ? checkingRollback : "正在核对本库索引状态…";
  }

  const syncIssuesWrap = (ui, silent) => {
    if (!issuesWrap) return;
    const existingDetails = issuesWrap.querySelector?.(".privacy-issues-details");
    if (existingDetails) view.issuesOpen = !!existingDetails.open;
    if (!ui.issuesHtml || !ui.issuesCount) {
      if (!issuesWrap.hidden || issuesWrap.innerHTML) {
        issuesWrap.innerHTML = "";
        issuesWrap.hidden = true;
      }
      view.lastIssuesHtml = "";
      return;
    }
    if (silent && view.lastIssuesHtml === ui.issuesHtml && issuesWrap.hidden === false) {
      return;
    }
    const prevScroll = issuesWrap.querySelector?.(".privacy-issues-list")?.scrollTop || 0;
    issuesWrap.innerHTML =
      '<details class="privacy-issues-details"' +
      (view.issuesOpen ? " open" : "") +
      '><summary>查看这 ' +
      ui.issuesCount +
      ' 个附件明细</summary><div class="privacy-issues-list">' +
      ui.issuesHtml +
      "</div></details>";
    issuesWrap.hidden = false;
    view.lastIssuesHtml = ui.issuesHtml;
    const nextDetails = issuesWrap.querySelector?.(".privacy-issues-details");
    nextDetails?.addEventListener?.("toggle", () => {
      view.issuesOpen = !!nextDetails.open;
    });
    const nextList = issuesWrap.querySelector?.(".privacy-issues-list");
    if (nextList && prevScroll > 0) nextList.scrollTop = prevScroll;
  };

  const applyStatus = (r, silent) => {
    if (!isTransientUnavailable(r)) view.transientCount = 0;
    const nowWorking = isWorking(r);
    if (nowWorking) {
      if (!view.workingSince) view.workingSince = Date.now();
    } else {
      view.workingSince = 0;
    }
    const elapsedMs = nowWorking && view.workingSince ? Math.max(0, Date.now() - view.workingSince) : 0;
    const ui = buildPrivacyState(r, settings.migration, elapsedMs);
    setBadge(ui.badge, ui.badgeClass);
    status.textContent = ui.summary;
    if (progressWrap) {
      const nextProg = ui.progressHtml || "";
      if (!nextProg) {
        if (view.lastProgressHtml !== "") {
          progressWrap.innerHTML = "";
          view.lastProgressHtml = "";
        }
        progressWrap.hidden = true;
      } else {
        if (view.lastProgressHtml !== nextProg) {
          progressWrap.innerHTML = nextProg;
          view.lastProgressHtml = nextProg;
        }
        progressWrap.hidden = false;
      }
    }
    syncIssuesWrap(ui, silent || preserveDom);
    const actionsChanged = (!silent && !preserveDom) || view.lastActionsHtml !== ui.actionsHtml;
    if (actionsEl && actionsChanged) {
      actionsEl.innerHTML = ui.actionsHtml;
      view.lastActionsHtml = ui.actionsHtml;
    }
    if (detailsBody && (!silent || detailsBody.innerHTML !== ui.detailLines)) {
      detailsBody.innerHTML = ui.detailLines;
    }
    if (actionsChanged) bindRebuildControl("settingsRebuild");
    if (ui.snapshot) {
      if (!view.available) {
        slot.innerHTML = btn("rollbackCopy", "准备独立回退");
        note.textContent =
          "封存时间 " +
          (r.time || "时间未知") +
          "，旧版不会带回后续修改。请先核对差异并保留新版备份。";
        slot.hidden = note.hidden = false;
        view.available = true;
      }
    } else if (view.available) {
      slot.innerHTML = "";
      note.textContent = "";
      slot.hidden = note.hidden = true;
      view.available = false;
    }
    if (!modal && document.activeElement?.matches?.('#privacyActions button[data-a="rebuildIndex"]'))
      revealRebuild(document.activeElement);
    if (
      !modal &&
      typeof pendingLibErrorScroll === "boolean" &&
      pendingLibErrorScroll &&
      typeof revealSettingsLibError === "function"
    ) {
      pendingLibErrorScroll = false;
      revealSettingsLibError();
      if (typeof requestAnimationFrame === "function")
        requestAnimationFrame(() => revealSettingsLibError());
    }
    cancelTimer(view.timer);
    const stillWorking = isWorking(r);
    view.working = stillWorking;
    if (stillWorking && view.current() && typeof setTimeout === "function") {
      view.pollCount++;
      const delay = view.pollCount > 10 ? 1000 : 500;
      view.timer = scheduleTimer(poll, delay);
    }
  };

  const renderFallback = (initial) => {
    view.workingSince = 0;
    const fallback = buildPrivacyState(null, settings.migration);
    setBadge(fallback.badge, fallback.badgeClass);
    status.textContent = fallback.summary;
    if (progressWrap) {
      progressWrap.innerHTML = "";
      progressWrap.hidden = true;
      view.lastProgressHtml = "";
    }
    syncIssuesWrap(fallback, false);
    const actionsChanged = initial || view.lastActionsHtml !== fallback.actionsHtml;
    if (actionsEl && actionsChanged) {
      actionsEl.innerHTML = fallback.actionsHtml;
      view.lastActionsHtml = fallback.actionsHtml;
    }
    if (detailsBody) detailsBody.innerHTML = fallback.detailLines;
    if (actionsChanged) bindRebuildControl("settingsRebuild");
  };

  const poll = async () => {
    if (view.inFlight) return;
    cancelTimer(view.timer);
    if (
      !view.current() ||
      stoppingHere.has(session) ||
      retryingHere.has(session)
    ) {
      return;
    }
    if (modal) {
      // 弹窗开启期间暂缓查询，标记延迟恢复并温和延后 1000ms 重排，避免关闭弹窗后永久停更。
      view.pendingResume = true;
      if (view.working) {
        view.timer = scheduleTimer(poll, 1000);
      }
      return;
    }
    view.inFlight = true;
    view.pendingResume = false;
    try {
      let r = await call("indexStatus", undefined, session);
      if (!view.current()) return;
      for (let count = 0; updatingIndex(r); count++) {
        if (count >= 2 || stoppingHere.has(session) || retryingHere.has(session))
          throw Error("状态不可用");
        await waitMs(450);
        if (!view.current()) return;
        if (stoppingHere.has(session) || retryingHere.has(session)) throw Error("状态不可用");
        if (modal) {
          view.pendingResume = true;
          if (view.working) view.timer = scheduleTimer(poll, 1000);
          return;
        }
        r = await call("indexStatus", undefined, session);
        if (!view.current()) return;
      }
      if (r?.reason !== undefined) throw Error("状态不可用");
      if (isTransientUnavailable(r) && view.working) {
        view.transientCount++;
        if (view.transientCount < 3 && view.current()) {
          cancelTimer(view.timer);
          view.timer = scheduleTimer(poll, 600);
          return;
        }
      }
      applyStatus(r, true);
    } catch {
      view.working = false;
      if (view.current()) renderFallback(false);
    } finally {
      view.inFlight = false;
    }
  };

  const runInitial = (reqArg) => {
    if (view.inFlight) return Promise.resolve({ applied: false, cancelled: !view.current(), view });
    view.inFlight = true;
    view.initialPending = true;
    view.pendingResume = false;
    return call("indexStatus", reqArg, reqArg === undefined ? session : undefined)
      .then(async (r) => {
        if (!view.current()) return { applied: false, cancelled: true, view };
        // 首载最多 2 次 450ms 短退避重试；每次等待后复查视图有效性及弹窗状态。
        while (updatingIndex(r) || isTransientUnavailable(r)) {
          const updating = updatingIndex(r);
          if (
            view.initialRetryCount >= 2 ||
            stoppingHere.has(session) ||
            retryingHere.has(session)
          ) {
            if (updating) throw Error("状态不可用");
            break;
          }
          setBadge("核对中", "badge-info");
          status.textContent = updating ? "索引正在切换，请稍候…" : "正在核对本库索引状态…";
          view.initialRetryCount++;
          await waitMs(450);
          if (!view.current()) return { applied: false, cancelled: true, view };
          if (stoppingHere.has(session) || retryingHere.has(session)) throw Error("状态不可用");
          if (modal) {
            view.pendingResume = true;
            return { applied: false, cancelled: false, deferred: true, view };
          }
          r = await call("indexStatus", undefined, session);
          if (!view.current()) return { applied: false, cancelled: true, view };
        }
        if (r?.reason !== undefined) throw Error("状态不可用");
        view.initialPending = false;
        view.pendingResume = false;
        applyStatus(r, false);
        return { applied: true, cancelled: false, status: r, view };
      })
      .catch(() => {
        view.initialPending = false;
        view.pendingResume = false;
        if (view.current()) renderFallback(true);
        if (
          !modal &&
          typeof pendingLibErrorScroll === "boolean" &&
          pendingLibErrorScroll &&
          typeof revealSettingsLibError === "function"
        ) {
          pendingLibErrorScroll = false;
          revealSettingsLibError();
        }
        return { applied: false, cancelled: !view.current(), view };
      })
      .finally(() => {
        view.inFlight = false;
      });
  };

  view.resumePoll = () => {
    if (
      !view.current() ||
      view.inFlight ||
      modal ||
      stoppingHere.has(session) ||
      retryingHere.has(session)
    ) {
      return;
    }
    if (view.initialPending && view.pendingResume) {
      view.pendingResume = false;
      cancelTimer(view.timer);
      void runInitial(undefined);
      return;
    }
    if (!view.working) return;
    view.pendingResume = false;
    cancelTimer(view.timer);
    poll();
  };

  const initialArg = opts?.recover === true ? { recover: true } : undefined;
  return runInitial(initialArg);
}

function go(v, h = 0) {
  picks = null;
  if (typeof libraryActionError === "string") libraryActionError = "";
  if (typeof pendingLibErrorScroll === "boolean") pendingLibErrorScroll = false;
  closeDialog();
  page = v;
  here = h || 0;
  filter = "全部";
  rev = false;
  if (innerWidth <= 740) $("demo").classList.add("compact");
  render(true);
}
let dialogRound = 0;
function openDialog(kind, title, html, wide = false) {
  dialogRound++;
  if (picks && kind !== "merge") {
    picks = null;
    render();
  }
  modal = kind;
  clearRebuildMessage();
  clearNotice();
  $("body").parentNode && ($("body").parentNode.inert = true);
  $("side").inert = true;
  $("head").inert = true;
  $("toast").inert = true;
  $("overlay").innerHTML =
    '<div class="cover"><section class="dialog form-' +
    kind +
    " " +
    (wide ? "wide" : "") +
    '" role="dialog" aria-modal="true" aria-label="' +
    esc(title) +
    '"><div class="row"><h2 class="grow">' +
    esc(title) +
    "</h2>" +
    ic("x", "close", "关闭") +
    "</div>" +
    html +
    "</section></div>";
  $("overlay").querySelector?.("button")?.focus({ preventScroll: true });
}
function closeDialog() {
  if (closeDialog.attachHighlightTimer) {
    clearTimeout(closeDialog.attachHighlightTimer);
    closeDialog.attachHighlightTimer = null;
  }
  if (modal === "search") clearTimeout(lookupTimer);
  searchOpener = rollbackSearch = null;
  clearRebuildMessage();
  // 收集框被替换后，旧答复不能撤下后继的保存遮罩。
  if (modal === "capture" && $("saveStatus")?.dataset.waiting) saving = false;
  stopAnalysis();
  draftResult = null;
  if (modal === "models") stopProbe();
  if (modal === "organize" && typeof cleanupOrganizeWizard === "function")
    cleanupOrganizeWizard();
  if (draft.length)
    call(
      "release",
      draft.map((f) => f.ticket),
    );
  for (const f of draft)
    if (f.url?.startsWith("blob:")) URL.revokeObjectURL(f.url);
  desktop.dirty(false, accessToken);
  $("body").parentNode && ($("body").parentNode.inert = false);
  $("toast").inert = false;
  $("side").inert = false;
  $("head").inert = false;
  $("overlay").inert = false;
  discarding = false;
  purgeIds = null;
  $("guard").innerHTML = "";
  modal = "";
  $("overlay").innerHTML = "";
  working = 0;
  draft = [];
  perFile = [];
  draftModel = null;
  rec = null;
  initialForm = "";
  plan = [];
  settingsView?.resumePoll?.();
}
function options(n, h = 0) {
  function option(p, d = 0) {
    let path = pathName(p, d);
    return (
      '<option value="' +
      pathValue(p, d) +
      '" ' +
      (n === p && d === h ? "selected" : "") +
      ">" +
      esc(path) +
      "</option>" +
      children(p, d)
        .map((f) => option(p, f.id))
        .join("")
    );
  }
  return option(-1) + projects.map((_, j) => option(j)).join("");
}
function footer(a, t) {
  return (
    '<div class="row actions"><div class="grow"></div><button class="outline" data-a="close">取消</button><button class="primary" data-a="' +
    a +
    '">' +
    t +
    "</button></div>"
  );
}
function createProject() {
  chosenColor = projects.length % themes.length;
  openDialog(
    "new",
    "新建项目",
    '<label for="pname">项目名称</label><input id="pname" maxlength="32" placeholder="例如，门店数字化改造"><label>项目主色</label><div class="row" id="colors"></div>' +
      footer("create", "创建项目"),
  );
  paint();
  $("pname").focus();
}
function paint() {
  $("colors").innerHTML = themes
    .map(
      (t, j) =>
        '<button class="swatch" aria-label="' +
        t.name +
        '" data-a="color:' +
        j +
        '" style="--c:' +
        t.c +
        '">' +
        (j === chosenColor ? i("ok") : "") +
        "</button>",
    )
    .join("");
}
function attachments() {
  $("files").innerHTML = draft
    .map(
      (f, n) =>
        '<div class="attach">' +
        (f.url || f.data
          ? '<img alt="" src="' +
            esc(f.url || f.data) +
            '" width="38" height="32" style="object-fit:cover;border-radius:6px">'
          : i("clip")) +
        '<span class="grow tr" title="' +
        esc(f.name) +
        '">' +
        esc(f.name) +
        "</span><small>" +
        kb(f.size) +
        "</small>" +
        ic("x", "remove:" + n, "移除附件") +
        "</div>",
    )
    .join("");
  syncKind();
  renameUI();
  draftHints();
}
function capture(
  r = null,
  p = projectId(),
  content = "",
  files = [],
  h = here,
  source = 0,
) {
  if (switching || !accessToken) return;
  pinned = !!r || p >= 0 || source === 3;
  autoFilled = false;
  draftModel = train(r?.id || 0);
  basePath = pathValue(r ? r.p : p, r ? r.dir : h);
  multiMode = "split";
  transfer = "copy";
  perFile = [];
  working = r?.id || 0;
  draft = r ? [...r.files] : [];
  let k = r?.kind || (content ? "聊天" : "笔记");
  openDialog(
    "capture",
    r ? "编辑资料" : "快速收集",
    '<div class="formscroll"><label for="title">标题</label><input maxlength="100" id="title" placeholder="留空时使用正文首行或文件名"><div id="renameBox"></div><div id="aiHint" class="aiHint"></div><div class="row" id="destRow"><div class="grow"><label for="dest">保存位置<span id="prefillTag" class="prefill" hidden>' +
      i("spark") +
      'AI 预填，可修改</span></label><select id="dest">' +
      options(r ? r.p : p, r ? r.dir : h) +
      '</select></div><div style="width:32%"><label for="kind">类型</label><select id="kind">' +
      kinds
        .slice(1)
        .map(
          (n) =>
            "<option " + (k === n ? "selected" : "") + ">" + n + "</option>",
        )
        .join("") +
      '</select></div></div><label for="text">正文</label><textarea id="text" placeholder="粘贴聊天记录，或写下临时想法…"></textarea><button class="collect" data-a="pick">' +
      i("clip") +
      '拖入或选择附件，可添加多个</button>' +
      '<div class="fileFeedback"><div role="status" aria-live="polite" aria-atomic="true"><div id="fileProgress"></div><div id="fileIssues"></div></div>' +
      '<button type="button" id="dismissFiles" data-a="dismissFiles" hidden>关闭提示</button></div>' +
      '<div id="files"></div><div id="multiBox"></div><label for="src">来源</label><input id="src" placeholder="未知"><label for="note">备注</label><input id="note" placeholder="补充说明或下一步安排"><details id="metadata"><summary>标签与摘要</summary><label for="tags">标签</label><input id="tags" maxlength="200"><label for="summary">摘要</label><textarea id="summary" maxlength="400"></textarea></details></div><div id="importOptions"></div><div id="moveNote" aria-live="polite"></div><div id="saveStatus" role="alert" tabindex="-1" style="max-height:25vh;overflow:auto;overflow-wrap:anywhere"></div><div class="row actions"><small class="grow">仅保存在本机</small><button class="outline" data-a="cancel">取消</button><button class="primary" id="saveBtn" data-a="save">' +
      (r ? "保存修改" : "保存资料") +
      "</button></div>",
  );
  $("title").value = r?.title || "";
  $("text").value = r?.text || content;
  $("note").value = r?.note || "";
  $("tags").value = r?.tags || "";
  $("summary").value = r?.summary || "";
  $("src").value = r?.src || "";
  desktop.dirty(true, accessToken);
  $("text").oninput = () => {
    syncKind();
    renameUI();
    draftHints();
  };
  $("title").oninput = () => {
    draftHints();
    renameUI();
  };
  $("note").oninput = draftHints;
  $("kind").onchange = () => {
    syncKind();
    updateMove();
  };
  $("dest").onchange = () => {
    pinned = true;
    autoFilled = false;
    draftHints();
    renameUI();
  };
  syncKind();
  renameUI();
  attachments();
  if (files.length) addFiles(files, source === 2);
  initialForm = formState();
  if (!source && !files.length && !content) $("title").focus();
  else $("text").focus({ preventScroll: true });
}
function newDiskName(r, title) {
  const old = diskName(r),
    ext = extOf(old),
    re = ext ? new RegExp("\\." + ext + "$", "i") : null;
  const base =
    (title.trim() || r.title)
      .replace(re || /$^/, "")
      .replace(/[\\/:*?"<>|]/g, "-")
      .trim() || "未命名";
  const [p, h] = destParts();
  const taken = new Set(
    items
      .filter((x) => x !== r && x.p === p && x.dir === h)
      .flatMap((x) => x.files.map((f) => f.name.toLowerCase())),
  );
  const want = base + (ext ? "." + ext : "");
  let name = want,
    n = 1;
  while (taken.has(name.toLowerCase())) {
    n++;
    name = base + " (" + n + ")" + (ext ? "." + ext : "");
  }
  return { name, want, conflict: name !== want };
}
function renameUI() {
  const r = get(working),
    box = $("renameBox");
  if (!box) return;
  if (!r) {
    box.innerHTML = "";
    return;
  }
  if (r.kind === "组合资料" && draft.length === r.files.length) {
    box.innerHTML =
      '<p class="small renote">' +
      i("info") +
      "组合资料只修改标题，" +
      r.files.length +
      " 个附件的文件名保持不变。</p>";
    return;
  }
  if (
    !single(r) ||
    draft.length !== 1 ||
    draft[0].key !== r.files[0].key ||
    $("text").value.trim()
  ) {
    box.innerHTML = "";
    return;
  }
  const on = !!$("syncName")?.checked,
    nn = newDiskName(r, $("title").value),
    dn = diskName(r);
  box.innerHTML =
    '<label class="check"><input type="checkbox" id="syncName" ' +
    (on ? "checked" : "") +
    '>同步修改磁盘文件名</label><div class="small renote" id="renamePreview">' +
    (on
      ? "磁盘文件名：" +
        esc(dn) +
        " → <b>" +
        esc(nn.name) +
        "</b>" +
        (nn.conflict
          ? '<br><span class="warn">同一目录已有「' +
            esc(nn.want) +
            "」，将自动加序号保存为「" +
            esc(nn.name) +
            "」。</span>"
          : nn.name === dn
            ? "（未变化）"
            : "")
      : "默认只改标题，磁盘文件名保持「" + esc(dn) + "」。") +
    "</div>";
  $("syncName").onchange = renameUI;
}
function syncKind() {
  const t = $("text").value.trim();
  if (
    !draft.length &&
    get(working)?.kind === "组合资料" &&
    !get(working).files.length
  ) {
    $("kind").value = "组合资料";
    return;
  }
  if (get(working)?.fname && !draft.length) return;
  if ((draft.length && t) || draft.length > 1) $("kind").value = "组合资料";
  else if (draft.length === 1)
    $("kind").value = isImg(draft[0].name) ? "图片" : "文件";
  else if (!["笔记", "聊天"].includes($("kind").value))
    $("kind").value = "笔记";
}
function freshFiles() {
  return draft.filter((f) => f.ticket);
}
async function showDetail(id, attach = -1, occurrence = 0, pointer, duplicate = false, requireGesture = false) {
  if (switching || !accessToken) return;
  const fromSearch = modal === "search" ||
    (modal === "detail" && !!$("overlay").querySelector(".full[data-search]"));
  const matched =
    modal === "search"
      ? $("matches").querySelector('.contentHit[data-a^="hit:' + id + ':"]')
      : null;
  if (attach < 0 && matched) attach = Number(matched.dataset.a.split(":")[2]);
  const snippet =
    modal === "search"
      ? $("matches").querySelector(
          '.contentHit[data-a="hit:' +
            id +
            ":" +
            attach +
            (occurrence ? ":" + occurrence : "") +
            '"]',
        )
      : null;
  // 命中回查可能异步完成，先在可信事件分发期固定来源。重复拖入只是定位。
  const source = get(id);
  const bind = !duplicate && source && !source.deleted && source.files.length
    ? desktop.prepareDetail?.(source.id, settings.rev, accessToken,
        source.files.map(({ key, hash }) => ({ key, hash })))
    : undefined;
  let label, origin;
  if (snippet) {
    const input = $("q"),
      file = get(id)?.files[attach];
    if (!file) return;
    const { key, hash } = file,
      { chunk, start } = snippet.dataset;
    const current = () => {
      const active = get(id)?.files[attach];
      return active?.key === key && active.hash === hash;
    };
    const matches = (h) =>
      h.key === key && h.chunk_id === chunk && String(h.range[0]) === start;
    const accept = beginSearchRead(input);
    let result;
    try {
      result = await call("contentQuery", input.value);
    } catch {
      if (current()) accept();
      return;
    }
    if (!current() || !accept(result)) return;
    const blocked = blockedQuery(result);
    const group = blocked ? [] : result.hits.filter((h) => h.key === key);
    const k = group.findIndex(matches);
    if (k < 0) {
      // 原片段尚在时保留一次重绘。若早已换过列表，仅按这次有效工作位延迟回查。
      if (updatingIndex(result)) lookup(false, "", true, 1);
      else if (!blocked && snippet.isConnected) lookup();
      else if (queryWorking(result)) lookup(false, "", true);
      else clearFailedSearch();
      renderLookup(input.value.trim().toLowerCase(), result);
      return;
    }
    if (
      !snippet.isConnected ||
      snippet.dataset.chunk !== chunk ||
      snippet.dataset.start !== start
    )
      return;
    origin = { input, key, hit: group[k] };
    // 原块和起点不变时，附件的其他区域也可能已补齐，不能照搬初查状态。
    label = hitLabel(
      file,
      group[k],
      k,
      group,
      indexIssues(result.errors).partial,
    );
  }
  const r = get(id);
  working = r.id;
  selected = r.id;
  // 重建整页会丢掉窄窗列表的滚动锚点，详情只切换选中标记。
  const body = $("body");
  for (const e of body.querySelectorAll(".entry.selected,.tile.chosen"))
    e.classList.remove("selected", "chosen");
  const current = body.querySelector('[data-id="' + r.id + '"]');
  current?.classList.add(mode === "grid" ? "chosen" : "selected");
  persist();
  detailNotice();
  const renewable = !r.deleted && r.files.length;
  const recheck = renewable ? btn("checkOriginal:" + r.id, "重新检查文件") : "";
  openDialog(
    "detail",
    "资料详情",
    '<div class="line"></div><div class="full" data-record="' + r.id + '" data-rev="' +
      settings.rev + '"' + (fromSearch ? " data-search" : "") + ">" +
      (duplicate && renewable
        ? '<div class="duplicate-banner"><p role="status">这份附件已在资料库中，确认无误后可点击按钮启用文件操作。</p>' + recheck + "</div>"
        : "") +
      detail(r) + "</div>",
    true,
  );
  const renewed = bind?.();
  rememberDetailClick(pointer);
  const ordinary = !fromSearch && !snippet && !r.deleted;
  const access = ordinary && !duplicate && r.files.length
    ? (pointer || renewed
        ? call("fileAccess", { id: r.id, rev: settings.rev,
            files: r.files.map(({ key, hash }) => ({ key, hash })) })
            .catch((e) => ({ mode: "deny", reason: e?.reason }))
        : requireGesture
          ? Promise.resolve({ mode: "deny", reason: "gesture-required" })
          : undefined)
    : undefined;
  loadAttachments(r, ordinary, access, duplicate);
  if (attach >= 0) {
    const el = document.querySelectorAll(".full details")[attach];
    if (el) {
      el.open = true;
      if (snippet) {
        const context = document.createElement("div");
        context.className = "hitContext";
        const [title, excerpt] = snippet.children;
        const heading = title.cloneNode(true);
        heading.textContent = label;
        context.append(heading);
        // 旧按钮只提供节点类型，片段必须来自本次复核且仍定位到原块的命中。
        const currentExcerpt = excerpt.cloneNode(false);
        currentExcerpt.innerHTML = highlight(origin.hit);
        context.append(currentExcerpt);
        el.querySelector("summary").after(context);
        // 按当次建卡的节点和附件身份撤回，不能仅按键找到后来重建的预览。
        const cards = new Map();
        r.files.forEach((file, index) => {
          const body = $("file-" + file.key);
          cards.set(file.key, {
            file,
            index,
            hash: file.hash,
            body,
            panel: body?.isConnected ? body.closest("details") : null,
          });
        });
        lookupDetails.set(origin.input, {
          key: origin.key,
          record: r,
          rev: settings.rev,
          cards,
          context,
          panel: el,
        });
      }
      el.scrollIntoView({ block: "center" });
    }
  }
}
// 搜索可以盖住设置页。关闭、换词或另起一次操作后，旧答复和定时器都不能借用新一轮的提示区。
let rebuildRound = 0;
function clearRebuildMessage() {
  rebuildRound++;
  if (timer?.rebuild) clearNotice();
  const status = $("searchRebuildStatus");
  if (status?.textContent) status.textContent = "";
}
function showRebuildMessage(round, text) {
  if (round !== rebuildRound) return;
  if (modal === "search") {
    // 背景提示区在弹窗期间被屏蔽，检索进度则会重绘，只更新弹窗内独立的状态区。
    const status = $("searchRebuildStatus");
    if (!status || $("overlay").inert) return;
    status.textContent = text;
    setTimeout(() => {
      if (round === rebuildRound) status.textContent = "";
    }, 2600);
  } else if (!modal && page === "settings") {
    msg(text);
    timer.rebuild = true;
    // 底部提示会穿透指针，命中检查发现不了它遮住大字说明，重叠时让提示避到顶部。
    const note = $("settingsRebuild"), toast = $("toast");
    if (note && note.getBoundingClientRect().bottom > toast.getBoundingClientRect().top)
      toast.classList.add("aboveRebuild");
  }
}

let searchOpener, rollbackSearch;
function search() {
  if (switching || !accessToken) return;
  searchOpener = document.activeElement;
  // 同页换轮可替换回退按钮。记住当时的段落与会话，不能按新按钮的同名文案找回。
  rollbackSearch = settingsView?.available && settingsView.current() &&
    searchOpener === $("rollbackButton").querySelector('button[data-a="rollbackCopy"]')
    ? { status: $("privacyStatus"), session: accessToken, root: device.lib?.path, id: settings.id }
    : null;
  limit = 60;
  openDialog(
    "search",
    "搜索全部资料",
    '<input id="q" style="margin-top:14px" placeholder="搜索标题、正文、附件全文或备注" maxlength="256">' +
      '<div id="searchRebuildStatus" class="warn" style="line-height:1.55" role="status" aria-atomic="true"></div>' +
      '<div id="indexState"></div><div class="results" id="matches"></div>',
  );
  if (rollbackSearch) rollbackSearch.input = $("q");
  $("q").oninput = () => {
    clearRebuildMessage();
    lookup();
  };
  lookup();
  $("q").focus();
}

const busyButtons = new WeakSet();
const buttonBaseLabels = new WeakMap();
const buttonDoneRestorers = new WeakMap();
async function withButtonBusy(btn, busyText, fn, opts = {}) {
  const minMs = Number.isFinite(opts.minMs) ? opts.minMs : 220;
  const doneMs = Number.isFinite(opts.doneMs) ? opts.doneMs : 1400;
  const doneText = typeof opts.doneText === "string" ? opts.doneText : "";
  const trackTimer = typeof opts.scheduleTimer === "function" ? opts.scheduleTimer : null;
  const untrackTimer = typeof opts.cancelTimer === "function" ? opts.cancelTimer : null;
  const el = btn && btn.nodeType === 1 ? btn : null;
  if (el && (busyButtons.has(el) || el.disabled)) return undefined;
  if (el) {
    const cancelPendingDone = buttonDoneRestorers.get(el);
    if (cancelPendingDone) {
      buttonDoneRestorers.delete(el);
      cancelPendingDone();
    }
    el.classList?.remove?.("is-done");
    if (!buttonBaseLabels.has(el) && !el.classList?.contains?.("is-busy")) {
      buttonBaseLabels.set(el, {
        text: el.textContent,
        html: el.innerHTML,
        hadHtml: !!(el.children?.length),
      });
    }
  }
  const baseLabel = el ? buttonBaseLabels.get(el) : null;
  const restoreBase = () => {
    if (!el || el.isConnected === false || !baseLabel) return;
    el.classList?.remove?.("is-done");
    if (baseLabel.hadHtml) el.innerHTML = baseLabel.html;
    else el.textContent = baseLabel.text;
  };
  const start = Date.now();
  if (el) {
    busyButtons.add(el);
    el.disabled = true;
    el.classList?.add?.("is-busy");
    el.setAttribute?.("aria-busy", "true");
    if (busyText) el.textContent = busyText;
  }
  let waitCancelled = false;
  const wait = (ms) =>
    ms <= 0
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          let settled = false;
          const finish = (completed) => {
            if (settled) return;
            settled = true;
            if (!completed) waitCancelled = true;
            resolve(completed);
          };
          if (trackTimer) {
            const tid = trackTimer(
              () => finish(true),
              ms,
              () => finish(false),
            );
            if (tid === null || tid === undefined) finish(false);
          } else {
            setTimeout(() => finish(true), ms);
          }
        });
  let ok = false;
  let result;
  try {
    result = await fn();
    ok = true;
    return result;
  } finally {
    const remain = el && minMs > 0 ? Math.max(0, minMs - (Date.now() - start)) : 0;
    if (remain > 0 && el?.isConnected !== false) {
      await wait(remain);
    }
    if (el) {
      busyButtons.delete(el);
      if (el.isConnected !== false) {
        el.classList?.remove?.("is-busy");
        el.removeAttribute?.("aria-busy");
        el.disabled = false;
        const showDone =
          ok &&
          !waitCancelled &&
          doneText &&
          (typeof opts.shouldShowDone === "function" ? opts.shouldShowDone(result) : true);
        if (showDone) {
          el.classList?.add?.("is-done");
          el.textContent = doneText;
          let doneTid = null;
          const onDoneFireOrCancel = () => {
            doneTid = null;
            if (buttonDoneRestorers.get(el) === cancelSelf) {
              buttonDoneRestorers.delete(el);
            }
            restoreBase();
          };
          const cancelSelf = () => {
            const id = doneTid;
            doneTid = null;
            if (id !== null && id !== undefined) {
              if (untrackTimer) untrackTimer(id);
              else if (typeof clearTimeout === "function") clearTimeout(id);
            }
          };
          buttonDoneRestorers.set(el, cancelSelf);
          if (trackTimer) {
            doneTid = trackTimer(onDoneFireOrCancel, doneMs, onDoneFireOrCancel);
            if (doneTid === null || doneTid === undefined) onDoneFireOrCancel();
          } else {
            doneTid = setTimeout(onDoneFireOrCancel, doneMs);
          }
        } else {
          restoreBase();
        }
      }
    }
    if (ok && !waitCancelled && typeof opts.onDone === "function") opts.onDone(result);
  }
}
function runRefreshIndexStatus(pointer, run) {
  const btnEl = pointer?.target?.closest?.("[data-a]");
  let boundView = null;
  const isBoundLive = () =>
    Boolean(boundView && boundView === settingsView && !boundView.invalid);
  return withButtonBusy(
    btnEl,
    "正在核对…",
    () => {
      const p = run();
      boundView = settingsView;
      return p;
    },
    {
      minMs: 220,
      doneText: "✓ 已核对",
      scheduleTimer: (fn, ms, onCancel) =>
        isBoundLive() ? boundView.trackTimer?.(fn, ms, onCancel) ?? null : null,
      cancelTimer: (tid) => boundView?.cancelTimer?.(tid),
      shouldShowDone: (res) => isBoundLive() && res?.applied === true,
      onDone: (res) => {
        if (page !== "settings" || !isBoundLive() || res?.applied !== true) return;
        const text = $("privacyStatus")?.textContent?.trim();
        if (text) msg("索引状态已核对：" + text.split(" · 缓存")[0]);
      },
    },
  );
}

async function act(a, submit, pointer) {
  if (switching) return;
  const [cmd, x] = a.split(":"),
    r = get(x),
    rest = a.slice(cmd.length + 1);
  switch (cmd) {
    case "models":
    case "modelTest":
    case "modelList":
    case "pickCLI":
    case "clearModels":
    case "saveModels":
    case "cancelModel":
    case "analyze":
    case "adopt":
      return modelAction(cmd, x, pointer);
    case "refreshIndexStatus":
      if (page === "settings") return runRefreshIndexStatus(pointer, () => refreshSettingsStatus({ recover: true }));
      break;
    case "locateIssue": {
      const parts = rest.split(":");
      const item = get(parts[0]);
      const attachIdx = Number(parts[1]);
      if (!item || item.deleted) {
        msg("该资料已删除或不存在");
        break;
      }
      if (modal) closeDialog();
      go(item.p < 0 ? "inbox" : "p" + item.p, item.dir || 0);
      await showDetail(item.id, Number.isInteger(attachIdx) ? attachIdx : -1, 0, pointer, false, true);
      if (Number.isInteger(attachIdx) && attachIdx >= 0) {
        const el = document.querySelectorAll(".full details")[attachIdx];
        if (el) {
          clearTimeout(closeDialog.attachHighlightTimer);
          el.classList.remove("att-locate-flash");
          el.classList.add("att-locate-flash");
          closeDialog.attachHighlightTimer = setTimeout(() => {
            closeDialog.attachHighlightTimer = null;
            if (el.isConnected) el.classList.remove("att-locate-flash");
          }, 1800);
        }
        msg("已定位到对应附件，如附件已锁定请先点击「重新检查文件」再展开查看或显示原件");
      }
      break;
    }
    case "retrySearch":
      clearRebuildMessage();
      if (modal === "search") lookup();
      break;
    case "cancelPending":
    case "pauseIndex":
    case "clearIndex":
    case "retryIndex":
    case "rebuildIndex": {
      clearRebuildMessage();
      const round = rebuildRound;
      if (cmd === "retryIndex") {
        const pending = retryingHere.get(accessToken);
        if (pending) {
          const wait = modal === "search" && $("retryWait");
          if (wait?.isConnected && pending.wait !== wait) {
            pending.wait = wait;
            wait.textContent = "本窗口仍在等待此前请求的答复。";
          }
          return;
        }
        // 旧点击可能晚于新提示。只认点击时的完整编号，残缺动作不能降为无参重试。
        if (a !== cmd) {
          const manualRetry = Number(rest);
          if (
            modal !== "search" ||
            !Number.isSafeInteger(manualRetry) ||
            manualRetry <= 0 ||
            String(manualRetry) !== rest
          ) return;
          return retrySearchIndex({ manualRetry });
        }
        if (modal === "search") return retrySearchIndex();
      }
      const session = accessToken,
        started = indexGeneration;
      // 搜索进度会移焦并销毁按钮，提交前仍须能核实原节点和说明。
      const origin = cmd === "rebuildIndex" && !modal ? settingsView : null;
      let rebuild;
      if (cmd === "rebuildIndex") {
        if (a !== cmd || typeof submit !== "function") return;
        try { rebuild = submit(session); } catch { rebuild = undefined; }
      }
      // 进度会替换当前按钮，先将键盘焦点留在同一弹窗的输入框内。
      if (cmd === "rebuildIndex" && modal === "search" && document.activeElement?.dataset?.a === cmd)
        $("q").focus({ preventScroll: true });
      const state = $("indexState");
      let pending;
      // 快答与下一次查询重画之间也要保留原高度，防止连击落到上移的结果或弹窗空白。
      const recheck = () => {
        const keep = pending?.isConnected;
        lookup();
        if (keep && !state.hasChildNodes()) {
          pending.replaceChildren();
          state.append(pending);
        }
      };
      if (cmd === "rebuildIndex" && modal === "search" && state) {
        // 保留原高度，避免双击的后半次落到上移的结果。换词或答复重绘会一并移除占位。
        pending = document.createElement("div");
        pending.style.minHeight = state.getBoundingClientRect().height + "px";
        pending.innerHTML = "<span>正在准备索引…</span>";
        // 快答时第二按可能落在弹窗空白。仅在输入框仍有焦点时挡住这次默认失焦，不重夺焦点。
        state.parentElement.onmousedown = e => {
          e.currentTarget.onmousedown = null;
          if ((e.target === pending || e.target === e.currentTarget) &&
              e.button === 0 && e.detail > 1 && document.activeElement === $("q")) e.preventDefault();
        };
        state.replaceChildren(pending);
      } else if (state) state.textContent = "正在准备索引…";
      const settingsBtn =
        !state && page === "settings"
          ? pointer?.target?.closest?.("[data-a]") || null
          : null;
      const prevSettingsBtnText = settingsBtn ? settingsBtn.textContent : "";
      if (settingsBtn && settingsBtn.isConnected !== false) {
        settingsBtn.disabled = true;
        settingsBtn.classList?.add?.("is-busy");
        settingsBtn.setAttribute?.("aria-busy", "true");
        settingsBtn.textContent =
          cmd === "clearIndex" || cmd === "pauseIndex"
            ? "正在处理…"
            : cmd === "cancelPending"
              ? "正在取消…"
              : "正在准备…";
      }
      // 本窗先作废检索和在途点击。预置可能失败，已有详情和分析等主侧确认禁读再撤。
      const stopping = cmd === "pauseIndex" || cmd === "clearIndex";
      if (stopping) {
        if (stoppingHere.has(session)) return;
        stoppingHere.set(session, null);
        if (modal === "search") lookup();
      }
      try {
        let reply;
        try {
          reply = await (cmd === "rebuildIndex" ? rebuild : desktop.request(cmd, undefined, session));
        } catch (error) {
          if (cmd !== "rebuildIndex") throw error;
        }
        if (cmd === "rebuildIndex" && !reply) {
          // 桥失答不能推断是否写入，也不能把旧库的错误送给新会话。
          if (switching || session !== accessToken || started !== indexGeneration) return;
          // 搜索开合会换提示轮次，底页已消费的绑定只能由原设置视图补回。
          if (origin?.current()) bindRebuildControl("settingsRebuild");
          if (round !== rebuildRound) return;
          if (modal === "search") recheck();
          return showRebuildMessage(round, "未收到重建答复，请核对当前库和索引状态");
        }
        // 即使预置报错也可能已发布保护。必须先撤回旧视图，再把错误交给提示层。
        const generation =
          reply.disabled?.generation ?? reply.indexGeneration ?? started;
        if (session !== accessToken || generation < indexGeneration) return;
        if (reply.disabled) disableIndex(reply.disabled);
        else indexGeneration = generation;
        if (cmd === "rebuildIndex" && switching) return;
        // 保护与代次仍优先处理。已离开原入口的普通迟错无需重绘新页面。
        if (cmd === "rebuildIndex" && round !== rebuildRound &&
            reply.error && !reply.disabled && generation === started) {
          if (origin?.current()) bindRebuildControl("settingsRebuild");
          return;
        }
        if (modal === "search") {
          if (!stopping) recheck();
          // 搜索框可以覆盖设置页。换代时只更新仍在底页的登记，不重建原搜索框。
          if (settingsView?.attached()) refreshSettingsStatus();
        } else if (origin && origin === settingsView && origin.attached() && !modal) {
          // 同一设置页只需重新核对状态与入口。替换整页会丢失用户刚移走的焦点。
          refreshSettingsStatus();
        } else if (page === "settings") render();
        // 点击调用方不等待 act；重建与清理的明确错误应在本轮复核后直接显示主侧原文。
        if ((cmd === "rebuildIndex" || cmd === "clearIndex" || cmd === "pauseIndex") && reply.error) {
          return showRebuildMessage(round, reply.error);
        }
        unwrap(reply);
        break;
      } finally {
        if (settingsBtn && settingsBtn.isConnected !== false) {
          settingsBtn.classList?.remove?.("is-busy");
          settingsBtn.removeAttribute?.("aria-busy");
          settingsBtn.disabled = false;
          if (prevSettingsBtnText) settingsBtn.textContent = prevSettingsBtnText;
        }
        if (stopping) {
          const resume = stoppingHere.get(session);
          stoppingHere.delete(session);
          resume?.();
        }
      }
    }
    case "hit":
      await showDetail(
        x,
        Number(a.split(":")[2]),
        Number(a.split(":")[3] || 0),
        pointer,
      );
      break;
    case "batch":
      batch(+x || 0);
      break;
    case "candidate": {
      const v = plan[x],
        c = +a.split(":")[2] ? v.rec.alt : v.rec;
      v.pinned = true;
      v.to = c.val;
      $("choose" + x).value = v.to;
      batchCount();
      break;
    }
    case "skip": {
      const v = plan[x];
      v.pinned = true;
      v.to = v.before;
      $("choose" + x).value = v.to;
      batchCount();
      break;
    }
    case "apply":
      applyPlan();
      break;
    case "useAI":
      pinned = true;
      autoFilled = false;
      $("dest").value = (+x && rec.alt ? rec.alt : rec).val;
      draftHints();
      renameUI();
      break;
    case "skipAI":
      pinned = true;
      autoFilled = false;
      $("dest").value = basePath;
      draftHints();
      renameUI();
      break;
    case "transfer":
      transfer = x;
      updateMove();
      break;
    case "undoSplit":
      await undoSplit(x);
      break;
    case "split":
      previewSplit(r);
      break;
    case "backDetail":
      showDetail(x, -1, 0, undefined, false, true);
      break;
    case "splitConfirm":
      await confirmSplit(r);
      break;
    case "mode":
      multiMode = x;
      if (x === "combo") $("kind").value = "组合资料";
      draftHints();
      break;
    case "pfpick": {
      const v = perFile[+x],
        c = +a.split(":")[2] ? v.rc.alt : v.rc;
      v.pinned = true;
      v.to = c.val;
      draftHints();
      break;
    }
    case "cancel":
      guard();
      break;
    case "stay":
      continueEdit();
      break;
    case "discard":
      closeDialog();
      break;
    case "undo":
      undoAI();
      break;
    case "purge":
      askPurge(x);
      break;
    case "purgeOk":
      return purge();
    default:
      return extra(cmd, x, a, pointer);
    case "mkdir":
      mkdir();
      break;
    case "makedir":
      makeDir();
      break;
    case "up":
      go(page, directory(here).parent);
      break;
    case "folder":
      go("p" + directory(+x).p, +x);
      break;
    case "locate":
      go(
        r.deleted ? "trash" : r.p < 0 ? "inbox" : "p" + r.p,
        r.deleted ? 0 : r.dir,
      );
      break;
    case "go":
      go(x);
      // 从回收提示跳到核对处时仍保留原撤销计时，不把焦点直接送到清理或授权按钮。
      if (x === "settings" && timer?.recycle) {
        const status = $("privacyStatus");
        status.tabIndex = -1;
        status.focus({ preventScroll: true });
        status.scrollIntoView({ block: "start" });
      }
      break;
    case "side":
      $("demo").classList.toggle("compact");
      break;
    case "new":
      createProject();
      break;
    case "projects":
      openDialog(
        "projects",
        "全部项目",
        '<div style="margin:14px 0;display:flex;flex-direction:column;gap:4px">' +
          projects
            .map(
              (p, n) =>
                '<button class="outline" style="width:100%;justify-content:flex-start" data-a="go:p' +
                n +
                '">' +
                dot(n) +
                '<span class="grow tr" style="text-align:left">' +
                esc(p.n) +
                "</span><small>" +
                listed("p" + n).length +
                " 份</small></button>",
            )
            .join("") +
          '</div><button class="primary" data-a="new">' +
          i("plus") +
          "新建项目</button>",
      );
      break;
    case "color":
      chosenColor = +x;
      paint();
      break;
    case "create": {
      let n = $("pname").value.trim();
      if (!n || projects.some((p) => p.n === n)) {
        msg(n ? "项目名称已存在" : "请输入项目名称");
        break;
      }
      await change("project", { n, k: chosenColor });
      go("p" + (projects.length - 1));
      break;
    }
    case "kind":
      go("all");
      filter = x;
      render(true);
      break;
    case "multi":
      picks = new Map();
      render();
      break;
    case "stopPicking":
      picks = null;
      render();
      break;
    case "chooseItem":
      if (!picks || modal || !r || r.deleted) return;
      togglePick(r.id);
      break;
    case "mergePreview":
      previewMerge();
      break;
    case "confirmMerge":
      await runMerge();
      break;
    case "undoMerge":
      await runMerge(x);
      break;
    case "filter":
      picks = null;
      filter = x;
      render(true);
      break;
    case "grid":
    case "list":
      mode = cmd;
      render();
      if (picks) break;
      document
        .querySelector('[data-id="' + selected + '"]')
        ?.scrollIntoView({ block: "nearest" });
      break;
    case "reverse":
      rev = !rev;
      render();
      break;
    case "dismissDetailNotice":
      detailNotice();
      break;
    case "detail":
      showDetail(x, -1, 0, pointer, false, !pointer);
      break;
    case "close":
      guard();
      break;
    case "search":
      search();
      break;
    case "add":
      capture();
      break;
    case "edit":
      capture(r);
      break;
    case "dismissFiles":
      if (modal === "capture") dismissFileIssues();
      break;
    case "pick":
      $("upload").click();
      break;
    case "remove": {
      let old = draft.splice(+x, 1)[0];
      if (old.ticket) call("release", [old.ticket]);
      if (old.url?.startsWith("blob:")) URL.revokeObjectURL(old.url);
      if (old.key) msg("保存后可在资料详情中恢复此附件");
      syncKind();
      attachments();
      break;
    }
    case "save":
      save();
      break;
    case "checkOriginal":
      if (pointer?.isTrusted && modal === "detail" && r && !r.deleted && working === r.id)
        await showDetail(x, -1, 0, pointer);
      break;
    case "fav": {
      // 收藏会提交新版。等待期间若面板已撤回或换过，不能在后继面板再次开窗。
      const round = dialogRound, session = accessToken, before = settings.rev;
      const panel = modal === "detail" && working === r.id && $("overlay").querySelector(".full");
      await change("fav", { id: r.id });
      if (switching || session !== accessToken) return;
      render();
      if (modal === "search") lookup();
      if (panel?.isConnected && modal === "detail" && round === dialogRound &&
          working === r.id && settings.rev === before + 1) await showDetail(x, -1, 0, undefined, false, true);
      break;
    }
    case "del":
    case "restore":
      return recycle(r, cmd);
    case "move":
      working = r.id;
      openDialog(
        "move",
        "移动资料",
        '<p class="tr" style="margin:12px 0;font-weight:600">' +
          esc(r.title) +
          '</p><select id="dest">' +
          options(r.p, r.dir) +
          "</select>" +
          footer("moved", "确认移动"),
      );
      break;
    case "moved":
      move(get(working), ...destParts());
      break;
    case "home":
      go("home");
      break;
  }
}

// 弹窗会改变同一坐标的点击目标，浏览器可能把第二击重新计为第一次。
let detailClick;
function rememberDetailClick(e) {
  detailClick = e?.detail > 0 ? {
    round: dialogRound, id: e.pointerId, x: e.clientX, y: e.clientY, time: e.timeStamp,
  } : null;
}
function guardDetailClick(e) {
  const first = detailClick;
  if (!first || modal !== "detail" || first.round !== dialogRound ||
      (e.type === "click" && !e.detail) || !e.target.closest("#overlay")) return;
  const same = first.id === e.pointerId && e.button === 0 &&
    Math.hypot(e.clientX - first.x, e.clientY - first.y) <= 8;
  // 从按下算起，即使按住后才松手，也不能误执行刚出现的按钮。
  if (e.type === "pointerdown") first.held = same && e.timeStamp - first.time <= 360;
  if (same && (first.held || e.timeStamp - first.time <= 360)) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  if (e.type === "click") first.held = false;
}
window.addEventListener("pointerdown", guardDetailClick, true);
window.addEventListener("click", guardDetailClick, true);

document.addEventListener("click", (e) => {
  if (switching || (saving && !e.target.closest("#stop"))) return;
  if (discarding && !e.target.closest("#guard")) return;
  if (e.target.classList.contains("cover")) {
    guard();
    return;
  }
  if (
    innerWidth <= 740 &&
    !$("demo").classList.contains("compact") &&
    !e.target.closest("aside,#overlay")
  ) {
    $("demo").classList.add("compact");
    return;
  }
  const b = e.target.closest("[data-a]");
  // 设置状态会在原页换轮。拒绝已隐藏的取消入口和旧回退节点。
  if (b?.dataset.a === "cancelPending" &&
      (b !== $("cancelPending") || b.hidden || !settingsView?.current())) return;
  if (b?.dataset.a === "rollbackCopy" && $("rollbackButton")?.contains?.(b) === false)
    return;
  if (b?.dataset.a === "rebuildIndex") return;
  if (b?.dataset.notice) return timer?.run?.(b);
  if (b?.isConnected) act(b.dataset.a, undefined, e);
});
function bindUpload() {
  // 文件选择结果可能晚于换库，复用旧节点会把上次选择交给新会话的处理函数。
  const old = $("upload"),
    input = old.cloneNode(),
    session = accessToken;
  old.onchange = old.onclick = null;
  old.replaceWith(input);
  let form;
  input.onclick = () => {
    form = $("files");
  };
  input.onchange = (e) => {
    if (session !== accessToken || input !== $("upload")) return;
    if (form !== undefined && form !== $("files")) {
      input.value = "";
      return;
    }
    if (switching) {
      input.value = "";
      msg("切换期间未接收文件，请稍后重新选择");
      return;
    }
    if (e.target.files.length) {
      if (modal !== "capture") capture();
      addFiles(e.target.files);
    }
    e.target.value = "";
  };
}
document.addEventListener("keydown", (e) => {
  if (switching) {
    if (e.key === "Enter" || e.key.toLowerCase() === "k") e.preventDefault();
    return;
  }
  if (saving) {
    e.preventDefault();
    return;
  }
  if (e.key === "Escape") {
    if (!modal && picks) {
      act("stopPicking");
      return;
    }
    if (purgeIds) {
      continueEdit();
      return;
    }
    if (modal === "detail" && document.querySelector("details[open]")) {
      document.querySelector("details[open]").open = false;
      return;
    }
    guard();
    return;
  }
  if (discarding) {
    if (e.key !== "Enter" && e.key !== "Tab") e.preventDefault();
    return;
  }
  if (modal && e.key === "Tab") {
    const els = Array.from(
      document.querySelectorAll(
        "#overlay button:not(:disabled),#overlay input,#overlay select,#overlay textarea,#overlay summary",
      ),
    );
    if (
      els.length &&
      ((e.shiftKey && e.target === els[0]) ||
        (!e.shiftKey && e.target === els.at(-1)))
    ) {
      e.preventDefault();
      (e.shiftKey ? els.at(-1) : els[0]).focus();
    }
  }
  if (e.isComposing) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !modal) {
    e.preventDefault();
    search();
    return;
  }
  if (e.key === "Enter") {
    if (["mkdir", "new"].includes(modal) && e.target.tagName === "BUTTON")
      return;
    if (["mkdir", "new"].includes(modal)) e.preventDefault();
    if (modal === "mkdir") act("makedir");
    else if (modal === "new") act("create");
    else if (modal === "capture" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      if ($("saveStatus")?.dataset.blocked) return $("saveStatus").focus();
      if (freshFiles().length) {
        $("saveBtn").focus();
        document.querySelector(".form-capture .actions small").textContent =
          "请核对后按回车确认";
      } else save();
    } else if (modal === "search" && e.target.id === "q") {
      // 直接消费原按键，保留第一条结果的命中附件，不能用脚本点击授票。
      if (!e.isTrusted || e.repeat || e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented) return;
      const list = $("matches"), row = list.querySelector('[data-a^="detail:"]');
      if (row) {
        const hit = list.querySelector('[data-a^="hit:' + row.dataset.a.split(":")[1] + ':"]');
        act((hit || row).dataset.a, undefined, e);
      }
      e.preventDefault();
    }
  }
});
document.addEventListener("paste", (e) => {
  if (switching) {
    e.preventDefault();
    msg("切换期间未接收粘贴内容，请稍后重试");
    return;
  }
  const c = e.clipboardData;
  if (!c || discarding) return;
  if (saving || ($("apply") && $("overlay").inert)) return;
  if (modal === "capture" && c.files.length) {
    e.preventDefault();
    addFiles(c.files, true);
    return;
  }
  if (e.target.closest?.("input,textarea,select,[contenteditable]")) return;
  if (modal === "capture" && c.getData("text/plain")) {
    e.preventDefault();
    $("text").value += c.getData("text/plain");
    $("text").oninput();
    return;
  }
  if (modal) return;
  const t = c.getData("text/plain");
  if (t || c.files.length) {
    e.preventDefault();
    capture(null, projectId(), c.files.length ? "" : t, c.files, here, 2);
  } else msg("剪贴板没有可用内容，请先另存文件");
});
let dragId = null,
  hide;
function clearDrop() {
  document
    .querySelectorAll(".drop")
    .forEach((el) => el.classList.remove("drop"));
  $("drop").className = "";
  clearTimeout(hide);
}
document.addEventListener("dragstart", (e) => {
  if (switching) return e.preventDefault();
  const card = e.target.closest("[data-id]");
  if (card && !modal && !picks) {
    dragId = +card.dataset.id;
    e.dataTransfer.setData("application/x-shiye-item", "1");
    e.dataTransfer.setData("text/plain", get(dragId).title);
    e.dataTransfer.effectAllowed = "move";
  } else if (e.target.tagName === "IMG") e.preventDefault();
});
document.addEventListener("dragend", () => {
  dragId = null;
  clearDrop();
});
document.addEventListener("dragover", (e) => {
  e.preventDefault();
  if (switching || discarding) return;
  clearDrop();
  hide = setTimeout(clearDrop, 350);
  const target = e.target.closest("[data-p]");
  if (modal && modal !== "capture") return;
  if (target && !modal) {
    target.classList.add("drop");
    $("drop").textContent =
      "移至 " + pathName(+target.dataset.p, +target.dataset.dir || 0);
    $("drop").className = "show route";
  } else if (!dragId) {
    $("drop").textContent = modal
      ? "松开以添加附件"
      : "松开以收集到「" + pathName(projectId(), here) + "」";
    $("drop").className = "show";
  }
});
document.addEventListener("drop", (e) => {
  e.preventDefault();
  clearDrop();
  if (switching) {
    msg("切换期间未接收拖入内容，请稍后重试");
    return;
  }
  // 避免上个库的内部拖动在编号清空后被降级为普通文字收集。
  if (!dragId && e.dataTransfer.types?.includes("application/x-shiye-item"))
    return;
  if (discarding || saving) return;
  const target = e.target.closest("[data-p]"),
    p = target && !modal ? +target.dataset.p : projectId();
  if (dragId) {
    const r = get(dragId);
    dragId = null;
    if (target && !r.deleted) move(r, p, Number(target.dataset.dir || 0));
    return;
  }
  const c = e.dataTransfer,
    fs = c.files,
    t = fs.length ? "" : c.getData("text/plain");
  if (modal === "capture") {
    if (fs.length) addFiles(fs);
    else if (t) {
      $("text").value += t;
      $("text").oninput();
    }
    return;
  }
  if (!modal && !(fs.length || t)) msg("无法读取内容，请先另存至本地再拖入");
  if (!modal && (fs.length || t))
    capture(
      null,
      p,
      t,
      fs,
      target ? Number(target.dataset.dir || 0) : here,
      target && !target.classList.contains("drop-pad") ? 3 : 0,
    );
});

let compactWidth = innerWidth <= 740;
window.addEventListener?.("resize", () => {
  if (compactWidth !== innerWidth <= 740) {
    compactWidth = innerWidth <= 740;
    $("demo").classList.toggle("compact", compactWidth);
  }
});
if (innerWidth <= 740) $("demo").classList.add("compact");
