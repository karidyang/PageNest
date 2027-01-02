"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { atomic, safeName, ensure } = require("./library");

const MAX_CUSTOM_TEMPLATES = 20;
const MAX_TEMPLATE_FILE_BYTES = 128 * 1024;
const MAX_FOLDERS_PER_TEMPLATE = 20;
const MAX_KEYWORDS_PER_FOLDER = 30;
const MAX_EXTS_PER_FOLDER = 16;

const BUILTIN_TEMPLATES = Object.freeze([
  Object.freeze({
    id: "general-5",
    builtin: true,
    name: "通用五段式编号模板",
    description: "适用于综合型项目、行政策划、咨询与个人事务整理",
    folders: Object.freeze([
      Object.freeze({
        code: "01",
        name: "01_立项与商务",
        shortLabel: "立项商务",
        keywords: Object.freeze([
          "立项", "方案书", "报价", "预算", "合同", "协议", "招标", "投标",
          "中标", "中标通知书", "商务", "签约", "审批", "预算表", "营业执照",
          "统一社会信用代码", "法定代表人", "企业资质", "证照", "执照",
          "开户许可", "公章", "公司信息", "开票信息", "有限公司", "采购",
          "销售合同", "合同模版", "合同模板",
        ]),
        auxKeywords: Object.freeze([
          "客户", "甲方", "合作", "授权", "发票", "付款", "商务条款", "roi",
          "资质", "报价单",
        ]),
        exts: Object.freeze([".pdf", ".docx", ".xlsx"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "02",
        name: "02_原始资料与素材",
        shortLabel: "原始素材",
        keywords: Object.freeze([
          "原稿", "素材", "底图", "原图", "数据源", "原始数据", "样本", "调研",
          "清单", "名录", "采集", "拍照", "扫描件", "密钥", "公钥", "私钥",
          "证书", "凭据", "配置", "aes", "rsa", "e签宝", "签宝", "账号",
          "证照扫描",
        ]),
        auxKeywords: Object.freeze([
          "图片", "logo", "字体", "音频", "视频", "截图", "导入", "导出", "原始",
          "秘钥", "电子签",
        ]),
        exts: Object.freeze([".png", ".jpg", ".jpeg", ".webp", ".heic", ".csv", ".zip", ".mp4"]),
        kindHints: Object.freeze(["图片"]),
      }),
      Object.freeze({
        code: "03",
        name: "03_过程与沟通",
        shortLabel: "过程沟通",
        keywords: Object.freeze([
          "会议纪要", "纪要", "沟通", "讨论", "聊天", "反馈", "评审", "周报",
          "日报", "进度", "排期", "待办", "跟进", "修改意见", "短信",
          "短信模板", "消息模板", "通知", "告知书", "联系函",
        ]),
        auxKeywords: Object.freeze([
          "微信", "钉钉", "邮件", "记录", "对齐", "确认", "问答", "备忘", "草稿",
          "消息",
        ]),
        exts: Object.freeze([".txt", ".md", ".markdown"]),
        kindHints: Object.freeze(["聊天", "笔记"]),
      }),
      Object.freeze({
        code: "04",
        name: "04_交付与定稿",
        shortLabel: "交付定稿",
        keywords: Object.freeze([
          "交付", "终稿", "定稿", "正式版", "验收", "结项", "汇报", "总结报告",
          "发布", "成果", "上线", "签署版", "盖章版",
        ]),
        auxKeywords: Object.freeze([
          "报告", "ppt", "演示", "说明书", "手册", "确认单",
        ]),
        exts: Object.freeze([".pdf", ".pptx", ".docx"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "05",
        name: "05_参考与归档",
        shortLabel: "参考归档",
        keywords: Object.freeze([
          "参考", "竞品", "行业报告", "规范", "标准", "模板", "模版", "范本",
          "样表", "示例", "案例", "教程", "归档", "历史", "备份", "旧版", "作废",
        ]),
        auxKeywords: Object.freeze([
          "资料", "手册", "政策", "法规", "白皮书", "文章", "收藏",
        ]),
        exts: Object.freeze([".pdf", ".md", ".txt", ".docx", ".xlsx"]),
        kindHints: Object.freeze([]),
      }),
    ]),
  }),
  Object.freeze({
    id: "software-lifecycle",
    builtin: true,
    name: "软件/产研项目生命周期模板",
    description: "适用于软件研发、产品迭代、数字化改造与工程项目管理",
    folders: Object.freeze([
      Object.freeze({
        code: "01",
        name: "01_项目管理",
        shortLabel: "项目管理",
        keywords: Object.freeze([
          "排期", "里程碑", "甘特图", "周报", "例会", "纪要", "立项", "预算",
          "风险", "wbs", "okr", "复盘", "结项", "人员分工", "中标",
          "中标通知书", "招标", "投标", "合同", "采购合同", "协议", "报价",
          "商务", "审批", "签约", "营业执照", "资质", "证照", "统一社会信用代码",
          "法定代表人", "有限公司", "开户许可", "授权书", "发票", "付款",
          "合同模版", "合同模板",
        ]),
        auxKeywords: Object.freeze([
          "计划", "进度", "评审", "沟通", "对齐", "会议", "任务清单", "采购",
          "甲方", "公章", "开票",
        ]),
        exts: Object.freeze([".xlsx", ".docx", ".md"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "02",
        name: "02_需求与原型",
        shortLabel: "需求原型",
        keywords: Object.freeze([
          "prd", "需求", "原型", "交互", "流程图", "用户故事", "用例", "埋点",
          "业务规则", "需求评审", "竞品分析", "调研", "短信", "消息模板",
          "短信模板", "模版", "模板", "通知模板", "话术", "表单", "字段",
          "角色权限",
        ]),
        auxKeywords: Object.freeze([
          "axure", "figma", "墨刀", "线框图", "页面", "功能清单", "字段说明",
          "消息",
        ]),
        exts: Object.freeze([".pdf", ".docx", ".png", ".jpg"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "03",
        name: "03_设计与技术",
        shortLabel: "设计技术",
        keywords: Object.freeze([
          "架构", "技术方案", "设计文档", "接口文档", "api", "swagger", "数据库",
          "表结构", "er图", "ddl", "ui", "视觉稿", "切图", "规范", "密钥",
          "公钥", "私钥", "加密", "解密", "签名", "验签", "证书", "凭据",
          "token", "secret", "appkey", "appid", "aes", "rsa", "sm2", "sm4",
          "e签宝", "签宝", "电子签", "第三方", "sdk", "接入", "回调", "webhook",
          "配置", "测试账号", "账号",
        ]),
        auxKeywords: Object.freeze([
          "系统设计", "时序图", "部署图", "rfc", "adr", "组件", "代码评审",
          "性能", "秘钥", "应用",
        ]),
        exts: Object.freeze([".md", ".pdf", ".png", ".svg", ".sql"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "04",
        name: "04_测试与验收",
        shortLabel: "测试验收",
        keywords: Object.freeze([
          "测试用例", "测试报告", "缺陷", "bug", "回归", "压测", "性能测试",
          "安全扫描", "uat", "验收单", "冒烟", "联调", "验收报告", "测试环境",
          "试运行", "检查清单", "问题单", "联调记录", "测试数据",
        ]),
        auxKeywords: Object.freeze([
          "禅道", "jira", "报错", "截图", "日志", "抓包", "复现", "问题清单",
        ]),
        exts: Object.freeze([".xlsx", ".csv", ".png", ".txt"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "05",
        name: "05_交付与运维",
        shortLabel: "交付运维",
        keywords: Object.freeze([
          "发布说明", "release", "上线清单", "部署手册", "运维", "监控", "告警",
          "回滚方案", "操作手册", "培训", "交接", "安装包", "运维文档",
          "上线报告", "应急预案", "操作指南", "培训材料", "移交",
        ]),
        auxKeywords: Object.freeze([
          "docker", "jenkins", "k8s", "域名", "证书", "巡检", "sla", "用户指南",
        ]),
        exts: Object.freeze([".pdf", ".md", ".docx", ".pptx"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "99",
        name: "99_历史归档",
        shortLabel: "历史归档",
        keywords: Object.freeze([
          "历史", "归档", "旧版", "废弃", "作废", "backup", "archive", "v0",
          "停用", "留存",
        ]),
        auxKeywords: Object.freeze(["参考", "备份", "前期", "过渡"]),
        exts: Object.freeze([]),
        kindHints: Object.freeze([]),
      }),
    ]),
  }),
  Object.freeze({
    id: "trade-ledger",
    builtin: true,
    name: "业务/贸易与单据台账模板",
    description: "适用于商贸交易、供应链、财务台账、采购销售与客户凭证管理",
    folders: Object.freeze([
      Object.freeze({
        code: "01",
        name: "01_合同与协议",
        shortLabel: "合同协议",
        keywords: Object.freeze([
          "合同", "协议", "补充协议", "框架协议", "采购合同", "销售合同", "授权书",
          "保密协议", "nda", "签署", "盖章", "扫描件", "中标", "中标通知书",
          "招标", "投标", "营业执照", "资质", "证照", "统一社会信用代码",
          "法定代表人", "有限公司", "e签宝", "签宝", "电子签", "开户许可",
          "签约", "密钥", "公钥", "私钥", "aes", "rsa",
        ]),
        auxKeywords: Object.freeze([
          "甲方", "乙方", "条款", "违约", "续签", "解除协议", "法务审核",
          "凭据", "秘钥",
        ]),
        exts: Object.freeze([".pdf", ".docx"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "02",
        name: "02_业务单据与凭证",
        shortLabel: "单据凭证",
        keywords: Object.freeze([
          "发票", "收据", "回单", "水单", "对账单", "入库单", "出库单", "发货单",
          "签收单", "磅单", "提单", "报关单", "质检报告", "付款凭证", "报价单", "订单",
        ]),
        auxKeywords: Object.freeze([
          "金额", "税额", "开票", "打款", "转账", "凭证", "流水", "运单", "检验",
        ]),
        exts: Object.freeze([".pdf", ".png", ".jpg", ".xlsx"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "03",
        name: "03_模板与规范",
        shortLabel: "模板规范",
        keywords: Object.freeze([
          "模板", "模版", "范本", "制度", "规范", "sop", "流程", "报价模板",
          "报价模版", "合同模板", "合同模版", "短信模板", "消息模板",
          "作业指导书", "政策", "标准", "清单模板", "样表",
        ]),
        auxKeywords: Object.freeze([
          "填写说明", "空白表", "指引", "须知", "合规", "短信",
        ]),
        exts: Object.freeze([".docx", ".xlsx", ".pptx", ".pdf"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "04",
        name: "04_沟通与记录",
        shortLabel: "沟通记录",
        keywords: Object.freeze([
          "聊天记录", "沟通", "纪要", "确认函", "联络函", "询价", "跟单", "反馈",
          "投诉", "售后", "客诉", "邮件", "微信记录",
        ]),
        auxKeywords: Object.freeze([
          "通知", "回复", "备忘", "电话记录", "客户要求", "对接",
        ]),
        exts: Object.freeze([".txt", ".md", ".png"]),
        kindHints: Object.freeze(["聊天", "笔记"]),
      }),
      Object.freeze({
        code: "05",
        name: "05_汇总与报表",
        shortLabel: "汇总报表",
        keywords: Object.freeze([
          "台账", "汇总", "明细表", "月报", "季报", "年报", "统计", "对账汇总",
          "利润表", "成本核算", "销售报表", "库存汇总", "盘点表",
        ]),
        auxKeywords: Object.freeze([
          "看板", "分析", "核算", "总账", "流水汇总", "kpi", "业绩",
        ]),
        exts: Object.freeze([".xlsx", ".csv", ".pptx", ".pdf"]),
        kindHints: Object.freeze([]),
      }),
      Object.freeze({
        code: "99",
        name: "99_历史与参考",
        shortLabel: "历史参考",
        keywords: Object.freeze([
          "历史", "归档", "旧版", "作废", "参考", "行业资讯", "行情", "政策文件",
          "往期", "留档",
        ]),
        auxKeywords: Object.freeze(["备份", "收集", "竞品", "资料"]),
        exts: Object.freeze([]),
        kindHints: Object.freeze([]),
      }),
    ]),
  }),
]);

function normalizeKey(s) {
  return String(s || "").normalize("NFC").trim().toLowerCase();
}

function stripNumberPrefix(name) {
  return String(name || "")
    .normalize("NFC")
    .trim()
    .replace(/^\d{1,3}[_\-.\s、]+/, "")
    .trim();
}

function deriveShortLabel(name) {
  const stripped = stripNumberPrefix(name)
    .replace(/[\\/:*?"<>|\x00-\x1f\s]+/g, "")
    .replace(/[与和及、，,]+/g, "");
  const chars = [...stripped].slice(0, 6).join("");
  return chars || "分类";
}

function hasControlChars(s) {
  return /[\x00-\x1f\x7f]/.test(s);
}

function sanitizeKeywordList(list, label) {
  if (list === undefined || list === null) return [];
  ensure(Array.isArray(list), label + "格式无效");
  ensure(list.length <= MAX_KEYWORDS_PER_FOLDER, label + "最多 " + MAX_KEYWORDS_PER_FOLDER + " 个");
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    ensure(typeof raw === "string", label + "必须为字符串");
    const w = raw.normalize("NFC").trim();
    ensure(w.length >= 1 && w.length <= 24 && !hasControlChars(w), label + "长度须为 1–24 字且不含控制字符");
    const k = w.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(w);
    }
  }
  return out;
}

function sanitizeExts(list) {
  if (list === undefined || list === null) return [];
  ensure(Array.isArray(list), "扩展名列表格式无效");
  ensure(list.length <= MAX_EXTS_PER_FOLDER, "扩展名最多 " + MAX_EXTS_PER_FOLDER + " 个");
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    ensure(typeof raw === "string", "扩展名必须为字符串");
    const e = raw.trim().toLowerCase();
    ensure(/^\.[a-z0-9]{1,10}$/.test(e), "扩展名格式无效：" + raw);
    if (!seen.has(e)) {
      seen.add(e);
      out.push(e);
    }
  }
  return out;
}

function validateTemplateInput(input, existingCustoms = [], editingId = null) {
  ensure(input && typeof input === "object" && !Array.isArray(input), "模板数据无效");
  const rawName = typeof input.name === "string" ? input.name.normalize("NFC").trim() : "";
  ensure(
    rawName.length >= 1 && rawName.length <= 32 && !hasControlChars(rawName),
    "模板名称须为 1–32 字且不含控制字符",
  );
  const nameKey = normalizeKey(rawName);
  ensure(
    !BUILTIN_TEMPLATES.some((t) => normalizeKey(t.name) === nameKey),
    "模板名称不能与内置模板重复",
  );
  ensure(
    !existingCustoms.some((t) => t.id !== editingId && normalizeKey(t.name) === nameKey),
    "模板名称已存在",
  );

  const description =
    input.description === undefined || input.description === null
      ? ""
      : String(input.description).normalize("NFC").trim();
  ensure(description.length <= 120 && !hasControlChars(description), "模板说明最多 120 字且不含控制字符");

  ensure(
    Array.isArray(input.folders) &&
      input.folders.length >= 1 &&
      input.folders.length <= MAX_FOLDERS_PER_TEMPLATE,
    "子目录数量须为 1–" + MAX_FOLDERS_PER_TEMPLATE + " 项",
  );

  const siblingKeys = new Set();
  const normalizedFolders = [];
  for (let i = 0; i < input.folders.length; i++) {
    const f = input.folders[i];
    ensure(f && typeof f === "object" && !Array.isArray(f), "子目录项无效");
    const fname = typeof f.name === "string" ? f.name.normalize("NFC").trim() : "";
    ensure(
      safeName(fname) && fname.length <= 48 && !hasControlChars(fname),
      "子目录名称无效或超过 48 字：" + fname,
    );

    let parentIndex = null;
    if (f.parentIndex !== undefined && f.parentIndex !== null) {
      ensure(
        Number.isInteger(f.parentIndex) && f.parentIndex >= 0 && f.parentIndex < i,
        "父目录索引无效（须先声明父目录）",
      );
      ensure(normalizedFolders[f.parentIndex].parentIndex === null, "自定义模板最多支持 2 级子目录");
      parentIndex = f.parentIndex;
    }

    const sibKey = String(parentIndex === null ? -1 : parentIndex) + "|" + normalizeKey(fname);
    ensure(!siblingKeys.has(sibKey), "同级存在重名子目录：" + fname);
    siblingKeys.add(sibKey);

    const rawShort =
      f.shortLabel === undefined || f.shortLabel === null || !String(f.shortLabel).trim()
        ? deriveShortLabel(fname)
        : String(f.shortLabel).normalize("NFC").trim();
    ensure(
      rawShort.length >= 1 && rawShort.length <= 12 && safeName(rawShort) && !hasControlChars(rawShort),
      "类别短标签须为 1–12 字的有效名称",
    );

    const code =
      f.code === undefined || f.code === null
        ? (fname.match(/^(\d{1,3})[_\-.\s、]/) || ["", ""])[1]
        : String(f.code).trim();
    ensure(code.length <= 8 && !hasControlChars(code), "目录编号无效");

    const keywords = sanitizeKeywordList(f.keywords, "关键词");
    const auxKeywords = sanitizeKeywordList(f.auxKeywords, "辅助关键词");
    const exts = sanitizeExts(f.exts);

    normalizedFolders.push({
      code,
      name: fname,
      shortLabel: rawShort,
      ...(parentIndex !== null ? { parentIndex } : { parentIndex: null }),
      keywords,
      auxKeywords,
      exts,
      kindHints: [],
    });
  }

  let id = editingId;
  if (!id) {
    if (typeof input.id === "string" && /^tpl_[a-zA-Z0-9_-]{4,64}$/.test(input.id)) {
      id = input.id;
    } else {
      id = "tpl_" + randomUUID().replace(/-/g, "").slice(0, 12);
    }
  }
  ensure(!BUILTIN_TEMPLATES.some((t) => t.id === id), "模板 ID 不能与内置模板冲突");

  return {
    id,
    builtin: false,
    name: rawName,
    description,
    updatedAt: Date.now(),
    folders: normalizedFolders,
  };
}

function templateFilePath(userDataDir) {
  ensure(typeof userDataDir === "string" && userDataDir.length > 0, "缺少配置目录");
  return path.join(userDataDir, "organize-templates.json");
}

async function readCustomTemplatesFile(filePath) {
  let raw;
  try {
    const stat = await fs.lstat(filePath);
    ensure(stat.isFile() && stat.size <= MAX_TEMPLATE_FILE_BYTES, "自定义模板文件过大或类型异常");
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { custom: [], warning: "", corrupt: false };
    }
    return {
      custom: [],
      warning: "自定义模板文件无法读取，已回退使用内置模板",
      corrupt: true,
    };
  }
  try {
    const parsed = JSON.parse(raw);
    ensure(
      parsed &&
        typeof parsed === "object" &&
        parsed.version === 1 &&
        Array.isArray(parsed.templates) &&
        parsed.templates.length <= MAX_CUSTOM_TEMPLATES,
      "自定义模板格式无效",
    );
    const validated = [];
    const seenIds = new Set();
    for (const item of parsed.templates) {
      ensure(typeof item?.id === "string" && /^tpl_[a-zA-Z0-9_-]{4,64}$/.test(item.id), "模板 ID 无效");
      ensure(!seenIds.has(item.id), "模板 ID 重复");
      const clean = validateTemplateInput(item, validated, item.id);
      if (Number.isSafeInteger(item.updatedAt) && item.updatedAt > 0) clean.updatedAt = item.updatedAt;
      seenIds.add(clean.id);
      validated.push(clean);
    }
    return { custom: validated, warning: "", corrupt: false };
  } catch {
    // 读取损坏时只返回警告并回退内置模板，绝不覆盖用户原文件。
    return {
      custom: [],
      warning: "自定义模板文件已损坏，已回退使用内置模板（未覆盖原文件）",
      corrupt: true,
    };
  }
}

async function listTemplates(userDataDir) {
  const filePath = templateFilePath(userDataDir);
  const { custom, warning } = await readCustomTemplatesFile(filePath);
  return {
    builtin: BUILTIN_TEMPLATES,
    custom,
    templates: [...BUILTIN_TEMPLATES, ...custom],
    warning,
  };
}

async function getTemplate(userDataDir, templateId) {
  const built = BUILTIN_TEMPLATES.find((t) => t.id === templateId);
  if (built) return built;
  const { custom } = await listTemplates(userDataDir);
  const found = custom.find((t) => t.id === templateId);
  ensure(found, "模板不存在：" + templateId);
  return found;
}

async function saveCustomTemplate(userDataDir, input) {
  const filePath = templateFilePath(userDataDir);
  const { custom, corrupt } = await readCustomTemplatesFile(filePath);
  ensure(!corrupt, "现有自定义模板文件损坏，请先核对或移除后再保存新模板");

  const existingIdx =
    typeof input?.id === "string" ? custom.findIndex((t) => t.id === input.id) : -1;
  const editingId = existingIdx >= 0 ? custom[existingIdx].id : null;
  if (existingIdx < 0) {
    ensure(custom.length < MAX_CUSTOM_TEMPLATES, "自定义模板最多保存 " + MAX_CUSTOM_TEMPLATES + " 个");
  }
  const clean = validateTemplateInput(input, custom, editingId);
  const next = existingIdx >= 0
    ? custom.map((t, idx) => (idx === existingIdx ? clean : t))
    : [...custom, clean];
  const payload = { version: 1, templates: next };
  ensure(
    Buffer.byteLength(JSON.stringify(payload), "utf8") <= MAX_TEMPLATE_FILE_BYTES,
    "自定义模板总大小超过 128 KB 上限",
  );
  await atomic(filePath, payload);
  return {
    template: clean,
    builtin: BUILTIN_TEMPLATES,
    custom: next,
    templates: [...BUILTIN_TEMPLATES, ...next],
    warning: "",
  };
}

async function deleteCustomTemplate(userDataDir, templateId) {
  ensure(typeof templateId === "string" && templateId.length > 0, "缺少模板 ID");
  ensure(!BUILTIN_TEMPLATES.some((t) => t.id === templateId), "内置模板不可删除");
  const filePath = templateFilePath(userDataDir);
  const { custom, corrupt } = await readCustomTemplatesFile(filePath);
  ensure(!corrupt, "现有自定义模板文件损坏，已停止修改");
  const next = custom.filter((t) => t.id !== templateId);
  ensure(next.length !== custom.length, "自定义模板不存在");
  await atomic(filePath, { version: 1, templates: next });
  return {
    deletedId: templateId,
    builtin: BUILTIN_TEMPLATES,
    custom: next,
    templates: [...BUILTIN_TEMPLATES, ...next],
    warning: "",
  };
}

/**
 * 将模板子目录列表与项目现有 db.folders 对齐：
 * 1) 优先同父级精确匹配 normalize("NFC").toLowerCase()；
 * 2) 次选同父级去编号前缀后的同语义匹配（如已有 "合同与协议" 复用为 "01_合同与协议"）；
 * 3) 未命中则标记 willCreate=true，后续仅当有条目落入时才按需创建。
 */
function resolveTemplateFolders(templateFolders, dbFolders, projectIndex) {
  const projectFolders = (dbFolders || []).filter((f) => f.p === projectIndex);
  const resolved = [];
  const claimedExisting = new Set();

  for (let i = 0; i < templateFolders.length; i++) {
    const tf = templateFolders[i];
    const parentIdx = Number.isInteger(tf.parentIndex) ? tf.parentIndex : null;
    const parentSlot = parentIdx !== null ? resolved[parentIdx] : null;
    const parentExistingId = parentSlot ? parentSlot.existingFolderId : 0;

    let matched = null;
    let reusedBySemantic = false;
    if (parentExistingId !== null) {
      const siblings = projectFolders.filter(
        (f) => f.parent === parentExistingId && !claimedExisting.has(f.id),
      );
      const exactKey = normalizeKey(tf.name);
      matched = siblings.find((f) => normalizeKey(f.n) === exactKey) || null;
      if (!matched) {
        const semanticKey = normalizeKey(stripNumberPrefix(tf.name));
        if (semanticKey) {
          matched =
            siblings.find((f) => {
              const exSem = normalizeKey(stripNumberPrefix(f.n));
              return exSem && exSem === semanticKey;
            }) || null;
          if (matched) reusedBySemantic = true;
        }
      }
    }

    if (matched) claimedExisting.add(matched.id);

    resolved.push({
      slotId: "tpl:" + i,
      index: i,
      code: tf.code || "",
      name: matched ? matched.n : tf.name.normalize("NFC"),
      templateName: tf.name.normalize("NFC"),
      shortLabel: tf.shortLabel || deriveShortLabel(tf.name),
      parentSlotId: parentSlot ? parentSlot.slotId : null,
      parentIndex: parentIdx,
      existingFolderId: matched ? matched.id : null,
      willCreate: !matched,
      reusedBySemantic,
      keywords: tf.keywords || [],
      auxKeywords: tf.auxKeywords || [],
      exts: tf.exts || [],
      kindHints: tf.kindHints || [],
    });
  }

  return resolved;
}

module.exports = Object.freeze({
  BUILTIN_TEMPLATES,
  MAX_CUSTOM_TEMPLATES,
  MAX_TEMPLATE_FILE_BYTES,
  MAX_FOLDERS_PER_TEMPLATE,
  normalizeKey,
  stripNumberPrefix,
  deriveShortLabel,
  validateTemplateInput,
  listTemplates,
  getTemplate,
  saveCustomTemplate,
  deleteCustomTemplate,
  resolveTemplateFolders,
});
